import { laneBinding, validateAppliedLane, type LaneDecisions } from "./contracts/lanes.js";
import { safeWriteFile } from "../shared/safe-write.js";
import { archiveLosingLane, commitSelection, patchDigest, verifiedPatch, verifyLaneArchive } from "./lane-selection.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMessages } from "../sessions/registry.js";
import { getArtifactLineage } from "../artifact-lineage/index.js";
import { logger } from "../shared/logger.js";
import { appendOrchestrationAudit } from "./audit.js";
import { recordOrchestrationArtifact } from "./run-ledger-integration.js";
import {
  dualLaneTaskDir,
  readDualLaneManifest,
  updateDualLaneManifest,
  type DualLaneManifestLane,
} from "./dual-lane-state.js";
import type { OrchestrationStore, ArtifactKind, ArtifactRecord } from "./store.js";
import {
  applyPatchToGitWorkspace,
  gitHeadRevision,
  isGitWorkspaceDirty,
  patchWorktree,
} from "./worktree.js";
import { safePathSegment } from "./path-segments.js";

/** Largest artifact the API will read back. Writes are not limited. */
const MAX_ARTIFACT_BYTES = 2_000_000;
/** Base directories with an apply in progress in this process. */
const applyLocks = new Set<string>();

export interface ArtifactContent {
  record: ArtifactRecord;
  /** Text for display. Read `record.path` for the exact bytes of a patch. */
  content: string;
}

export type DualLaneApplyResult =
  | { ok: false; reason: "not_found" | "invalid_state" | "invalid_lane" | "dirty_base" | "missing_worktree" | "empty_patch" | "conflict" | "apply_in_progress"; message: string }
  | { ok: true; taskId: string; selectedLane: "openai" | "anthropic"; baseCwd: string; patchPath: string; attemptId: string };

export async function applyAndValidateWinner(opts: Parameters<typeof applyDualLaneWinner>[0] & { store: OrchestrationStore }) {
  const application: { owner?: LaneDecisions } = {};
  try {
    const applied = applyWinner(opts, application);
    if (!applied.ok || !application.owner) return applied;
    const verification = await validateAppliedLane(opts.store, opts.taskId, opts.coordinatorId, applied.patchPath, application.owner);
    return { ...applied, verification, human: applied.selectedLane, execution: "applied" };
  } catch (error) {
    try { application.owner?.interrupt(); }
    catch (lost) { logger.warn("Lane interruption deferred to boot recovery: " + String(lost)); }
    throw error;
  }
}

/** Store the prompt shared by both lanes. */
export function writeDualLanePromptArtifact(
  taskId: string,
  coordinatorId: string,
  prompt: string,
  store?: OrchestrationStore,
  opts: { now?: () => Date; runId?: string } = {},
): ArtifactRecord {
  return writeArtifact({ taskId, coordinatorId, kind: "prompt", lane: null, content: prompt, store, now: opts.now, runId: opts.runId });
}

/** Store one lane's model output. */
export function writeDualLaneOutputArtifact(
  taskId: string,
  coordinatorId: string,
  lane: "openai" | "anthropic",
  content: string,
  store?: OrchestrationStore,
  opts: { now?: () => Date; runId?: string } = {},
): ArtifactRecord {
  return writeArtifact({ taskId, coordinatorId, kind: "output", lane, content, store, now: opts.now, runId: opts.runId });
}

/** Store one lane's patch. */
export function writeDualLaneDiffArtifact(
  taskId: string,
  coordinatorId: string,
  lane: "openai" | "anthropic",
  content: Buffer,
  store?: OrchestrationStore,
  opts: { now?: () => Date; runId?: string } = {},
): ArtifactRecord {
  return writeArtifact({ taskId, coordinatorId, kind: "diff", lane, content, store, now: opts.now, runId: opts.runId });
}

/**
 * Read every artifact of one kind for a run, from the store or from disk without one.
 * A single artifact over the read limit fails the whole call. See ART-LIST-001 in
 * docs/TODO_LEDGER.md.
 */
export function listArtifactContents(
  store: OrchestrationStore | undefined,
  taskId: string,
  kind: ArtifactKind,
  coordinatorId: string,
): ArtifactContent[] {
  const records = store?.listArtifactRecords(taskId, kind, coordinatorId) ?? discoverDualLaneArtifacts(taskId, kind, coordinatorId);
  return records.map((record) => ({ record, content: readArtifactFile(record.path) }));
}

/**
 * Apply the winning patch to the base working tree and archive the other lane.
 *
 * Refuses a dirty base, a moved base commit, a lane that changed since comparison,
 * and any run with an unreconciled apply. Expected refusals are returned; storage
 * and cleanup failures throw, possibly after the patch was applied.
 */
export function applyDualLaneWinner(opts: {
  taskId: string;
  coordinatorId: string;
  winnerLane: string;
  store?: OrchestrationStore;
}): DualLaneApplyResult {
  return applyWinner(opts);
}

function applyWinner(opts: Parameters<typeof applyDualLaneWinner>[0], application?: { owner?: LaneDecisions }): DualLaneApplyResult {
  const selectedLane = parseLane(opts.winnerLane);
  if (!selectedLane) return { ok: false, reason: "invalid_lane", message: `invalid dual-lane winner: ${opts.winnerLane}` };
  const manifest = readDualLaneManifest(opts.taskId, opts.coordinatorId);
  if (!manifest) return { ok: false, reason: "not_found", message: `no dual-lane run found for task ${opts.taskId}` };
  try {
    const bound = laneBinding(manifest, opts.store);
    if (bound && !application) throw Error("Versioned application requires final validation");
    // V1 always requires explicit selection. Never let a restored manifest
    // send a different requested lane through the legacy direct-apply path.
    if (bound && (manifest.state !== "selected" || !manifest.selectedLane)) {
      throw Error("Select the requested winner before applying");
    }
    if (bound && application) {
      application.owner = opts.store!.contracts.lanes(bound);
      application.owner.verify(manifest, "apply");
    }
  } catch (error) {
    return { ok: false, reason: "invalid_state", message: String(error) };
  }
  if (manifest.cleanupPending) return { ok: false, reason: "invalid_state", message: "Repeat selection of the recorded winner to finish archived lane cleanup" };
  if (manifest.pendingApply || manifest.appliedAttemptId) {
    return { ok: false, reason: "invalid_state", message: manifest.pendingApply
      ? `Reconcile pending apply ${manifest.pendingApply.attemptId} before retrying`
      : `Already applied as ${manifest.appliedAttemptId}` };
  }
  if (manifest.state !== "selection_required" && manifest.state !== "selected") {
    return {
      ok: false,
      reason: "invalid_state",
      message: `dual-lane run ${opts.taskId} is ${manifest.state}; apply requires selection_required or selected`,
    };
  }
  if (manifest.state === "selected" && manifest.selectedLane && manifest.selectedLane !== selectedLane) {
    return {
      ok: false,
      reason: "invalid_lane",
      message: `dual-lane run ${opts.taskId} selected ${manifest.selectedLane}; refused requested ${selectedLane}`,
    };
  }
  const winner = manifest.lanes.find((lane) => lane.id === selectedLane);
  if (!winner) return { ok: false, reason: "invalid_lane", message: `dual-lane run ${opts.taskId} has no ${selectedLane} lane` };
  if (!fs.existsSync(winner.worktree.path)) {
    return { ok: false, reason: "missing_worktree", message: `winner worktree is missing: ${winner.worktree.path}` };
  }
  const lockKey = path.resolve(manifest.baseCwd);
  if (applyLocks.has(lockKey)) return { ok: false, reason: "apply_in_progress", message: `another dual-lane apply is already in progress for ${manifest.baseCwd}` };
  applyLocks.add(lockKey);
  try {
    if (isGitWorkspaceDirty(manifest.baseCwd)) {
      recordPatchAttempt(opts.store, opts.taskId, selectedLane, "failed", manifest.baseCwd, null, "base working tree is dirty");
      return { ok: false, reason: "dirty_base", message: "base working tree is dirty; apply refused" };
    }
    if (!winner.worktree.baseRevision || gitHeadRevision(manifest.baseCwd) !== winner.worktree.baseRevision) {
      return { ok: false, reason: "conflict", message: "Base revision changed or is unknown. Review against the current base before applying." };
    }
    const loser = manifest.lanes.find(lane => lane.id !== selectedLane);
    if (!loser) return { ok: false, reason: "invalid_state", message: "Missing alternative lane" };
    let patch: Buffer;
    let archive = loser.archive;
    try {
      patch = verifiedPatch(winner);
      if (!archive) archive = archiveLosingLane(manifest, loser);
      verifyLaneArchive(loser, archive);
    } catch (error) {
      return { ok: false, reason: "conflict", message: String(error) };
    }
    if (patch.length === 0) {
      recordPatchAttempt(opts.store, opts.taskId, selectedLane, "failed", manifest.baseCwd, null, "winner patch is empty");
      return { ok: false, reason: "empty_patch", message: "winner patch is empty" };
    }
    const patchRecord = writeArtifact({
      taskId: opts.taskId,
      coordinatorId: manifest.coordinatorId,
      kind: "patch_apply",
      // Keep prior revisions verifiable when a task ID is used again.
      lane: selectedLane,
      contractId: manifest.contractId,
      content: patch,
      store: opts.store,
      note: "dual-lane apply patch",
    });
    // STT-CF-002: the git-apply, DB insert, and JSON manifest write are three
    // unsynchronized substrates. Durably mark the attempt as in-flight BEFORE
    // mutating the real git tree, so a crash mid-apply leaves evidence the
    // attempt happened rather than silent inconsistency. Cleared once the
    // outcome (applied/failed) has been durably recorded below.
    const attemptId = `apply_${randomUUID()}`;
    application?.owner?.claimApply(manifest, attemptId);
    const withPendingApply = updateDualLaneManifest({
      ...manifest,
      pendingApply: { attemptId, lane: selectedLane, startedAt: new Date().toISOString(), patchPath: patchRecord.path,
        patchDigest: patchDigest(patch), baseRevision: winner.worktree.baseRevision },
    });
    application?.owner?.heartbeat("apply");
    try {
      applyPatchToGitWorkspace(manifest.baseCwd, patch);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recordPatchAttempt(opts.store, opts.taskId, selectedLane, "failed", manifest.baseCwd, patchRecord.path, message, attemptId);
      application?.owner?.record(withPendingApply, "apply", patchRecord.path, [], "Application failed");
      updateDualLaneManifest({ ...withPendingApply, pendingApply: null });
      return { ok: false, reason: "conflict", message: `winner patch conflicts or cannot apply: ${message}` };
    }
    const attempt = recordPatchAttempt(opts.store, opts.taskId, selectedLane, "applied", manifest.baseCwd, patchRecord.path, null, attemptId);
    const applied = { ...withPendingApply, appliedAttemptId: attemptId, pendingApply: null };
    if (loser.archive) updateDualLaneManifest(applied);
    else commitSelection(applied, winner, loser, archive);
    return {
      ok: true,
      taskId: opts.taskId,
      selectedLane,
      baseCwd: manifest.baseCwd,
      patchPath: patchRecord.path,
      attemptId: attempt,
    };
  } finally {
    applyLocks.delete(lockKey);
  }
}

/** Store the prompt and both lanes' output and patches. Lane failures are logged, not thrown. */
export function persistDualLaneArtifacts(opts: {
  taskId: string;
  coordinatorId: string;
  prompt: string;
  lanes: DualLaneManifestLane[];
  patches?: ReadonlyMap<string, Buffer>;
  store?: OrchestrationStore;
  now?: () => Date;
  /**
   * Run-ledger run id for the orchestration run that produced these
   * artifacts (ARC-CF-102 / DAT-BUS-002). Optional and additive: when
   * supplied, each persisted artifact is also linked to the run via
   * `addArtifactReference` so the run-ledger becomes a canonical record of
   * what a run touched. Callers that don't have a runId (or don't yet pass
   * one) keep prior behavior unchanged.
   */
  runId?: string;
}): void {
  writeDualLanePromptArtifact(opts.taskId, opts.coordinatorId, opts.prompt, opts.store, { now: opts.now, runId: opts.runId });
  // CAS-CF-001: persistence of each lane's result must be independent — a
  // downstream I/O failure writing one lane's artifact must not prevent the
  // other (already-completed) lane's artifact from being persisted, and must
  // not propagate out of this function and trigger the caller's failure
  // cleanup, which would otherwise discard both lanes' completed worktrees
  // over an unrelated artifact-write error.
  for (const lane of opts.lanes) {
    try {
      writeDualLaneOutputArtifact(opts.taskId, opts.coordinatorId, lane.id, rawOutputForSession(lane.session.sessionId), opts.store, { now: opts.now, runId: opts.runId });
    } catch (err) {
      logger.warn(`Dual-lane output artifact persistence failed for ${lane.id} (task ${opts.taskId}): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      writeDualLaneDiffArtifact(opts.taskId, opts.coordinatorId, lane.id, opts.patches?.get(lane.id) ?? patchWorktree(lane.worktree), opts.store, { now: opts.now, runId: opts.runId });
    } catch (err) {
      logger.warn(`Dual-lane diff artifact persistence failed for ${lane.id} (task ${opts.taskId}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function rawOutputForSession(sessionId: string): string {
  const assistantMessages = getMessages(sessionId)
    .filter((message) => message.role === "assistant")
    .map((message) => message.content);
  if (assistantMessages.length === 0) return "[raw model output unavailable in session transcript]";
  return assistantMessages.join("\n\n");
}

/**
 * Store an implementation patch under its run and role, then read it back and
 * compare digests. Throws if the stored copy differs, so the caller keeps the worktree.
 */
export function saveImplementationPatch(taskId: string, coordinatorId: string, runId: string, role: string,
  baseRevision: string | undefined, patch: Buffer, store: OrchestrationStore): ArtifactRecord {
  const digest = patchDigest(patch);
  const record = writeArtifact({ taskId, coordinatorId, runId, lane: `${runId}-${role}`, kind: "diff",
    content: patch, store, note: `base ${baseRevision}, sha256 ${digest}` });
  if (patchDigest(fs.readFileSync(record.path)) !== digest) throw new Error("Implementation export did not verify");
  return record;
}

function writeArtifact(opts: {
  taskId: string;
  coordinatorId: string;
  kind: ArtifactKind;
  lane: string | null;
  contractId?: string;
  content: string | Buffer;
  store?: OrchestrationStore;
  note?: string;
  now?: () => Date;
  runId?: string;
}): ArtifactRecord {
  const dir = path.join(dualLaneTaskDir(opts.taskId, opts.coordinatorId), "artifacts");
  fs.mkdirSync(dir, { recursive: true });
  const key = opts.contractId ? `${opts.contractId}-${opts.lane}` : opts.lane;
  const filename = `${opts.kind}${key ? `-${safePathSegment(key, "artifact lane path segment")}` : ""}.txt`;
  const file = path.join(dir, filename);
  safeWriteFile(file, opts.content);
  const stat = fs.statSync(file);
  const createdAt = (opts.now?.() ?? new Date()).toISOString();
  const record: ArtifactRecord = {
    artifactId: `${opts.taskId}:${opts.coordinatorId}:${opts.kind}:${key ?? "base"}`,
    taskId: opts.taskId,
    coordinatorId: opts.coordinatorId,
    kind: opts.kind,
    lane: opts.lane,
    path: file,
    bytes: stat.size,
    createdAt,
    note: opts.note ?? null,
  };
  opts.store?.addArtifactRecord(record);
  try {
    getArtifactLineage().registerArtifact({
      artifactId: record.artifactId,
      canonicalKind: `orchestration:${record.kind}`,
      locator: record.path,
      sizeBytes: record.bytes,
      createdAt: record.createdAt,
      // ARC-CF-102 / DAT-BUS-002: pass through the producing run so
      // artifact-lineage's own run_artifact_xref stays populated too, using
      // the already-existing `producingRunId` field rather than a new API.
      producingRunId: opts.runId ?? null,
    });
  } catch {
    // lineage recording is non-fatal
  }
  // ARC-CF-102 / DAT-BUS-002: link this artifact to its producing run in the
  // run-ledger, so the run-ledger (not just artifact-lineage) can answer
  // "what artifacts did this run touch". No-op when runId is unset;
  // non-throwing, mirroring the lineage recording above.
  recordOrchestrationArtifact(opts.runId, record.artifactId, "produced", record.path, record.createdAt);
  appendOrchestrationAudit("orchestration.artifact.record", record, file);
  return record;
}

function discoverDualLaneArtifacts(taskId: string, kind: ArtifactKind, coordinatorId: string): ArtifactRecord[] {
  // Reading the manifest also rejects a mismatched run and quarantines a corrupt file.
  const manifest = readDualLaneManifest(taskId, coordinatorId);
  const dir = path.join(dualLaneTaskDir(taskId, manifest?.coordinatorId ?? coordinatorId), "artifacts");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .filter((entry) => entry.name === `${kind}.txt` || entry.name.startsWith(`${kind}-`))
    .map((entry) => {
      const file = path.join(dir, entry.name);
      const stat = fs.statSync(file);
      const laneMatch = entry.name.match(new RegExp(`^${kind}-(.+)\\.txt$`));
      return {
        artifactId: `${taskId}:${coordinatorId}:${kind}:${laneMatch?.[1] ?? "base"}`,
        taskId,
        coordinatorId,
        kind,
        lane: kind === "patch_apply" ? laneMatch?.[1].split("-").at(-1) ?? null : laneMatch?.[1] ?? null,
        path: file,
        bytes: stat.size,
        createdAt: new Date(stat.mtimeMs).toISOString(),
        note: null,
      };
    });
}

function readArtifactFile(file: string): string {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`artifact is not a file: ${file}`);
  if (stat.size > MAX_ARTIFACT_BYTES) throw new Error(`artifact exceeds ${MAX_ARTIFACT_BYTES} bytes: ${file}`);
  return fs.readFileSync(file, "utf-8");
}

function recordPatchAttempt(
  store: OrchestrationStore | undefined,
  taskId: string,
  winnerLane: string,
  state: "applied" | "failed",
  baseCwd: string,
  patchPath: string | null,
  error: string | null,
  attemptId: string = `apply_${randomUUID()}`,
): string {
  store?.addPatchApplyAttempt({
    attemptId,
    taskId,
    winnerLane,
    state,
    baseCwd,
    patchPath,
    error,
    createdAt: new Date().toISOString(),
  });
  appendOrchestrationAudit("orchestration.dual_lane.apply_attempt", {
    attemptId,
    taskId,
    winnerLane,
    state,
    baseCwd,
    patchPath,
    error,
  }, patchPath ?? baseCwd);
  return attemptId;
}

function parseLane(value: string): "openai" | "anthropic" | null {
  return value === "openai" || value === "anthropic" ? value : null;
}
