import Database from "better-sqlite3";
import { logger } from "../shared/logger.js";
import type { LiveRunContinuationRecord, LiveRunContinuationState } from "./live-run.js";
import { BOOT_GENERATION_META_KEY, QUEUE_PAUSE_META_KEY } from "./store-schema.js";
import { transactionImmediate } from "./store.js";
import { parseDbJson, setMeta } from "./store-utils.js";

export const DEFAULT_MAX_LIVE_CONTINUATION_RETRIES = 3;

export interface QueuePauseState {
  queuePaused: boolean;
  pausedAt: string | null;
  pauseReason: string | null;
}

interface LiveRunContinuationRow {
  task_id: string;
  coordinator_id: string;
  mode: LiveRunContinuationRecord["mode"];
  state: LiveRunContinuationState;
  task_json: string;
  enqueued_at: string;
  updated_at: string;
  retry_count: number;
  last_dispatched_at: string | null;
  allocation_id: string | null;
  last_error: string | null;
  run_id: string | null;
  boot_generation: number | null;
}

/**
 * A live-run continuation record together with the boot generation that was
 * active when the record was created (TMP-CUT-013). Not part of the public
 * `LiveRunContinuationRecord` shape returned by the rest of the store API;
 * used only by boot-time stale-continuation recovery, which needs it to
 * cross-check against wall-clock staleness.
 */
export interface LiveRunContinuationRecordWithGeneration extends LiveRunContinuationRecord {
  bootGeneration: number | null;
}

/** Rows in update order. An omitted or empty `states` list means every state. */
function selectContinuationRows(db: Database.Database, states: LiveRunContinuationState[] = []): LiveRunContinuationRow[] {
  const filter = states.length > 0 ? `WHERE state IN (${states.map(() => "?").join(", ")})` : "";
  return db.prepare(`
    SELECT * FROM live_run_continuations
    ${filter}
    ORDER BY updated_at, task_id, coordinator_id
  `).all(...states) as LiveRunContinuationRow[];
}

/** List continuations, least recently updated first. */
export function listLiveContinuationsFromDb(
  db: Database.Database,
  states?: LiveRunContinuationState[],
): LiveRunContinuationRecord[] {
  return selectContinuationRows(db, states).map(rowToLiveRunContinuation);
}

/** Same as {@link listLiveContinuationsFromDb}, with the boot generation for stale-run recovery. */
export function listLiveContinuationsWithGenerationFromDb(
  db: Database.Database,
  states?: LiveRunContinuationState[],
): LiveRunContinuationRecordWithGeneration[] {
  return selectContinuationRows(db, states).map(rowToLiveRunContinuationWithGeneration);
}

/** Read the continuation for a task and coordinator, if one exists. */
export function getLiveContinuationFromDb(
  db: Database.Database,
  taskId: string,
  coordinatorId: string,
): LiveRunContinuationRecord | undefined {
  const row = db.prepare(`
    SELECT * FROM live_run_continuations
    WHERE task_id = ? AND coordinator_id = ?
  `).get(taskId, coordinatorId) as LiveRunContinuationRow | undefined;
  return row ? rowToLiveRunContinuation(row) : undefined;
}

/**
 * Create a continuation or replace a settled one. Throws while the existing one
 * is queued or dispatching, so a repeated task key cannot replace live work.
 */
export function upsertLiveContinuationInDb(
  db: Database.Database,
  record: LiveRunContinuationRecord,
  bootGeneration?: number,
): void {
  const existing = getLiveContinuationFromDb(db, record.taskId, record.coordinatorId);
  if (existing && (existing.state === "queued" || existing.state === "dispatching")) {
    throw new Error(`live continuation ${record.taskId}/${record.coordinatorId} is active (${existing.state}) and cannot be overwritten`);
  }
  db.prepare(`
    INSERT INTO live_run_continuations (
      task_id, coordinator_id, mode, state, task_json, enqueued_at, updated_at,
      retry_count, last_dispatched_at, allocation_id, last_error, run_id, boot_generation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, coordinator_id) DO UPDATE SET
      mode = excluded.mode,
      state = excluded.state,
      task_json = excluded.task_json,
      enqueued_at = excluded.enqueued_at,
      updated_at = excluded.updated_at,
      retry_count = excluded.retry_count,
      last_dispatched_at = excluded.last_dispatched_at,
      allocation_id = excluded.allocation_id,
      last_error = excluded.last_error,
      run_id = excluded.run_id,
      boot_generation = excluded.boot_generation
  `).run(
    record.taskId,
    record.coordinatorId,
    record.mode,
    record.state,
    JSON.stringify(record.task),
    record.enqueuedAt,
    record.updatedAt,
    record.retryCount,
    record.lastDispatchedAt ?? null,
    record.allocationId ?? null,
    record.lastError ?? null,
    record.runId ?? null,
    bootGeneration ?? null,
  );
}

/**
 * Link a continuation to its run-ledger entry. With `allocationId`, throws unless
 * that allocation still owns the dispatch.
 */
export function stampContinuationRunIdInDb(db: Database.Database, taskId: string, coordinatorId: string, runId: string,
  generation: number, allocationId?: string): void {
  const result = db.prepare(`
    UPDATE live_run_continuations SET run_id = ? WHERE task_id = ? AND coordinator_id = ?
      AND (? IS NULL OR (state = 'dispatching' AND allocation_id = ?))
      AND (SELECT value FROM meta WHERE key=?)=?
  `).run(runId, taskId, coordinatorId, allocationId ?? null, allocationId ?? null, BOOT_GENERATION_META_KEY, String(generation));
  if (allocationId && !result.changes) throw new Error("Orchestration allocation no longer owns this continuation");
}

/** Delete a continuation in any state. */
export function deleteLiveContinuationFromDb(db: Database.Database, taskId: string, coordinatorId: string): void {
  db.prepare(`
    DELETE FROM live_run_continuations
    WHERE task_id = ? AND coordinator_id = ?
  `).run(taskId, coordinatorId);
}

/**
 * Atomically move a queued continuation to `dispatching` and count the attempt.
 * Returns undefined if it is not queued. At the retry limit it is marked `failed`
 * instead, and the call also returns undefined.
 */
export function claimQueuedLiveContinuationInDb(
  db: Database.Database,
  taskId: string,
  coordinatorId: string,
  opts: { updatedAt?: string; allocationId?: string; maxRetryCount?: number; generation?: number } = {},
): LiveRunContinuationRecord | undefined {
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  const maxRetryCount = opts.maxRetryCount ?? DEFAULT_MAX_LIVE_CONTINUATION_RETRIES;
  return transactionImmediate(db, () => {
    if (opts.generation !== undefined && getBoot(db) !== opts.generation) return undefined;
    const current = db.prepare(`
      SELECT * FROM live_run_continuations
      WHERE task_id = ? AND coordinator_id = ?
    `).get(taskId, coordinatorId) as LiveRunContinuationRow | undefined;
    if (!current || current.state !== "queued") return undefined;
    if (current.retry_count >= maxRetryCount) {
      db.prepare(`
        UPDATE live_run_continuations
        SET state = ?, updated_at = ?, allocation_id = NULL, last_error = ?
        WHERE task_id = ? AND coordinator_id = ? AND state = ?
      `).run(
        "failed",
        updatedAt,
        `retry limit reached after ${current.retry_count} attempt(s)`,
        taskId,
        coordinatorId,
        "queued",
      );
      return undefined;
    }
    db.prepare(`
      UPDATE live_run_continuations
      SET state = ?, updated_at = ?, retry_count = ?, last_dispatched_at = ?, allocation_id = ?, last_error = NULL, boot_generation = COALESCE(?, boot_generation)
      WHERE task_id = ? AND coordinator_id = ? AND state = ?
    `).run(
      "dispatching",
      updatedAt,
      current.retry_count + 1,
      updatedAt,
      opts.allocationId ?? null,
      opts.generation ?? null,
      taskId,
      coordinatorId,
      "queued",
    );
    const claimed = db.prepare(`
      SELECT * FROM live_run_continuations
      WHERE task_id = ? AND coordinator_id = ?
    `).get(taskId, coordinatorId) as LiveRunContinuationRow | undefined;
    return claimed ? rowToLiveRunContinuation(claimed) : undefined;
  });
}

// The previous boot's rows must be recoverable by the new writer. Compare
// the caller with the current database owner, not the row's original boot.
function getBoot(db: Database.Database) {
  return Number(db.prepare("SELECT value FROM meta WHERE key=?").pluck().get(BOOT_GENERATION_META_KEY));
}

/**
 * Write a new state, guarded by the expectations in `opts`. Pass
 * `expectedCurrentState` with any other guard: without it, a write that matched no
 * row still returns the stored record.
 */
export function markLiveContinuationStateInDb(
  db: Database.Database,
  taskId: string,
  coordinatorId: string,
  state: LiveRunContinuationState,
  opts: {
    generation?: number;
    updatedAt?: string;
    allocationId?: string | null;
    lastError?: string | null;
    /** Only apply the write if the row's CURRENT state matches this value —
     *  the same compare-and-swap guard claimQueuedLiveContinuationInDb already
     *  uses for queued->dispatching. Without it, a normal-completion writer and
     *  a forced-shutdown-failure writer racing to resolve the same dispatching
     *  continuation can have whichever runs second silently overwrite the
     *  other's outcome (REL-004). Every runtime caller sets
     *  it, including the manual failed->queued retry. Omitting it overwrites
     *  the row whatever its state. Returns undefined when the precondition
     *  doesn't hold, same as a not-found row. */
    expectedCurrentState?: LiveRunContinuationState;
    /** Also require this allocation to own the row. `null` matches a row with no allocation. */
    expectedAllocationId?: string | null;
  } = {},
): LiveRunContinuationRecord | undefined {
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  return transactionImmediate(db, () => {
    if (opts.generation !== undefined && getBoot(db) !== opts.generation) return undefined;
    const bindings: Array<string | null> = [
      state,
      updatedAt,
      opts.allocationId ?? null,
      opts.lastError ?? null,
      taskId,
      coordinatorId,
    ];
    if (opts.expectedCurrentState !== undefined) bindings.push(opts.expectedCurrentState);
    if (opts.expectedAllocationId !== undefined) bindings.push(opts.expectedAllocationId);
    const result = db.prepare(`
      UPDATE live_run_continuations
      SET state = ?, updated_at = ?, allocation_id = ?, last_error = ?
      WHERE task_id = ? AND coordinator_id = ?
      ${opts.expectedCurrentState !== undefined ? "AND state = ?" : ""}
      ${opts.expectedAllocationId !== undefined ? "AND allocation_id IS ?" : ""}
    `).run(...bindings);
    if (opts.expectedCurrentState !== undefined && result.changes === 0) return undefined;
    const row = db.prepare(`
      SELECT * FROM live_run_continuations
      WHERE task_id = ? AND coordinator_id = ?
    `).get(taskId, coordinatorId) as LiveRunContinuationRow | undefined;
    return row ? rowToLiveRunContinuation(row) : undefined;
  });
}

/** Read the global queue pause. Corrupt metadata reads as paused. */
export function getQueuePauseStateFromDb(db: Database.Database): QueuePauseState {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(QUEUE_PAUSE_META_KEY) as { value: string } | undefined;
  if (!row) return { queuePaused: false, pausedAt: null, pauseReason: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<QueuePauseState>;
    return {
      queuePaused: parsed.queuePaused === true,
      pausedAt: typeof parsed.pausedAt === "string" ? parsed.pausedAt : null,
      pauseReason: typeof parsed.pauseReason === "string" ? parsed.pauseReason : null,
    };
  } catch {
    logger.warn("orchestration DB has corrupt queue pause metadata; failing closed (treating as paused)");
    return { queuePaused: true, pausedAt: null, pauseReason: "corrupt pause metadata (failed closed)" };
  }
}

/** Persist the global queue pause, or remove it when resuming. */
export function setQueuePauseStateInDb(db: Database.Database, state: QueuePauseState): void {
  if (!state.queuePaused) {
    db.prepare("DELETE FROM meta WHERE key = ?").run(QUEUE_PAUSE_META_KEY);
    return;
  }
  setMeta(db, QUEUE_PAUSE_META_KEY, JSON.stringify(state));
}

function rowToLiveRunContinuation(row: LiveRunContinuationRow): LiveRunContinuationRecord {
  return {
    taskId: row.task_id,
    coordinatorId: row.coordinator_id,
    mode: row.mode,
    state: row.state,
    task: parseDbJson<LiveRunContinuationRecord["task"]>(row.task_json, "live run task"),
    enqueuedAt: row.enqueued_at,
    updatedAt: row.updated_at,
    retryCount: row.retry_count,
    lastDispatchedAt: row.last_dispatched_at ?? undefined,
    allocationId: row.allocation_id ?? undefined,
    lastError: row.last_error ?? undefined,
    runId: row.run_id ?? undefined,
  };
}

function rowToLiveRunContinuationWithGeneration(row: LiveRunContinuationRow): LiveRunContinuationRecordWithGeneration {
  return {
    ...rowToLiveRunContinuation(row),
    bootGeneration: row.boot_generation ?? null,
  };
}
