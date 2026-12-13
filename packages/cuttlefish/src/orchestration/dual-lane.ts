import { laneBinding } from "./contracts/lanes.js";
import { createHash } from "node:crypto";
import { archiveLosingLane, commitSelection, finishArchivedCleanup, patchDigest, verifiedPatch } from "./lane-selection.js";
import type { ApiContext } from "../gateway/api/context.js";
import { logger } from "../shared/logger.js";
import type { LiveRunTaskPayload } from "./live-run.js";
import {
  type OrchestrationRunSession,
  type OrchestrationLeaseWorkspace,
  orchestrationSessionFailed,
  releaseLeaseSafely,
  runOrchestrationLeaseTurn,
} from "./run-mode.js";
import {
  readDualLaneManifest,
  updateDualLaneManifest,
  writeDualLaneManifest,
  type DualLaneArchiveRecord,
  type DualLaneComparisonReport,
  type DualLaneManifestLane,
} from "./dual-lane-state.js";
import type { Allocation, AllocationRequest, QueueItem, ReviewPolicySummary, Worker } from "./types.js";
import {
  appendOrchestrationTelemetry,
  telemetryCountsFromDiff,
  type OrchestrationRunTelemetryRecord,
  type TelemetryDiffCounts,
} from "./telemetry.js";
import {
  cleanupWorktree,
  retainWorktreeOutput,
  releaseWorktreeOutput,
  createImplementationWorktree,
  diffWorktree,
  patchWorktree,
  resolveTaskBaseCwd,
  type WorktreeHandle,
} from "./worktree.js";
import { persistDualLaneArtifacts, saveImplementationPatch } from "./artifacts.js";
import {
  beginOrchestrationRun,
  finalizeOrchestrationRunCompleted,
  finalizeOrchestrationRunFailed,
} from "./run-ledger-integration.js";

const LANE_DEFS = [
  { id: "openai", family: "openai" },
  { id: "anthropic", family: "anthropic" },
] as const;

export type DualLaneId = typeof LANE_DEFS[number]["id"];

export type DualLaneRunResult =
  | {
    ok: false;
    state: "blocked_resource";
    mode: "dual_lane";
    queueItem: QueueItem;
    reviewPolicy: ReviewPolicySummary;
    lanes: DualLaneRunLane[];
  }
  | {
    ok: false;
    state: "failed";
    mode: "dual_lane";
    sessions: OrchestrationRunSession[];
    reviewPolicy: ReviewPolicySummary;
    errorSummary: string;
    lanes: DualLaneRunLane[];
  }
  | {
    ok: true;
    state: "selection_required";
    mode: "dual_lane";
    taskId: string;
    coordinatorId: string;
    sessions: OrchestrationRunSession[];
    reviewPolicy: ReviewPolicySummary;
    lanes: DualLaneRunLane[];
    comparisonReport: DualLaneComparisonReport;
    selection: { required: true; default: "human"; options: DualLaneId[] };
  };

export interface DualLaneRunLane {
  id: DualLaneId;
  family: "openai" | "anthropic";
  role: string;
  allocationId?: string;
  leaseId?: string;
  workerId?: string;
  session?: OrchestrationRunSession;
  worktree?: WorktreeHandle;
  worktreePath?: string;
  state: "prepared" | "allocated" | "completed" | "blocked" | "failed";
  error?: string;
}

export type DualLaneSelectionResult =
  | { ok: false; reason: "not_found" | "invalid_state" | "invalid_lane"; message: string }
  | {
    ok: true;
    state: "selected";
    taskId: string;
    selectedLane: DualLaneId;
    archivedLane: DualLaneId;
    winnerWorktreePath: string;
    archive: DualLaneArchiveRecord;
  };

/**
 * Request both leases and run the two lanes, or return the queued request when
 * capacity is unavailable.
 */
export async function runDualLaneTask(opts: {
  context: ApiContext;
  task: LiveRunTaskPayload;
  admission?: import("./contracts/admission.js").Admission;
}): Promise<DualLaneRunResult> {
  const runtime = opts.context.orchestration?.runtime;
  if (!runtime) throw new Error("orchestration runtime is not enabled");
  const allocationResult = await runtime.requestAllocationWithLiveHeadroom(buildDualLaneAllocationRequest(opts.task), { mode: "dual_lane", task: opts.task, admission: opts.admission });
  if (!allocationResult.ok) {
    return {
      ok: false,
      state: "blocked_resource",
      mode: "dual_lane",
      queueItem: allocationResult.queueItem,
      reviewPolicy: allocationResult.reviewPolicy,
      lanes: initialLanes(opts.task).map((lane) => ({ ...lane, state: "blocked" })),
    };
  }

  const allocationId = allocationResult.allocation.allocationId;
  try {
    const result = await runAllocatedDualLaneTask({
      context: opts.context,
      task: opts.task,
      allocation: allocationResult.allocation,
      reviewPolicy: allocationResult.reviewPolicy,
    });
    if (result.ok) {
      runtime.markLiveContinuationCompleted(opts.task.taskId, opts.task.coordinatorId, allocationId);
    } else if (result.state === "failed") {
      runtime.markLiveContinuationFailed(opts.task.taskId, opts.task.coordinatorId, result.errorSummary, allocationId);
    }
    return result;
  } catch (err) {
    runtime.markLiveContinuationFailed(
      opts.task.taskId,
      opts.task.coordinatorId,
      err instanceof Error ? err.message : String(err),
      allocationId,
    );
    throw err;
  }
}

/**
 * Run both lanes one after the other on an existing allocation.
 *
 * Both lanes always get a turn. If either fails, both patches are exported before
 * cleanup and no winner can be selected. If a worker or export throws, started
 * worktrees are kept for inspection.
 */
export async function runAllocatedDualLaneTask(opts: {
  context: ApiContext;
  task: LiveRunTaskPayload;
  allocation: Allocation;
  reviewPolicy: ReviewPolicySummary;
}): Promise<DualLaneRunResult> {
  const runtime = opts.context.orchestration?.runtime;
  if (!runtime) throw new Error("orchestration runtime is not enabled");

  const lanes = initialLanes(opts.task);
  const sessions: OrchestrationRunSession[] = [];
  let runId: string | undefined;
  let attempt: import("./contracts/attempt.js").ContractAttempt | undefined;
  try {
    const previous = readDualLaneManifest(opts.task.taskId, opts.task.coordinatorId);
    if (previous?.pendingApply || previous?.cleanupPending) throw new Error("Reconcile the previous lane operation before replacing this task");
    const baseCwd = resolveTaskBaseCwd(opts.task.cwd, opts.context.getConfig());
    const providerEngine = resolveDualLaneProviderEngine(runtime, opts.allocation, lanes);
    const owner = runtime.getLiveContinuation(opts.task.taskId, opts.task.coordinatorId);
    if (owner && (owner.state !== "dispatching" || owner.allocationId !== opts.allocation.allocationId)) {
      throw new Error("Stale orchestration allocation");
    }
    runId = beginOrchestrationRun(opts.allocation, "dual_lane", opts.task.title, undefined, providerEngine, owner?.runId);
    if (owner?.allocationId === opts.allocation.allocationId) runtime.getStore().stampContinuationRunId(opts.task.taskId, opts.task.coordinatorId, runId, opts.allocation.allocationId);
    opts.allocation.runId = runId;
    attempt = runtime.getStore().contracts.start(opts.task, "dual_lane", opts.allocation.allocationId, runId);
    const patches = new Map<DualLaneId, Buffer>();
    const prepareLane = (lane: DualLaneRunLane) => {
      const prepared = createImplementationWorktree({
        taskId: opts.task.taskId,
        lane: lane.id,
        baseCwd,
        worktrees: runtime.getWorktreeOptions(),
      });
      if (prepared.mode !== "implementation_worktree") {
        throw new Error(`dual_lane requires git worktrees; ${lane.id} lane downgraded: ${prepared.downgradeReason}`);
      }
      lane.state = "prepared";
      lane.worktree = prepared.handle;
      lane.worktreePath = prepared.handle.path;
    };
    if (!attempt) lanes.forEach(prepareLane);

    // CAS-CF-002: lanes are attempted independently — a session-level failure
    // in one lane must not deny the other lane its own attempt. Continue past
    // a failed lane so a partial result is still produced for both, and only
    // fail the overall run once every lane has had its turn.
    let firstFailure: { lane: DualLaneRunLane; errorSummary: string } | undefined;
    for (const lane of lanes) {
      if (attempt) {
        if (lane.id === "anthropic") attempt.beginSecondLane();
        prepareLane(lane);
      }
      const lease = opts.allocation.leases.find((candidate) => candidate.role === lane.role);
      if (!lease) throw new Error(`dual_lane allocation ${opts.allocation.allocationId} did not produce a lease for role ${lane.role}`);
      lane.allocationId = opts.allocation.allocationId;
      lane.leaseId = lease.leaseId;
      lane.workerId = lease.workerId;
      lane.state = "allocated";

      const worker = requireWorker(runtime.listWorkers(), lease.workerId);
      const workspace: OrchestrationLeaseWorkspace = {
        mode: "implementation_worktree",
        cwd: lane.worktreePath ?? lane.worktree?.path ?? baseCwd,
        handle: requireLaneWorktree(lane),
      };
      if (attempt) {
        if (worker.family !== lane.family || !opts.task.allowedWorkerIds?.includes(worker.id)) throw Error("Invalid lane worker");
        attempt.prepare(workspace.handle, runtime.config);
      }
      retainWorktreeOutput(workspace.handle, runId);
      const session = await runOrchestrationLeaseTurn({
        contract: attempt?.bound,
        attempt,
        context: opts.context,
        mode: "dual_lane",
        lease,
        worker,
        workspace,
        prompt: opts.task.prompt,
        title: opts.task.title ?? `${opts.task.taskId} ${lane.id} lane`,
        model: opts.task.model,
        effortLevel: opts.task.effortLevel,
      });
      lane.session = session;
      lane.state = orchestrationSessionFailed(session) ? "failed" : "completed";
      sessions.push(session);
      if (attempt) {
        const patch = patchWorktree(workspace.handle);
        session.patchPath = saveImplementationPatch(opts.task.taskId, opts.task.coordinatorId,
          runId, lane.role, workspace.handle.baseRevision, patch, runtime.getStore()).path;
        attempt.finishImplementation(lane.id, patch, session.patchPath, session, orchestrationSessionFailed(session));
        patches.set(lane.id, patch);
        releaseLeaseSafely(runtime, lease);
      }
      if (orchestrationSessionFailed(session)) {
        lane.error = session.error ?? session.status;
        if (!firstFailure) {
          firstFailure = { lane, errorSummary: `${lane.id} lane failed: ${lane.error}` };
        }
      }
    }

    if (firstFailure) {
      // A sibling failure precludes selection, but cannot discard the only
      // copy of an implementation. Export both results before cleanup.
      for (const lane of lanes) {
        const handle = requireLaneWorktree(lane);
        if (lane.session && !patches.has(lane.id)) lane.session.patchPath = saveImplementationPatch(opts.task.taskId, opts.task.coordinatorId,
          runId, lane.role, handle.baseRevision, patchWorktree(handle), runtime.getStore()).path;
      }
      attempt?.interrupt();
      finalizeOrchestrationRunFailed(runId, firstFailure.errorSummary);
      const failed: DualLaneRunResult = {
        ok: false,
        state: "failed",
        mode: "dual_lane",
        sessions,
        reviewPolicy: opts.reviewPolicy,
        errorSummary: firstFailure.errorSummary,
        lanes: lanes.map(stripLaneWorktreeHandle),
      };
      releaseRunningAllocationLeases(runtime, opts.allocation);
      cleanupPreparedLanes(lanes);
      return failed;
    }

    if (attempt) attempt.beginComparison();
    else for (const lane of lanes) patches.set(lane.id, patchWorktree(requireLaneWorktree(lane)));
    const report = buildComparisonReport(opts.task.taskId, lanes, patches);
    const manifestLanes = lanes.map(lane => ({ ...toManifestLane(lane), patchDigest: patchDigest(patches.get(lane.id)!) }));
    if (attempt) {
      const inputs = lanes.map(lane => ({ id: lane.id, handle: requireLaneWorktree(lane), patch: patches.get(lane.id)! }));
      const results = await attempt.compare(inputs);
      for (const summary of report.laneSummaries) summary.checks = results.find(r => r.lane === summary.laneId)?.checks;
    }
    writeDualLaneManifest({
      contractId: attempt?.bound.id,
      taskId: opts.task.taskId,
      coordinatorId: opts.task.coordinatorId,
      state: "selection_required",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      baseCwd,
      promptHash: hashPrompt(opts.task.prompt),
      lanes: manifestLanes,
      comparisonReport: report,
    });
    persistDualLaneArtifacts({
      taskId: opts.task.taskId,
      coordinatorId: opts.task.coordinatorId,
      prompt: opts.task.prompt,
      patches,
      lanes: manifestLanes,
      store: runtime.getStore(),
      runId,
    });

    finalizeOrchestrationRunCompleted(runId);
    return {
      ok: true,
      state: "selection_required",
      mode: "dual_lane",
      taskId: opts.task.taskId,
      coordinatorId: opts.task.coordinatorId,
      sessions,
      reviewPolicy: opts.reviewPolicy,
      lanes: lanes.map(stripLaneWorktreeHandle),
      comparisonReport: report,
      selection: { required: true, default: "human", options: ["openai", "anthropic"] },
    };
  } catch (err) {
    try { attempt?.interrupt(); } catch (lost) { logger.warn("Lane claim lost: " + String(lost)); }
    if (runId) finalizeOrchestrationRunFailed(runId, err instanceof Error ? err.message : String(err));
    releaseRunningAllocationLeases(runtime, opts.allocation);
    // A worker may have written useful output even when dispatch or export threw.
    cleanupPreparedLanes(lanes, { unstartedOnly: true });
    throw err;
  }
}

/**
 * Record a winner, archive the other lane and remove its worktree. This does not
 * apply the patch. Repeating the same selection finishes an interrupted cleanup.
 */
export function selectDualLaneWinner(opts: {
  taskId: string;
  coordinatorId: string;
  winnerLane: string;
  store?: import("./store.js").OrchestrationStore;
}): DualLaneSelectionResult {
  const winnerLane = parseLane(opts.winnerLane);
  if (!winnerLane) {
    return { ok: false, reason: "invalid_lane", message: `invalid dual-lane winner: ${opts.winnerLane}` };
  }
  const manifest = readDualLaneManifest(opts.taskId, opts.coordinatorId);
  if (!manifest) {
    return { ok: false, reason: "not_found", message: `no dual-lane run found for task ${opts.taskId}` };
  }
  const resumingCleanup = manifest.state === "selected" && manifest.selectedLane === winnerLane && manifest.cleanupPending;
  if (manifest.pendingApply || (manifest.state !== "selection_required" && !resumingCleanup)) {
    return {
      ok: false,
      reason: "invalid_state",
      message: `dual-lane run ${opts.taskId} is ${manifest.state}; selection requires selection_required`,
    };
  }
  const winner = manifest.lanes.find((lane) => lane.id === winnerLane);
  const loser = manifest.lanes.find((lane) => lane.id !== winnerLane);
  if (!winner || !loser) {
    return { ok: false, reason: "invalid_lane", message: `dual-lane run ${opts.taskId} does not contain winner ${winnerLane}` };
  }

  if (resumingCleanup && loser.archive) {
    try {
      const bound = laneBinding(manifest, opts.store);
      if (bound) {
        verifiedPatch(winner);
        opts.store!.contracts.lanes(bound).ensureSelection(manifest);
      }
      finishArchivedCleanup(manifest, loser, loser.archive);
      return { ok: true, state: "selected", taskId: manifest.taskId, selectedLane: winner.id, archivedLane: loser.id,
        winnerWorktreePath: winner.worktree.path, archive: loser.archive };
    } catch (error) {
      return { ok: false, reason: "invalid_state", message: String(error) };
    }
  }
  const winnerCounts = laneTelemetryCounts(winner);
  const loserCounts = laneTelemetryCounts(loser);
  let archive: DualLaneArchiveRecord;
  try {
    const bound = laneBinding(manifest, opts.store);
    if (bound) opts.store!.contracts.lanes(bound).verify(manifest, "selection");
    verifiedPatch(winner);
    archive = archiveLosingLane(manifest, loser);
  } catch (error) {
    return { ok: false, reason: "invalid_state", message: String(error) };
  }
  const updated = commitSelection(manifest, winner, loser, archive, selected => {
    if (selected.contractId) opts.store!.contracts.lanes(laneBinding(selected, opts.store)!).record(selected, "selection");
  });
  appendDualLaneSelectionTelemetrySafely(updated, winner, loser, winnerCounts, loserCounts);

  return {
    ok: true,
    state: "selected",
    taskId: updated.taskId,
    selectedLane: winner.id,
    archivedLane: loser.id,
    winnerWorktreePath: winner.worktree.path,
    archive,
  };
}

function laneTelemetryCounts(lane: DualLaneManifestLane): TelemetryDiffCounts | null {
  try {
    return telemetryCountsFromDiff(diffWorktree(lane.worktree));
  } catch (err) {
    logger.warn(`Dual-lane telemetry diff failed for ${lane.id} lane ${lane.workerId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function appendDualLaneSelectionTelemetrySafely(
  manifest: ReturnType<typeof updateDualLaneManifest>,
  winner: DualLaneManifestLane,
  loser: DualLaneManifestLane,
  winnerCounts: TelemetryDiffCounts | null,
  loserCounts: TelemetryDiffCounts | null,
): void {
  const timestamp = manifest.updatedAt;
  const records: OrchestrationRunTelemetryRecord[] = [
    selectionTelemetryRecord(manifest, winner, "selected", winnerCounts, timestamp),
    selectionTelemetryRecord(manifest, loser, "discarded", loserCounts, timestamp),
  ];
  for (const record of records) {
    try {
      appendOrchestrationTelemetry(record, { fsync: false });
    } catch (err) {
      logger.warn(`Dual-lane telemetry append failed for ${record.task_id}/${record.worker_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function selectionTelemetryRecord(
  manifest: ReturnType<typeof updateDualLaneManifest>,
  lane: DualLaneManifestLane,
  disposition: "selected" | "discarded",
  counts: TelemetryDiffCounts | null,
  timestamp: string,
): OrchestrationRunTelemetryRecord {
  return {
    task_id: manifest.taskId,
    coordinator_id: manifest.coordinatorId,
    session_id: lane.session.sessionId,
    lease_id: lane.leaseId,
    worker_id: lane.workerId,
    provider: lane.session.provider,
    family: lane.family,
    model: lane.session.model,
    role: lane.role,
    mode: "dual_lane",
    source: "orchestration",
    cost: null,
    latency_ms: null,
    tokens: null,
    files_changed: counts?.filesChanged ?? null,
    tests_added: counts?.testsAdded ?? null,
    tests_passed: null,
    review_blockers: null,
    human_edits: null,
    regressions: null,
    disposition,
    timestamp,
  };
}

function buildComparisonReport(taskId: string, lanes: DualLaneRunLane[], patches: ReadonlyMap<string, Buffer>): DualLaneComparisonReport {
  const generatedAt = new Date().toISOString();
  const summaries = lanes.map((lane) => {
    const diff = patches.get(lane.id)!.toString("utf8");
    const changedFiles = changedFilesFromDiff(diff);
    return {
      laneId: lane.id,
      changedFiles,
      addedLines: countLines(diff, "+"),
      removedLines: countLines(diff, "-"),
      status: lane.session?.status ?? lane.state,
      error: lane.session?.error ?? lane.error ?? null,
    };
  });
  const openaiFiles = new Set(summaries.find((lane) => lane.laneId === "openai")?.changedFiles ?? []);
  const anthropicFiles = new Set(summaries.find((lane) => lane.laneId === "anthropic")?.changedFiles ?? []);
  const commonFiles = [...openaiFiles].filter((file) => anthropicFiles.has(file)).sort();
  const uniqueFiles = {
    openai: [...openaiFiles].filter((file) => !anthropicFiles.has(file)).sort(),
    anthropic: [...anthropicFiles].filter((file) => !openaiFiles.has(file)).sort(),
  };
  const majorDifferences = [
    uniqueFiles.openai.length > 0 ? `OpenAI-only files: ${uniqueFiles.openai.join(", ")}` : "",
    uniqueFiles.anthropic.length > 0 ? `Anthropic-only files: ${uniqueFiles.anthropic.join(", ")}` : "",
    commonFiles.length > 0 ? `Common files changed: ${commonFiles.join(", ")}` : "",
  ].filter(Boolean);
  if (majorDifferences.length === 0) {
    majorDifferences.push("Both lanes changed the same file set.");
  }
  return {
    taskId,
    generatedAt,
    laneSummaries: summaries,
    commonFiles,
    uniqueFiles,
    majorDifferences,
  };
}

function changedFilesFromDiff(diff: string): string[] {
  const files = new Set<string>();
  let inUntracked = false;
  for (const line of diff.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match?.[2]) files.add(match[2]);
    if (line === "Untracked files:") {
      inUntracked = true;
      continue;
    }
    if (inUntracked && line.startsWith("  ") && line.trim()) files.add(line.trim());
  }
  return [...files].sort();
}

function countLines(diff: string, prefix: "+" | "-"): number {
  return diff.split(/\r?\n/)
    .filter((line) => line.startsWith(prefix) && !line.startsWith(`${prefix}${prefix}${prefix}`))
    .length;
}

function toManifestLane(lane: DualLaneRunLane): DualLaneManifestLane {
  const worktree = requireLaneWorktree(lane);
  if (!lane.workerId || !lane.leaseId || !lane.session) throw new Error(`dual-lane ${lane.id} did not complete`);
  return {
    id: lane.id,
    family: lane.family,
    role: lane.role,
    workerId: lane.workerId,
    leaseId: lane.leaseId,
    session: lane.session,
    worktree,
  };
}

function requireLaneWorktree(lane: Pick<DualLaneRunLane, "id" | "worktree">): WorktreeHandle {
  if (!lane.worktree) throw new Error(`dual-lane ${lane.id} worktree is missing`);
  return lane.worktree;
}

function stripLaneWorktreeHandle(lane: DualLaneRunLane): DualLaneRunLane {
  return {
    ...lane,
    worktreePath: lane.worktreePath ?? lane.worktree?.path,
    worktree: undefined,
  };
}

function cleanupPreparedLanes(lanes: DualLaneRunLane[], opts: { unstartedOnly?: boolean } = {}): void {
  for (const lane of lanes) {
    if (!lane.worktree) continue;
    if (opts.unstartedOnly && lane.state !== "prepared") continue;
    try {
      cleanupWorktree(lane.worktree);
      releaseWorktreeOutput(lane.worktree);
    } catch (err) {
      logger.warn(`Dual-lane cleanup failed for ${lane.id} worktree ${lane.worktree.path}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

function resolveDualLaneProviderEngine(
  runtime: { listWorkers(): Worker[] },
  allocation: Allocation,
  lanes: DualLaneRunLane[],
): string | undefined {
  const workers = runtime.listWorkers();
  const parts: string[] = [];
  for (const lane of lanes) {
    const lease = allocation.leases.find((candidate) => candidate.role === lane.role);
    const worker = lease ? workers.find((candidate) => candidate.id === lease.workerId) : undefined;
    if (worker) parts.push(`${lane.id}:${worker.provider}`);
  }
  return parts.length > 0 ? parts.join(",") : undefined;
}

function releaseRunningAllocationLeases(
  runtime: { listLeases(): Array<{ leaseId: string; state: string }>; releaseLease(leaseId: string, coordinatorId?: string): unknown },
  allocation: Allocation,
): void {
  const runningLeaseIds = new Set(runtime.listLeases()
    .filter((lease) => lease.state === "running")
    .map((lease) => lease.leaseId));
  for (const lease of allocation.leases) {
    if (!runningLeaseIds.has(lease.leaseId)) continue;
    try {
      runtime.releaseLease(lease.leaseId, lease.coordinatorId);
    } catch (err) {
      logger.warn(`Dual-lane lease cleanup failed for ${lease.leaseId}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

function parseLane(value: string): DualLaneId | null {
  return value === "openai" || value === "anthropic" ? value : null;
}

function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

function requireWorker(workers: Worker[], workerId: string): Worker {
  const worker = workers.find((candidate) => candidate.id === workerId);
  if (!worker) throw new Error(`allocated worker not found in runtime config: ${workerId}`);
  return worker;
}

export function buildDualLaneAllocationRequest(task: LiveRunTaskPayload): AllocationRequest {
  return {
    taskId: task.taskId,
    coordinatorId: task.coordinatorId,
    requiredRoles: [task.openaiRole ?? "openaiImplementer", task.anthropicRole ?? "anthropicImplementer"],
    optionalRoles: [],
    allowedWorkerIds: task.allowedWorkerIds,
    priority: task.priority,
    leaseDurationMs: task.leaseDurationMs,
  };
}

function initialLanes(task: LiveRunTaskPayload): DualLaneRunLane[] {
  const laneRoles = {
    openai: task.openaiRole ?? "openaiImplementer",
    anthropic: task.anthropicRole ?? "anthropicImplementer",
  };
  return LANE_DEFS.map((lane) => ({
    id: lane.id,
    family: lane.family,
    role: laneRoles[lane.id],
    state: "prepared",
  }));
}
