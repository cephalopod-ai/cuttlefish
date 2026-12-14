import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ORCH_CONFIG_DIR, ORCH_DB, ORCH_RECOVERY_DIR, ORCH_WORKTREE_ROOT } from "../shared/paths.js";
import { logger } from "../shared/logger.js";
import type { CuttlefishConfig } from "../shared/types.js";
import { loadOrchestrationConfig } from "./config.js";
import { appendOrchestrationAudit } from "./audit.js";
import { buildContinuationRequest } from "./continuation-request.js";
import { resolveCrossFamilyReviewPolicy, type CrossFamilyReviewPolicy } from "./cross-family.js";
import { listProtectedDualLaneTaskIds } from "./dual-lane-state.js";
import type { LiveRunContinuationRecord, LiveRunMode, LiveRunTaskPayload } from "./live-run.js";
import { PersistentMatrixScheduler } from "./persistent-scheduler.js";
import { queueTaskKey } from "./scheduler.js";
import { filterWorkersWithHeadroom, type HeadroomFilterResult } from "./routing-headroom.js";
import { OrchestrationStore, type HoldRecord, type QueuePauseState, type TaskPauseRecord } from "./store.js";
import { DEFAULT_MAX_LIVE_CONTINUATION_RETRIES } from "./store-continuations.js";
import { pruneRecoveryNotices } from "./store-recovery.js";
import { computeWorkerScores, pruneOrchestrationTelemetry, readOrchestrationTelemetry } from "./telemetry.js";
import {
  DEFAULT_LEASE_DURATION_MS,
  type Allocation,
  type AllocationRequest,
  type AllocationResult,
  type Lease,
  type LeaseValidationResult,
  type OrchestrationConfig,
  type QueueItem,
  type ReviewPolicySummary,
} from "./types.js";
import { DEFAULT_MAX_WORKTREES, reapExpiredReviewBundles, reapOrphanedWorktrees, type WorktreeHandle, type WorktreeOptions } from "./worktree.js";
import { createBlockedOrchestrationRun, interruptOrchestrationRun, recoverOrchestrationRun, sweepOrphanedOrchestrationRuns } from "./run-ledger-integration.js";

// Reaper ticks are a backstop: lease expiry is also forced on demand at
// schedule time, and worktree/telemetry pruning only has to catch strays.
// 30s keeps the daemon quiet at idle (each tick costs directory scans plus a
// SQLite write) without letting garbage linger meaningfully longer.
const DEFAULT_REAPER_INTERVAL_MS = 30_000;
const DEFAULT_STALE_DISPATCHING_CONTINUATION_MS = 10 * 60 * 1_000;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
const EMPIRICAL_ROUTING_MAX_BYTES = 1_000_000;
const EMPIRICAL_ROUTING_MAX_RECORDS = 5_000;
// Bounds the `git rev-parse HEAD` calls used for enqueue/dispatch HEAD-drift
// detection so a wedged git process can never hang enqueue or dispatch.
const GIT_HEAD_SHA_TIMEOUT_MS = 5_000;

type HeadroomFilter = (workers: OrchestrationConfig["workers"], config: CuttlefishConfig) => Promise<HeadroomFilterResult>;
export interface ExpiredLeaseHandlingResult {
  leaseId: string;
  sessionId: string | null;
  status: "interrupted" | "unmapped" | "not_running" | "not_interruptible";
  interruptible: boolean;
}

type ExpiredLeaseHandler = (leases: Lease[]) => ExpiredLeaseHandlingResult[] | void;

export interface OrchestrationRuntimeOptions {
  config?: OrchestrationConfig;
  configDir?: string;
  dbPath?: string;
  now?: () => Date;
  reaperIntervalMs?: number;
  startReaper?: boolean;
  worktreeRoot?: string;
  maxWorktrees?: number;
  reviewPolicy?: Partial<CrossFamilyReviewPolicy>;
  workerScores?: Record<string, number>;
  cuttlefishConfig?: CuttlefishConfig;
  headroomFilter?: HeadroomFilter;
  staleDispatchingContinuationMs?: number;
  onLeasesExpired?: ExpiredLeaseHandler;
}

export interface ResumeQueuedRun {
  continuation: LiveRunContinuationRecord;
  allocation: Allocation;
  reviewPolicy: ReviewPolicySummary;
}

export type RetryLiveContinuationResult =
  | { ok: false; reason: "not_found" | "invalid_state"; message: string }
  | { ok: true; state: "paused"; continuation: LiveRunContinuationRecord; controlState: QueuePauseState }
  | {
    ok: true;
    state: "blocked_resource";
    continuation: LiveRunContinuationRecord;
    queueItem: QueueItem;
    reviewPolicy: ReviewPolicySummary;
  }
  | {
    ok: true;
    state: "dispatching";
    continuation: LiveRunContinuationRecord;
    allocation: Allocation;
    reviewPolicy: ReviewPolicySummary;
  };

export interface HoldCreateInput {
  managerName: string;
  roles?: string[];
  workerIds?: string[];
  taskId?: string;
  coordinatorId?: string;
  reason?: string;
  ttlMs: number;
}

type ResumeQueuedRunHandler = (run: ResumeQueuedRun) => Promise<void>;

export class ActiveTaskError extends Error {}

export class OrchestrationRuntime {
  readonly config: OrchestrationConfig;
  readonly dbPath: string;
  private readonly store: OrchestrationStore;
  private readonly scheduler: PersistentMatrixScheduler;
  private readonly recoveryDir: string;
  private readonly reaperIntervalMs: number;
  private readonly worktrees: WorktreeOptions;
  private readonly cuttlefishConfig?: CuttlefishConfig;
  private readonly headroomFilter: HeadroomFilter;
  private shadowHeadroom?: { at: number; result: HeadroomFilterResult };
  private readonly staleDispatchingContinuationMs: number;
  private expiredLeaseHandler?: ExpiredLeaseHandler;
  private lastExpiredLeaseHandling: ExpiredLeaseHandlingResult[] = [];
  private readonly resumeDispatches = new Set<Promise<void>>();
  private resumeQueuedRunHandler?: ResumeQueuedRunHandler;
  private reaper: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  private pendingAllocations = 0;

  constructor(opts: OrchestrationRuntimeOptions) {
    this.config = opts.config ?? loadOrchestrationConfig(opts.configDir ?? ORCH_CONFIG_DIR);
    this.dbPath = opts.dbPath ?? ORCH_DB;
    this.recoveryDir = resolveRecoveryDir(this.dbPath);
    this.store = OrchestrationStore.open(this.dbPath);
    this.scheduler = PersistentMatrixScheduler.open(this.config, {
      store: this.store,
      now: opts.now,
      reviewPolicy: opts.reviewPolicy,
      workerScores: opts.workerScores,
    });
    this.reaperIntervalMs = Math.max(1, Math.floor(opts.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS));
    this.cuttlefishConfig = opts.cuttlefishConfig;
    this.headroomFilter = opts.headroomFilter ?? filterWorkersWithHeadroom;
    this.staleDispatchingContinuationMs = Math.max(
      0,
      Math.floor(opts.staleDispatchingContinuationMs ?? DEFAULT_STALE_DISPATCHING_CONTINUATION_MS),
    );
    this.expiredLeaseHandler = opts.onLeasesExpired;
    this.worktrees = {
      root: opts.worktreeRoot ?? ORCH_WORKTREE_ROOT,
      maxWorktrees: typeof opts.maxWorktrees === "number" && Number.isFinite(opts.maxWorktrees) && opts.maxWorktrees > 0
        ? Math.floor(opts.maxWorktrees)
        : DEFAULT_MAX_WORKTREES,
    };
    this.pruneRetainedFiles();
    this.store.contracts.recoverAppliedChecks();
    this.store.contracts.projectPending();
    this.recoverStaleDispatchingContinuations();
    if (opts.startReaper !== false) this.startReaper();
  }

  setResumeQueuedRunHandler(handler: ResumeQueuedRunHandler | undefined): void {
    // Repair pre-transaction versions' interrupted retries. Only queued
    // rows lacking both a scheduler request and an active lease are unstarted.
    if (handler && !this.closing) this.store.transactionImmediate(() => {
      const occupied = new Set([...this.scheduler.listQueue(), ...this.scheduler.listLeases().filter(l => l.state === "running")]
        .map(row => queueTaskKey(row.taskId, row.coordinatorId)));
      for (const row of this.store.listLiveContinuations(["queued"])) {
        if (occupied.has(queueTaskKey(row.taskId, row.coordinatorId))) continue;
        try {
          this.scheduler.requestAllocation(buildContinuationRequest(row, this.config), { allowedWorkerIds: new Set() });
        } catch (error) {
          this.store.markLiveContinuationState(row.taskId, row.coordinatorId, "failed", {
            expectedCurrentState: "queued", lastError: `Cannot restore queued request: ${String(error)}`,
          });
        }
      }
    });
    this.resumeQueuedRunHandler = handler;
    if (handler && !this.closing && !this.getControlState().queuePaused) void this.retryQueuedWithLiveHeadroom();
  }

  requestAllocation(request: AllocationRequest): AllocationResult {
    return this.scheduler.requestAllocation(request);
  }

  async requestAllocationWithLiveHeadroom(request: AllocationRequest, live?: { task: LiveRunTaskPayload; mode: LiveRunMode; admission?: import("./contracts/admission.js").Admission }): Promise<AllocationResult> {
    if (this.closing) throw new Error("orchestration runtime is closing");
    // No durable lease exists yet; keep refresh from closing this store while
    // the provider headroom check yields to another request or config reload.
    this.pendingAllocations++;
    try {
      const allowedWorkerIds = await this.resolveLiveHeadroomWorkerIds();
      if (this.closing) throw new Error("orchestration runtime is closing");
      return this.store.transactionImmediate(() => {
        const current = this.getLiveContinuation(request.taskId, request.coordinatorId);
        if (current?.state === "queued" || current?.state === "dispatching") {
          throw new ActiveTaskError(`Task ${request.taskId}/${request.coordinatorId} is already active (${current.state})`);
        }
        if (live) this.store.contracts.bind(live.task, live.admission);
        const result = this.scheduler.requestAllocation(request, { allowedWorkerIds });
        if (live) {
          const { task, mode } = live;
          const now = new Date().toISOString();
          const record: LiveRunContinuationRecord = {
            taskId: task.taskId, coordinatorId: task.coordinatorId, mode, task,
            enqueuedAt: now, updatedAt: now, retryCount: 0,
            state: result.ok ? "dispatching" : "queued",
          };
          if (result.ok) {
            record.allocationId = result.allocation.allocationId;
            record.lastDispatchedAt = now;
            this.store.upsertLiveContinuation(record);
          } else {
            record.runId = createBlockedOrchestrationRun(task.taskId, task.coordinatorId, mode, task.title);
            this.queueLiveContinuation(record);
          }
        }
        return result;
      });
    } finally {
      this.pendingAllocations--;
    }
  }

  tryAllocationNow(request: AllocationRequest): AllocationResult {
    return this.scheduler.tryAllocationNow(request);
  }

  async tryAllocationNowWithLiveHeadroom(request: AllocationRequest): Promise<AllocationResult> {
    if (this.closing) throw new Error("orchestration runtime is closing");
    // No durable lease exists yet; keep refresh from closing this store while
    // the provider headroom check yields to another request or config reload.
    this.pendingAllocations++;
    try {
      const allowedWorkerIds = await this.resolveLiveHeadroomWorkerIds();
      if (this.closing) throw new Error("orchestration runtime is closing");
      return this.scheduler.tryAllocationNow(request, { allowedWorkerIds });
    } finally {
      this.pendingAllocations--;
    }
  }

  heartbeatLease(leaseId: string, coordinatorId?: string): Lease {
    return this.store.transactionImmediate(() => {
      const active = this.scheduler.heartbeatLease(leaseId, coordinatorId);
      // Serial roles reserve together. Renew waiting reservations only from
      // a valid turn in the same allocation, never from a detached timer.
      const group = this.scheduler.listAllocations().find(a => a.leases.some(l => l.leaseId === leaseId));
      for (const peer of group?.leases ?? []) {
        if (peer.leaseId !== leaseId && peer.state === "running") {
          this.scheduler.heartbeatLease(peer.leaseId, peer.coordinatorId);
        }
      }
      return active;
    });
  }

  releaseLease(leaseId: string, coordinatorId?: string): Lease {
    const lease = this.scheduler.releaseLease(leaseId, coordinatorId);
    if (!this.getControlState().queuePaused) void this.retryQueuedWithLiveHeadroom();
    return lease;
  }

  expireLeases(now?: Date): Lease[] {
    const expired = this.scheduler.expireLeases(now);
    if (expired.length > 0) this.handleExpiredLeases(expired);
    if (expired.length > 0 && !this.getControlState().queuePaused) void this.retryQueuedWithLiveHeadroom();
    return expired;
  }

  setExpiredLeaseHandler(handler: ExpiredLeaseHandler | undefined): void {
    this.expiredLeaseHandler = handler;
  }

  listExpiredLeaseHandling(): ExpiredLeaseHandlingResult[] {
    return this.lastExpiredLeaseHandling.map((entry) => ({ ...entry }));
  }

  retryQueued(): AllocationResult[] {
    return this.promoteQueued();
  }

  async retryQueuedWithLiveHeadroom(): Promise<AllocationResult[]> {
    if (this.closing || this.getControlState().queuePaused) return [];
    return this.promoteQueued(await this.resolveLiveHeadroomWorkerIds());
  }

  // The scheduler queue and continuation live in the same SQLite store. Commit
  // dequeue + claim together and start handlers only after the commit succeeds.
  private promoteQueued(allowedWorkerIds?: Set<string>, onlyQueuedTaskKeys?: string[]): AllocationResult[] {
    if (this.closing || this.getControlState().queuePaused) return [];
    const results = this.store.transactionImmediate(() => {
      const skip = this.pausedTaskKeys();
      if (!this.resumeQueuedRunHandler) {
        for (const row of this.store.listLiveContinuations(["queued"])) skip.add(queueTaskKey(row.taskId, row.coordinatorId));
      }
      const promoted = this.scheduler.retryQueued({ allowedWorkerIds, skipQueuedTaskKeys: skip, onlyQueuedTaskKeys });
      for (const result of promoted) {
        if (!result.ok) continue;
        const { taskId, coordinatorId, allocationId } = result.allocation;
        this.store.claimQueuedLiveContinuation(taskId, coordinatorId, { allocationId });
      }
      return promoted;
    });
    this.dispatchRetryResults(results);
    return results;
  }

  validateLeaseForWorker(workerId: string, leaseId: string, taskId: string, coordinatorId: string): LeaseValidationResult {
    return this.scheduler.validateLeaseForWorker(workerId, leaseId, taskId, coordinatorId);
  }

  queueLiveContinuation(record: LiveRunContinuationRecord): void {
    // Capture the enqueue-time HEAD SHA once, if not already set by the
    // caller. This snapshot is never re-derived or refreshed afterward; see
    // resumeQueuedAllocation for the stale-HEAD detection that compares
    // against it at dispatch time.
    if (record.task.cwd && record.task.enqueueHeadSha === undefined) {
      record.task.enqueueHeadSha = resolveGitHeadSha(record.task.cwd);
    }
    // CONC-002: `record.runId`, when set, is already part of this INSERT/
    // UPDATE (upsertLiveContinuationInDb writes the `run_id` column as part
    // of the same statement) — a separate follow-up `stampContinuationRunId`
    // call used to run here, writing the identical value again outside the
    // upsert's own atomicity for no benefit, and leaving a window where a
    // crash between the two writes could be mistaken for a real
    // inconsistency. The upsert alone is sufficient.
    this.store.upsertLiveContinuation(record);
  }

  getLiveContinuation(taskId: string, coordinatorId: string): LiveRunContinuationRecord | undefined {
    return this.store.getLiveContinuation(taskId, coordinatorId);
  }

  deleteLiveContinuation(taskId: string, coordinatorId: string): void {
    this.store.deleteLiveContinuation(taskId, coordinatorId);
  }

  /** Both callers of this and markLiveContinuationFailed only ever resolve a
   *  continuation OUT of "dispatching" — the CAS guard (REL-004) makes
   *  whichever of the normal-completion path and the shutdown forced-failure
   *  sweep runs second a no-op instead of overwriting the first's outcome. */
  markLiveContinuationCompleted(taskId: string, coordinatorId: string, allocationId?: string): void {
    this.store.markLiveContinuationState(taskId, coordinatorId, "completed", {
      allocationId: allocationId ?? null,
      expectedCurrentState: "dispatching",
      expectedAllocationId: allocationId ?? null,
    });
  }

  markLiveContinuationFailed(taskId: string, coordinatorId: string, error: string, allocationId?: string): void {
    const failed = this.store.markLiveContinuationState(taskId, coordinatorId, "failed", {
      allocationId: allocationId ?? null,
      lastError: error,
      expectedCurrentState: "dispatching",
      expectedAllocationId: allocationId ?? null,
    });
    if (failed?.task.contractId && failed.mode === "single_worker_with_review" && this.resumeQueuedRunHandler && !this.closing) {
      const revision = this.scheduleRevision(failed);
      this.resumeDispatches.add(revision);
      void revision.finally(() => this.resumeDispatches.delete(revision));
    }
  }

  private async scheduleRevision(row: LiveRunContinuationRecord) {
    try {
      if (!this.store.contracts.canRevise(row)) return;
      const result = await this.retryFailedLiveContinuation(row.taskId, row.coordinatorId, row.task.contractId);
      logger.info(`Review revision for ${row.task.contractId} · ${result.ok ? result.state : result.reason}`);
    } catch (error) {
      logger.warn(`Review revision withheld for ${row.task.contractId} · ${String(error)}`);
    }
  }

  listWorkers() {
    return this.config.workers.map((worker) => ({ ...worker }));
  }

  subscriptionCapacity(workerId: string) {
    const snapshot = this.shadowHeadroom;
    if (!snapshot || Date.now() - snapshot.at > 60_000 || snapshot.at > Date.now()) return null;
    const status = snapshot.result.observed?.get(workerId);
    const remaining = status?.remainingPercent;
    return status?.source === "live" && !status.stale && !status.estimated && remaining != null && remaining >= 0 && remaining <= 100
      ? { remaining, reset: status.resetsAt && status.resetsAt > 0 && status.resetsAt <= 8640000000000
        ? new Date(status.resetsAt * 1000).toISOString() : null } : null;
  }

  /** Reuse the admission observation. Shadow routing must not probe a provider or expire a hold. */
  shadowCandidates(leaseId: string, allowedWorkerIds?: string[]) {
    const snapshot = this.shadowHeadroom;
    if (!snapshot || Date.now() - snapshot.at > 60_000 || snapshot.at > Date.now()) return [];
    const held = new Set(this.store.listHolds().flatMap(h => h.workerIds));
    const allowed = new Set(snapshot.result.allowed.map(w => w.id)
      .filter(id => !held.has(id) && (!allowedWorkerIds || allowedWorkerIds.includes(id))));
    return this.scheduler.qualifiedAlternatives(leaseId, allowed)
      .map(worker => ({ worker, status: snapshot.result.observed?.get(worker.id) }));
  }

  listLeases() {
    return this.scheduler.listLeases();
  }

  listQueue() {
    return this.scheduler.listQueue();
  }

  listAllocations() {
    return this.scheduler.listAllocations();
  }

  listLiveContinuations() {
    return this.store.listLiveContinuations();
  }

  getControlState(): QueuePauseState {
    return this.store.getQueuePauseState();
  }

  listTaskPauses(): TaskPauseRecord[] {
    return this.store.listTaskPauses();
  }

  pauseQueue(reason?: string): QueuePauseState {
    const state = {
      queuePaused: true,
      pausedAt: new Date().toISOString(),
      pauseReason: sanitizePauseReason(reason),
    };
    this.store.setQueuePauseState(state);
    appendOrchestrationAudit("orchestration.queue.pause", state, this.dbPath);
    return state;
  }

  async resumeQueue(): Promise<{ controlState: QueuePauseState; retryResults: AllocationResult[] }> {
    const controlState = { queuePaused: false, pausedAt: null, pauseReason: null };
    this.store.setQueuePauseState(controlState);
    appendOrchestrationAudit("orchestration.queue.resume", controlState, this.dbPath);
    const retryResults = await this.retryQueuedWithLiveHeadroom();
    return { controlState, retryResults };
  }

  pauseTask(taskId: string, coordinatorId: string, opts: { reason?: string; managerName?: string } = {}): TaskPauseRecord {
    const record: TaskPauseRecord = {
      taskId,
      coordinatorId,
      pausedAt: new Date().toISOString(),
      pauseReason: sanitizePauseReason(opts.reason),
      managerName: sanitizeOptional(opts.managerName),
    };
    this.store.setTaskPause(record);
    appendOrchestrationAudit("orchestration.queue.pause_task", record, this.dbPath);
    return record;
  }

  async resumeTask(taskId: string, coordinatorId: string): Promise<{ paused: boolean; retryResults: AllocationResult[] }> {
    const paused = this.store.deleteTaskPause(taskId, coordinatorId);
    appendOrchestrationAudit("orchestration.queue.resume_task", { taskId, coordinatorId, paused }, this.dbPath);
    if (this.getControlState().queuePaused) return { paused, retryResults: [] };
    const allowedWorkerIds = await this.resolveLiveHeadroomWorkerIds();
    if (this.closing) throw new Error("orchestration runtime is closing");
    if (this.getControlState().queuePaused) return { paused, retryResults: [] };
    return { paused, retryResults: this.promoteQueued(allowedWorkerIds, [queueTaskKey(taskId, coordinatorId)]) };
  }

  listHolds(opts: { includeInactive?: boolean } = {}): HoldRecord[] {
    this.expireHoldsAndWakeQueue();
    return this.store.listHolds(opts);
  }

  createHold(input: HoldCreateInput): HoldRecord {
    if (uniqueNonEmpty(input.roles ?? []).length > 0) {
      throw new Error("role-based holds are not supported; specify explicit workerIds");
    }
    const now = new Date();
    const ttlMs = Math.max(1, Math.floor(input.ttlMs));
    const record: HoldRecord = {
      holdId: `hold_${randomUUID()}`,
      managerName: input.managerName,
      state: "active",
      roles: uniqueNonEmpty(input.roles ?? []),
      workerIds: uniqueNonEmpty(input.workerIds ?? []),
      taskId: sanitizeOptional(input.taskId),
      coordinatorId: sanitizeOptional(input.coordinatorId),
      reason: sanitizePauseReason(input.reason),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    };
    this.store.upsertHold(record);
    appendOrchestrationAudit("orchestration.hold.create", record, this.dbPath);
    return record;
  }

  extendHold(holdId: string, ttlMs: number): HoldRecord | undefined {
    this.store.expireHolds();
    const current = this.store.getHold(holdId);
    if (!current || current.state !== "active") return current;
    const now = new Date();
    const updated = {
      ...current,
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + Math.max(1, Math.floor(ttlMs))).toISOString(),
    };
    this.store.upsertHold(updated);
    appendOrchestrationAudit("orchestration.hold.extend", updated, this.dbPath);
    return updated;
  }

  cancelHold(holdId: string): HoldRecord | undefined {
    const wasActive = this.store.getHold(holdId)?.state === "active";
    const hold = this.store.cancelHold(holdId);
    appendOrchestrationAudit("orchestration.hold.cancel", { holdId, state: hold?.state ?? "not_found" }, this.dbPath);
    if (wasActive && hold?.state === "cancelled" && !this.closing && !this.getControlState().queuePaused) {
      void this.retryQueuedWithLiveHeadroom();
    }
    return hold;
  }

  async retryFailedLiveContinuation(taskId: string, coordinatorId: string, revises?: string): Promise<RetryLiveContinuationResult> {
    const current = this.store.getLiveContinuation(taskId, coordinatorId);
    if (!current) {
      return {
        ok: false,
        reason: "not_found",
        message: `no live continuation found for ${taskId}/${coordinatorId}`,
      };
    }
    if (current.state !== "failed") {
      return {
        ok: false,
        reason: "invalid_state",
        message: `live continuation ${taskId}/${coordinatorId} is ${current.state}; only failed continuations can be retried manually`,
      };
    }
    if (current.retryCount >= DEFAULT_MAX_LIVE_CONTINUATION_RETRIES) {
      return {
        ok: false,
        reason: "invalid_state",
        message: `live continuation ${taskId}/${coordinatorId} reached retry limit (${current.retryCount})`,
      };
    }

    // Keep the failure retryable while the headroom provider is pending.
    const key = queueTaskKey(taskId, coordinatorId);
    const allowed = await this.resolveLiveHeadroomWorkerIds();
    if (this.closing) throw new Error("orchestration runtime is closing");
    const paused = this.getControlState().queuePaused || this.pausedTaskKeys().has(key);
    let queued: LiveRunContinuationRecord | undefined;
    const result = this.store.transactionImmediate(() => {
      const latest = this.getLiveContinuation(taskId, coordinatorId);
      if (latest?.updatedAt !== current.updatedAt || latest.retryCount !== current.retryCount
        || latest.task.contractId !== current.task.contractId || (revises && latest.task.contractId !== revises)) return;
      queued = this.store.markLiveContinuationState(taskId, coordinatorId, "queued", {
        allocationId: null, lastError: null, expectedCurrentState: "failed",
        expectedAllocationId: current.allocationId ?? null,
      });
      if (!queued) return;
      this.store.contracts.retry(queued, this.config, revises);
      const admission = this.scheduler.requestAllocation(buildContinuationRequest(queued, this.config), {
        allowedWorkerIds: paused || !this.resumeQueuedRunHandler ? new Set() : allowed,
      });
      if (admission.ok) this.store.claimQueuedLiveContinuation(taskId, coordinatorId, { allocationId: admission.allocation.allocationId });
      return admission;
    });
    if (!queued || !result) return { ok: false, reason: "invalid_state", message: "Continuation changed during retry" };
    if (paused) return { ok: true, state: "paused", continuation: queued, controlState: this.getControlState() };
    if (!result.ok) return { ok: true, state: "blocked_resource", continuation: queued, queueItem: result.queueItem, reviewPolicy: result.reviewPolicy };
    this.dispatchRetryResults([result]);
    return {
      ok: true,
      state: "dispatching",
      continuation: this.store.getLiveContinuation(taskId, coordinatorId) ?? queued,
      allocation: result.allocation,
      reviewPolicy: result.reviewPolicy,
    };
  }

  hasActiveWork(): boolean {
    return this.pendingAllocations > 0
      || this.scheduler.listLeases().some((lease) => lease.state === "running")
      || this.scheduler.listQueue().length > 0
      || this.store.listLiveContinuations(["queued", "dispatching"]).length > 0
      || this.resumeDispatches.size > 0
      // Final lane checks run after the worker leases and continuation end.
      || this.store.contracts.hasActiveLaneValidation();
  }

  getWorktreeOptions(): WorktreeOptions {
    return { ...this.worktrees };
  }

  getStore(): OrchestrationStore {
    return this.store;
  }

  reapWorktrees(): WorktreeHandle[] {
    const activeTaskIds = new Set(
      this.scheduler.listLeases()
        .filter((lease) => lease.state === "running")
        .map((lease) => lease.taskId),
    );
    for (const row of this.store.listLiveContinuations(["dispatching"])) activeTaskIds.add(row.taskId);
    for (const taskId of listProtectedDualLaneTaskIds()) activeTaskIds.add(taskId);
    return reapOrphanedWorktrees(this.worktrees.root, activeTaskIds);
  }

  close(): void {
    this.closing = true;
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    this.scheduler.close();
    this.store.close();
  }

  async prepareForShutdown(reason = "gateway shutting down gracefully", timeoutMs = DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS): Promise<void> {
    this.closing = true;
    const wait = this.waitForResumeDispatches(timeoutMs);
    if (wait) await wait;
    for (const continuation of this.store.listLiveContinuations(["dispatching"])) {
      if (this.store.contracts.recover(continuation)) {
        this.markLiveContinuationCompleted(continuation.taskId, continuation.coordinatorId, continuation.allocationId);
        continue;
      }
      interruptOrchestrationRun(continuation.runId, reason);
      this.markLiveContinuationFailed(continuation.taskId, continuation.coordinatorId, reason, continuation.allocationId);
    }
    for (const lease of this.scheduler.listLeases()) {
      if (lease.state !== "running") continue;
      try {
        this.scheduler.releaseLease(lease.leaseId, lease.coordinatorId);
      } catch (err) {
        logger.warn(`Orchestration shutdown release failed for lease ${lease.leaseId}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  private dispatchRetryResults(results: AllocationResult[]): void {
    for (const result of results) {
      if (!result.ok) continue;
      if (this.closing) {
        this.releaseAllocationLeases(result.allocation, { retryQueued: false });
        continue;
      }
      const dispatch = this.resumeQueuedAllocation(result.allocation, result.reviewPolicy).catch((err) => {
        logger.error(`Queued orchestration resume crashed for ${result.allocation.taskId}/${result.allocation.coordinatorId}: ${err instanceof Error ? err.message : err}`);
      });
      this.resumeDispatches.add(dispatch);
      dispatch.finally(() => this.resumeDispatches.delete(dispatch));
    }
  }

  private handleExpiredLeases(leases: Lease[]): void {
    if (!this.expiredLeaseHandler) {
      this.lastExpiredLeaseHandling = leases.map((lease) => ({
        leaseId: lease.leaseId,
        sessionId: null,
        status: "unmapped",
        interruptible: false,
      }));
      return;
    }
    try {
      const handled = this.expiredLeaseHandler(leases);
      this.lastExpiredLeaseHandling = handled?.map((entry) => ({ ...entry })) ?? [];
    } catch (err) {
      logger.warn(`Orchestration expired-lease handler failed: ${err instanceof Error ? err.message : String(err)}`);
      this.lastExpiredLeaseHandling = leases.map((lease) => ({
        leaseId: lease.leaseId,
        sessionId: null,
        status: "not_interruptible",
        interruptible: false,
      }));
    }
  }

  private async resumeQueuedAllocation(allocation: Allocation, reviewPolicy: ReviewPolicySummary): Promise<void> {
    if (!this.resumeQueuedRunHandler) {
      logger.warn(
        `No orchestration resume handler is registered for ${allocation.taskId}/${allocation.coordinatorId}; leaving continuation queued.`,
      );
      this.releaseAllocationLeases(allocation, { retryQueued: false });
      return;
    }
    const claimed = this.store.getLiveContinuation(allocation.taskId, allocation.coordinatorId);
    if (claimed?.state !== "dispatching" || claimed.allocationId !== allocation.allocationId) {
      logger.warn(
        `Orchestration invariant violated: resumed allocation ${allocation.allocationId} for ${allocation.taskId}/${allocation.coordinatorId} had no queued continuation; releasing leases.`,
      );
      this.releaseAllocationLeases(allocation);
      return;
    }
    this.warnIfHeadDriftedSinceEnqueue(claimed);
    try {
      this.store.contracts.load(claimed.task, claimed.mode);
      await this.resumeQueuedRunHandler({
        continuation: claimed,
        allocation,
        reviewPolicy,
      });
      this.markLiveContinuationCompleted(claimed.taskId, claimed.coordinatorId, allocation.allocationId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Queued orchestration resume failed for ${claimed.taskId}/${claimed.coordinatorId}: ${message}`);
      this.releaseAllocationLeases(allocation);
      this.markLiveContinuationFailed(claimed.taskId, claimed.coordinatorId, message, allocation.allocationId);
    }
  }

  // Detection-only: logs when the target repo's HEAD moved between enqueue
  // and dispatch. Does not block, delay, or otherwise alter dispatch — the
  // design question of what (if anything) to do about drift is out of scope
  // here and owned by a future change.
  private warnIfHeadDriftedSinceEnqueue(continuation: LiveRunContinuationRecord): void {
    const { cwd, enqueueHeadSha } = continuation.task;
    if (!cwd || !enqueueHeadSha) return;
    const currentHeadSha = resolveGitHeadSha(cwd);
    if (!currentHeadSha || currentHeadSha === enqueueHeadSha) return;
    logger.warn(
      `Orchestration task ${continuation.taskId}/${continuation.coordinatorId} is dispatching against a moved HEAD: `
      + `repo ${cwd} was at ${enqueueHeadSha} when enqueued but is now at ${currentHeadSha}.`,
    );
  }

  private releaseAllocationLeases(allocation: Allocation, opts: { retryQueued?: boolean } = {}): void {
    for (const lease of allocation.leases) {
      try {
        this.scheduler.releaseLease(lease.leaseId, lease.coordinatorId);
      } catch (err) {
        logger.warn(`Orchestration invariant cleanup failed for lease ${lease.leaseId}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (opts.retryQueued !== false && !this.closing && !this.getControlState().queuePaused) void this.retryQueuedWithLiveHeadroom();
  }

  private recoverStaleDispatchingContinuations(): void {
    const cutoff = Date.now() - this.staleDispatchingContinuationMs;
    // TMP-CUT-013: the wall clock alone is vulnerable to skew/adjustment
    // (NTP jumps, manual clock changes), which can hide or fabricate
    // staleness. Cross-check it against the monotonic boot-generation
    // counter: a continuation stamped with a strictly older boot generation
    // than the current one was left dispatching by a prior process and is
    // stale regardless of what the wall clock says. Neither check replaces
    // the other; a continuation is recovered if either says it's stale.
    const currentBootGeneration = this.store.getBootGeneration();
    const liveAllocationIds = new Set(this.scheduler.listAllocations().map((a) => a.allocationId));
    for (const continuation of this.store.listLiveContinuationsWithGeneration(["dispatching"])) {
      // CONC-006 follow-up: this recovery pass now also runs on the reaper's
      // periodic tick, not just at boot, so it can observe a continuation
      // that's been "dispatching" for longer than the stale threshold while
      // genuinely still in progress in THIS process — no heartbeat refreshes
      // `updatedAt` while a run is executing. Nothing but the wall clock
      // distinguishes that from a real orphan there, so gate the clock-based
      // check on the allocation no longer being live; a continuation whose
      // allocation is still held cannot be a same-process orphan regardless
      // of how long it's been running. The boot-generation check needs no
      // such guard — a strictly older boot generation is only possible for a
      // continuation left behind by a process that no longer exists, so
      // nothing in the current process could still be completing it.
      const updatedAt = Date.parse(continuation.updatedAt);
      const allocationIsLive = continuation.allocationId !== undefined && liveAllocationIds.has(continuation.allocationId);
      const staleByClock = !allocationIsLive && !(Number.isFinite(updatedAt) && updatedAt > cutoff);
      const staleByGeneration = typeof continuation.bootGeneration === "number"
        && continuation.bootGeneration < currentBootGeneration;
      if (!staleByClock && !staleByGeneration) continue;
      const error = `Recovered stale dispatching continuation after runtime restart`;
      logger.warn(`Orchestration ${error}: ${continuation.taskId}/${continuation.coordinatorId}`);
      if (this.store.contracts.recover(continuation)) {
        this.markLiveContinuationCompleted(continuation.taskId, continuation.coordinatorId, continuation.allocationId);
      } else {
        recoverOrchestrationRun(continuation, DEFAULT_MAX_LIVE_CONTINUATION_RETRIES, error);
        this.markLiveContinuationFailed(continuation.taskId, continuation.coordinatorId, error, continuation.allocationId);
      }
      const allocation = continuation.allocationId
        ? this.scheduler.listAllocations().find((candidate) => candidate.allocationId === continuation.allocationId)
        : undefined;
      if (allocation) this.releaseAllocationLeases(allocation, { retryQueued: false });
    }
    const liveBlockedRunIds = new Set(
      this.store.listLiveContinuations(["queued", "dispatching"])
        .filter(c => c.state === "queued" || c.task.contractId)
        .map((c) => c.runId)
        .filter((id): id is string => id !== undefined),
    );
    sweepOrphanedOrchestrationRuns(liveAllocationIds, liveBlockedRunIds);
  }

  private waitForResumeDispatches(timeoutMs: number): Promise<void> | undefined {
    if (this.resumeDispatches.size === 0) return undefined;
    const pending = Promise.allSettled([...this.resumeDispatches]).then(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        logger.warn(`Timed out waiting for ${this.resumeDispatches.size} orchestration resume dispatch(es) during shutdown`);
        resolve();
      }, Math.max(0, timeoutMs));
      timer.unref?.();
    });
    return Promise.race([pending, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async resolveLiveHeadroomWorkerIds(): Promise<Set<string> | undefined> {
    this.shadowHeadroom = undefined;
    const heldWorkerIds = this.activeHeldWorkerIds();
    if (!this.cuttlefishConfig) {
      if (heldWorkerIds.size === 0) return undefined;
      return new Set(this.config.workers.map((worker) => worker.id).filter((workerId) => !heldWorkerIds.has(workerId)));
    }
    try {
      const at = Date.now();
      const result = await this.headroomFilter(this.config.workers, this.cuttlefishConfig);
      this.shadowHeadroom = { at, result };
      if (result.rejected.length > 0) {
        logger.debug(
          `Orchestration headroom filtered ${result.rejected.length} worker(s): ${
            result.rejected.map(({ worker, headroom }) => `${worker.id}:${headroom.reason}`).join(", ")
          }`,
        );
      }
      return new Set(result.allowed.map((worker) => worker.id).filter((workerId) => !heldWorkerIds.has(workerId)));
    } catch (err) {
      logger.warn(`Orchestration headroom filter failed closed: ${err instanceof Error ? err.message : String(err)}`);
      return new Set();
    }
  }

  private activeHeldWorkerIds(): Set<string> {
    this.store.expireHolds();
    return new Set(this.store.listHolds().flatMap((hold) => hold.workerIds));
  }

  private pausedTaskKeys(): Set<string> {
    return new Set(this.store.listTaskPauses().map((pause) => queueTaskKey(pause.taskId, pause.coordinatorId)));
  }

  private startReaper(): void {
    if (this.reaper) return;
    this.expireLeases();
    this.expireHoldsAndWakeQueue();
    this.reapWorktrees();
    this.reaper = setInterval(() => {
      this.expireLeases();
      this.expireHoldsAndWakeQueue();
      this.reapWorktrees();
      this.pruneRetainedFiles();
      // CONC-006: recoverStaleDispatchingContinuations() previously only ran
      // once, in the constructor at process boot. A task that hangs mid-run
      // without the process itself crashing (a wedged dispatch, a worker
      // that never resolves) was never caught until the next restart — no
      // process boundary meant no "boot" for the next-boot recovery pass to
      // run at. Re-running it on the existing reaper tick catches
      // same-process staleness too; it is idempotent (recomputes the
      // wall-clock cutoff and only acts on continuations past it or from an
      // older boot generation) so calling it repeatedly is safe.
      this.recoverStaleDispatchingContinuations();
    }, this.reaperIntervalMs);
    this.reaper.unref?.();
  }

  private expireHoldsAndWakeQueue(): number {
    const expired = this.store.expireHolds();
    if (expired > 0 && !this.closing && !this.getControlState().queuePaused) {
      void this.retryQueuedWithLiveHeadroom();
    }
    return expired;
  }

  private pruneRetainedFiles(): void {
    try {
      pruneOrchestrationTelemetry();
    } catch (err) {
      logger.warn(`Orchestration telemetry pruning failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      pruneRecoveryNotices(this.recoveryDir);
    } catch (err) {
      logger.warn(`Orchestration recovery notice pruning failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      reapExpiredReviewBundles();
    } catch (err) {
      logger.warn(`Orchestration review bundle pruning failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function createOrchestrationRuntimeFromConfig(
  config: CuttlefishConfig,
  opts: OrchestrationRuntimeOptions = {},
): OrchestrationRuntime | undefined {
  if (config.orchestration?.enabled !== true) return undefined;
  return new OrchestrationRuntime({
    configDir: config.orchestration.configDir,
    dbPath: config.orchestration.dbPath,
    reaperIntervalMs: config.orchestration.reaperIntervalMs,
    worktreeRoot: config.orchestration.worktreeRoot,
    maxWorktrees: config.orchestration.maxWorktrees,
    reviewPolicy: resolveCrossFamilyReviewPolicy(config.orchestration),
    cuttlefishConfig: config,
    workerScores: opts.workerScores ?? resolveEmpiricalWorkerScores(config),
    ...opts,
  });
}

export function resolveLiveLeaseDurationMs(config: CuttlefishConfig): number {
  const configured = config.orchestration?.leaseDurationMs;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_LEASE_DURATION_MS;
}

// Best-effort HEAD SHA lookup used only for stale-HEAD *detection* (logging).
// Never throws: a missing/non-git cwd, missing git binary, or timeout all
// resolve to `undefined`, which callers treat as "nothing to compare".
function resolveGitHeadSha(cwd: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_HEAD_SHA_TIMEOUT_MS,
    }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}


function resolveEmpiricalWorkerScores(config: CuttlefishConfig): Record<string, number> | undefined {
  if (config.orchestration?.empiricalRouting !== true) return undefined;
  try {
    const telemetry = readOrchestrationTelemetry(undefined, {
      maxBytes: EMPIRICAL_ROUTING_MAX_BYTES,
      maxRecords: EMPIRICAL_ROUTING_MAX_RECORDS,
    });
    if (telemetry.skippedLines > 0) {
      logger.warn(`Orchestration empirical routing skipped ${telemetry.skippedLines} malformed telemetry line(s)`);
    }
    return computeWorkerScores(telemetry.records, { now: new Date() });
  } catch (err) {
    logger.warn(`Orchestration empirical routing disabled for this boot: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function resolveRecoveryDir(dbPath: string): string {
  return dbPath === ORCH_DB ? ORCH_RECOVERY_DIR : path.join(path.dirname(dbPath), "orchestration-recovery");
}

function sanitizePauseReason(reason: string | undefined): string | null {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  return trimmed ? trimmed.slice(0, 500) : null;
}

function sanitizeOptional(value: string | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed.slice(0, 200) : null;
}

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
