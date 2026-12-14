import { allocatedProvider, traceRole, turnUsage, type RoleProvenance } from "./provenance.js";
import { observeShadowRoute } from "./shadow-observation.js";
import { registerHandoff, renderHandoff } from "../sessions/handoff.js";
import { explore, explorationHint, roleRequirement } from "./exploration.js";
import { reviewInstructions, revisionFeedback } from "./contracts/review-findings.js";
import { patchDigest } from "./lane-selection.js";
import { parseAdmission } from "./contracts/admission.js";
import type { ContractAttempt } from "./contracts/attempt.js";
import type { Verification } from "./contracts/verification.js";
import { saveImplementationPatch } from "./artifacts.js";
import { z } from "zod";
import { createSession, getSession, insertMessage, updateSession } from "../sessions/registry.js";
import { logger } from "../shared/logger.js";
import type { Engine, JsonObject } from "../shared/types.js";
import type { ApiContext } from "../gateway/api/context.js";
import { type WebSessionDispatcher, resolveDefaultWebSessionDispatcher } from "./execution-port.js";
import { buildCoordinatorTaskBrief, type CoordinatorMode } from "./coordinator.js";
import { isReviewerRole } from "./cross-family.js";
import { toLeaseTransportMeta } from "./lease-meta.js";
import { LIVE_RUN_MODES, type LiveRunMode, type LiveRunTaskPayload } from "./live-run.js";
import { resolveLiveLeaseDurationMs } from "./runtime.js";
import type { Allocation, Lease, QueueItem, ReviewPolicyExplanation, ReviewPolicySummary, RoleDefinition, Worker } from "./types.js";
import {
  beginWorkspaceReview,
  retainWorktreeOutput,
  releaseWorktreeOutput,
  patchGitWorkspace,
  cleanupReviewBundle,
  type ReviewBase,
  cleanupWorktree,
  createImplementationWorktree,
  createReviewBundle,
  diffWorktree,
  patchWorktree,
  resolveTaskBaseCwd,
  type ReviewBundleHandle,
  type WorktreeHandle,
  type WorktreeOptions,
} from "./worktree.js";
import {
  appendOrchestrationTelemetry,
  telemetryCountsFromDiff,
  type OrchestrationRunTelemetryRecord,
} from "./telemetry.js";
import {
  beginOrchestrationRun,
  finalizeOrchestrationRunCompleted,
  finalizeOrchestrationRunFailed,
} from "./run-ledger-integration.js";

export const liveRunModeSchema = z.enum(LIVE_RUN_MODES);

const liveRunTaskSchema = z.object({
  taskId: z.string().min(1),
  coordinatorId: z.string().min(1),
  coordinatorTemplate: z.string().min(1).optional(),
  template: z.string().min(1).optional(),
  requiredRoles: z.array(z.string().min(1)).optional(),
  optionalRoles: z.array(z.string().min(1)).optional(),
  allowedWorkerIds: z.array(z.string().min(1)).optional(),
  priority: z.enum(["low", "normal", "high"]).default("normal"),
  leaseDurationMs: z.number().int().positive().optional(),
  mode: liveRunModeSchema.default("single_worker"),
  prompt: z.string().min(1),
  cwd: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effortLevel: z.string().min(1).optional(),
  openaiRole: z.string().min(1).optional(),
  anthropicRole: z.string().min(1).optional(),
}).strict();

export interface RunOrchestrationTaskOptions {
  context: ApiContext;
  task: unknown;
  mode?: LiveRunMode;
}

export interface RunAllocatedOrchestrationTaskOptions {
  context: ApiContext;
  mode: LiveRunMode;
  task: LiveRunTaskPayload;
  allocation: Allocation;
  reviewPolicy: ReviewPolicySummary;
}

export type OrchestrationRunTaskResult = { verification?: Verification; execution?: string; human?: string } & (
  | { ok: false; state: "blocked_resource"; mode: LiveRunMode; queueItem: QueueItem; reviewPolicy: ReviewPolicySummary }
  | { ok: false; state: "failed"; mode: LiveRunMode; allocation: Allocation; sessions: OrchestrationRunSession[]; reviewPolicy: ReviewPolicySummary; errorSummary: string }
  | { ok: true; state: "completed"; mode: LiveRunMode; allocation: Allocation; sessions: OrchestrationRunSession[]; reviewPolicy: ReviewPolicySummary }
  | import("./dual-lane.js").DualLaneRunResult);

export interface OrchestrationRunSession {
  provenance?: RoleProvenance;
  evaluationEligible?: boolean;
  shadowRoute?: import("./shadow-routing.js").ShadowRecommendation;
  sessionId: string;
  leaseId: string;
  workerId: string;
  provider: string;
  family: string;
  model: string | null;
  role: string;
  status: string;
  error: string | null;
  cwd: string;
  workspaceMode: OrchestrationLeaseWorkspace["mode"];
  worktreePath?: string;
  reviewBundlePath?: string;
  patchPath?: string;
  reviewPolicy?: ReviewPolicyExplanation;
}

export type ImplementationWorkspace =
  | { mode: "shared"; cwd: string; downgradeReason?: string; base?: ReviewBase; frozenPatch?: Buffer }
  | { mode: "implementation_worktree"; cwd: string; handle: WorktreeHandle; frozenPatch?: Buffer };

export type OrchestrationLeaseWorkspace =
  | ImplementationWorkspace
  | { mode: "review_bundle"; cwd: string; bundle: ReviewBundleHandle; worktreePath?: string };

interface CapturedCompletion {
  preempted: boolean;
  error?: unknown;
}

/**
 * Validate a live task, request its leases and run it. Returns `blocked_resource`
 * when the request was queued. Throws if orchestration is disabled.
 */
export async function runOrchestrationTask(opts: RunOrchestrationTaskOptions): Promise<OrchestrationRunTaskResult> {
  if (opts.context.getConfig().orchestration?.enabled !== true) {
    throw new Error("orchestration runtime is disabled in config");
  }
  const runtime = opts.context.orchestration?.runtime;
  if (!runtime) throw new Error("orchestration runtime is not enabled");

  const admission = parseAdmission(opts.task, opts.mode, runtime.config);
  const parsed = liveRunTaskSchema.parse(admission?.payload ?? opts.task);
  const mode = opts.mode ?? liveRunModeSchema.parse(parsed.mode);
  const task = normalizeTaskPayload(parsed, opts.context);
  if (mode === "dual_lane") {
    const { runDualLaneTask } = await import("./dual-lane.js");
    const result = await runDualLaneTask({ context: opts.context, task, admission });
    return { verification: { status: admission ? "incomplete" : "unverified" },
      human: result.ok ? "pending" : "unknown", execution: result.ok ? "completed" : result.state, ...result };
  }
  const brief = buildCoordinatorTaskBrief({
    taskId: task.taskId,
    coordinatorId: task.coordinatorId,
    coordinatorTemplate: task.coordinatorTemplate ?? task.template,
    requiredRoles: task.requiredRoles,
    optionalRoles: task.optionalRoles,
    allowedWorkerIds: task.allowedWorkerIds,
    priority: task.priority,
    leaseDurationMs: task.leaseDurationMs,
    mode: mode as CoordinatorMode,
  }, runtime.config);
  const allocationResult = await runtime.requestAllocationWithLiveHeadroom(brief.request, { mode, task, admission });
  if (!allocationResult.ok) {
    return { ok: false, state: "blocked_resource", execution: "queued", human: "unknown", verification: { status: admission ? "incomplete" : "unverified" }, mode, queueItem: allocationResult.queueItem, reviewPolicy: allocationResult.reviewPolicy };
  }

  const allocationId = allocationResult.allocation.allocationId;
  try {
    const result = await runAllocatedOrchestrationTask({
      context: opts.context,
      mode,
      task,
      allocation: allocationResult.allocation,
      reviewPolicy: allocationResult.reviewPolicy,
    });
    if (result.ok) {
      runtime.markLiveContinuationCompleted(task.taskId, task.coordinatorId, allocationId);
    } else if (result.state === "failed") {
      runtime.markLiveContinuationFailed(task.taskId, task.coordinatorId, result.errorSummary, allocationId);
    }
    return result;
  } catch (err) {
    runtime.markLiveContinuationFailed(
      task.taskId,
      task.coordinatorId,
      err instanceof Error ? err.message : String(err),
      allocationId,
    );
    throw err;
  }
}

/**
 * Run each leased role in order on an existing allocation and stop at the first failure.
 *
 * An isolated worktree is removed only after its patch is stored. If export fails or
 * the worker throws, the worktree is kept and its path is reported.
 */
export async function runAllocatedOrchestrationTask(opts: RunAllocatedOrchestrationTaskOptions): Promise<OrchestrationRunTaskResult> {
  const runtime = opts.context.orchestration?.runtime;
  if (!runtime) throw new Error("orchestration runtime is not enabled");

  let attempt: ContractAttempt | undefined;
  let verification: Verification = { status: "unverified" };
  let runId: string;
  try {
    const owner = runtime.getLiveContinuation(opts.task.taskId, opts.task.coordinatorId);
    if (owner && (owner.state !== "dispatching" || owner.allocationId !== opts.allocation.allocationId)) {
      throw new Error("Stale orchestration allocation");
    }
    runId = beginOrchestrationRun(opts.allocation, opts.mode, opts.task.title, undefined, undefined, owner?.runId);
    if (owner?.allocationId === opts.allocation.allocationId) runtime.getStore().stampContinuationRunId(opts.task.taskId, opts.task.coordinatorId, runId, opts.allocation.allocationId);
  } catch (err) {
    // Ledger write failed before any lease turn started: release the leases
    // this allocation already holds instead of leaving them dangling until
    // the boot-time orphan sweep reclaims them.
    for (const lease of opts.allocation.leases) {
      releaseLeaseSafely(runtime, lease);
    }
    throw err;
  }
  opts.allocation.runId = runId;

  const sessions: OrchestrationRunSession[] = [];
  const laneWorktrees = new Map<string, WorktreeHandle>();
  const reviewBundles: ReviewBundleHandle[] = [];

  try {
    attempt = runtime.getStore().contracts.start(opts.task, opts.mode, opts.allocation.allocationId, runId);
    if (attempt && opts.allocation.leases.length !== (attempt.bound.contract.review ? 2 : 1)) throw Error("Invalid contract allocation");
    const baseCwd = resolveTaskBaseCwd(opts.task.cwd, opts.context.getConfig());
    const roleDefinitions = new Map(runtime.config.roles.map((role) => [role.id, role]));
    const reviewPolicyByRole = new Map(opts.reviewPolicy.explanations.map((explanation) => [explanation.role, explanation]));
    let implementationWorkspace: ImplementationWorkspace | undefined;
    for (const lease of opts.allocation.leases) {
      const worker = requireWorker(runtime.listWorkers(), lease.workerId);
      const role = roleDefinitions.get(lease.role);
      let implementation: ImplementationWorkspace | undefined;
      let started = false;
      try {
        if (attempt && sessions.length) attempt.beginReview();
        const workspace = prepareLeaseWorkspace({
          baseCwd,
          lease,
          role,
          worker,
          worktrees: laneWorktrees,
          reviewBundles,
          runtime: { getWorktreeOptions: () => runtime.getWorktreeOptions() },
          implementationWorkspace,
        });
        if (!isReviewerRole(lease.role, role) && (workspace.mode === "shared" || workspace.mode === "implementation_worktree")) {
          implementation = implementationWorkspace = workspace;
          if (workspace.mode === "shared") workspace.base = beginWorkspaceReview(workspace.cwd, opts.context.getConfig());
        }
        if (attempt && (lease.role !== opts.task.requiredRoles?.[sessions.length]
          || !opts.task.allowedWorkerIds?.includes(worker.id)
          || (sessions.length && workspace.mode !== "review_bundle"))) throw Error("Unexpected contract allocation");
        if (attempt && sessions.length === 0) {
          if (workspace.mode !== "implementation_worktree" || !opts.task.allowedWorkerIds?.includes(worker.id)) {
            throw Error("Verification requires an authorized isolated workspace");
          }
          attempt.prepare(workspace.handle, runtime.config);
        }
        if (workspace.mode === "implementation_worktree") retainWorktreeOutput(workspace.handle, runId);
        started = true;
        const session = await runOrchestrationLeaseTurn({
          context: opts.context,
          mode: opts.mode,
          contract: attempt?.bound,
          attempt,
          lease,
          worker,
          workspace,
          reviewPolicy: reviewPolicyByRole.get(lease.role),
          prompt: promptForRole(opts.task.prompt, lease.role, role)
            + (attempt && workspace.mode === "review_bundle" && implementationWorkspace?.frozenPatch
              ? "\n" + reviewInstructions(patchDigest(implementationWorkspace.frozenPatch), attempt.priorFindings) : ""),
          title: opts.task.title,
          model: opts.task.model,
          effortLevel: opts.task.effortLevel,
        });
        const failed = orchestrationSessionFailed(session);
        let evaluate = false;
        if (workspace.mode === "shared" && workspace.base) {
          workspace.frozenPatch = workspace.base.reason ? Buffer.alloc(0) : patchGitWorkspace(workspace.cwd, [], 30_000, workspace.base.revision);
        }
        if (workspace.mode === "implementation_worktree") {
          const handle = workspace.handle;
          try {
            workspace.frozenPatch = patchWorktree(handle);
            session.patchPath = saveImplementationPatch(opts.task.taskId, opts.task.coordinatorId,
              runId, lease.role, handle.baseRevision, workspace.frozenPatch, runtime.getStore()).path;
            evaluate = attempt?.finishImplementation(handle.lane, workspace.frozenPatch, session.patchPath, session, failed) ?? false;
            releaseWorktreeOutput(handle);
          } catch (error) {
            laneWorktrees.delete(handle.lane);
            throw new Error(`Could not export changes. Retained ${handle.path}: ${String(error)}`);
          }
        }
        sessions.push(session);
        if (attempt && implementationWorkspace?.mode === "implementation_worktree") {
          const review = sessions.length === 2 ? attempt.finishReview(sessions[0], session, failed) : undefined;
          if (review) verification = review;
          releaseLeaseSafely(runtime, lease);
          if (sessions.length === opts.allocation.leases.length && (!failed || evaluate)) {
            verification = review ?? await attempt.validate(runtime.config, implementationWorkspace.handle, implementationWorkspace.frozenPatch!);
            if (!failed && verification.status !== "passed" && verification.status !== "unverified") {
              const check = verification.checks?.find(item => item.status !== "passed");
              const errorSummary = "Validation " + verification.status + " · Patch retained · "
                + (verification.reason ?? (check ? check.id + ": " + check.diagnostic : "Evidence incomplete"));
              finalizeOrchestrationRunFailed(runId, errorSummary);
              return { ok: false, state: "failed", mode: opts.mode, allocation: opts.allocation, sessions,
                reviewPolicy: opts.reviewPolicy, errorSummary, execution: "completed", verification, human: verification.human ?? "unknown" };
            }
          }
        }
        if (failed) {
          if (attempt && !evaluate && sessions.length === 1) {
            attempt.interrupt();
            verification = { status: "incomplete", execution: "failed" };
          }
          const errorSummary = `${lease.role} failed: ${session.error ?? session.status}`;
          finalizeOrchestrationRunFailed(runId, errorSummary);
          return {
            ok: false,
            state: "failed", execution: "failed", human: "unknown", verification,
            mode: opts.mode,
            allocation: opts.allocation,
            sessions,
            reviewPolicy: opts.reviewPolicy,
            errorSummary,
          };
        }
      } catch (err) {
        // A thrown adapter may already have produced work, even without a
        // completion receipt. Do not discard the only recoverable copy.
        if (started && implementation?.mode === "implementation_worktree" && implementation.frozenPatch === undefined) {
          const handle = implementation.handle;
          laneWorktrees.delete(handle.lane);
          logger.warn(`Retained interrupted implementation at ${handle.path}`);
        }
        releaseLeaseSafely(runtime, lease);
        throw err;
      } finally {
        if (implementation?.mode === "shared") implementation.base?.release();
      }
    }
  } catch (err) {
    try { attempt?.interrupt(); } catch (lost) { logger.warn("Contract claim lost: " + String(lost)); }
    // Setup and dispatch exceptions are terminal failures too, even when no
    // role session was created to report an error result.
    finalizeOrchestrationRunFailed(runId, err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    if (attempt) {
      try { runtime.getStore().contracts.projectPending(); }
      catch (error) { logger.warn("Contract projection deferred: " + String(error)); }
    }
    for (const bundle of reviewBundles) {
      try {
        cleanupReviewBundle(bundle);
      } catch (err) {
        logger.warn(`Orchestration review bundle cleanup failed for ${bundle.path}: ${err instanceof Error ? err.message : err}`);
      }
    }
    for (const handle of laneWorktrees.values()) {
      try {
        cleanupWorktree(handle);
      } catch (err) {
        logger.warn(`Orchestration worktree cleanup failed for ${handle.path}: ${err instanceof Error ? err.message : err}`);
      }
    }
    // All roles are leased up front. An early role failure skips the later
    // turns, so their leases never reach the per-turn release path.
    for (const lease of opts.allocation.leases) {
      releaseLeaseSafely(runtime, lease);
    }
  }

  if (!attempt) finalizeOrchestrationRunCompleted(runId);
  return {
    ok: true,
    state: "completed", execution: "completed", verification, human: verification.human ?? "unknown",
    mode: opts.mode,
    allocation: opts.allocation,
    sessions,
    reviewPolicy: opts.reviewPolicy,
  };
}

/**
 * Run one role as a session and release its lease. The role succeeds only if the
 * session settled cleanly, sent a completion event and still held a valid lease.
 */
export async function runOrchestrationLeaseTurn(opts: {
  attempt?: ContractAttempt;
  contract?: import("./contracts/store.js").BoundContract;
  context: ApiContext;
  mode: LiveRunMode;
  lease: Lease;
  worker: Worker;
  workspace: OrchestrationLeaseWorkspace;
  reviewPolicy?: ReviewPolicyExplanation;
  prompt: string;
  title?: string;
  model?: string;
  effortLevel?: string;
  /**
   * Narrow execution port (ARC-CUT-001). Defaults to the gateway web-session
   * dispatcher, resolved lazily so orchestration never statically imports the
   * gateway API aggregate.
   */
  dispatch?: WebSessionDispatcher;
}): Promise<OrchestrationRunSession> {
  const runtime = opts.context.orchestration?.runtime;
  if (!runtime) throw new Error("orchestration runtime is not enabled");
  const validation = runtime.validateLeaseForWorker(opts.worker.id, opts.lease.leaseId, opts.lease.taskId, opts.lease.coordinatorId);
  if (!validation.ok) throw new Error(`lease ${opts.lease.leaseId} is not valid for worker ${opts.worker.id}: ${validation.reason ?? "unknown"}`);

  const role = runtime.config.roles.find(r => r.id === opts.lease.role);
  const requirement = roleRequirement(role, opts.worker, opts.workspace.mode);
  const engine = resolveWorkerEngine(opts.context, opts.worker, requirement);
  if (!engine) throw new Error(`engine for worker provider ${opts.worker.provider} is not available`);

  const contracts = runtime.getStore().contracts;
  const retry = opts.contract && opts.contract.revision > 1 && opts.contract.contract.mode !== "dual_lane"
    && opts.workspace.mode === "implementation_worktree"
    ? contracts.retryHandoff(opts.contract, opts.workspace.handle, patchWorktree(opts.workspace.handle)) : undefined;
  const diagnostics = retry?.checks.flatMap(c => c.status === "failed" && c.patch === retry.patch
    && c.workspace === retry.source && c.file && c.line && c.fileHash
    ? [{ file: c.file, line: c.line, fileHash: c.fileHash }] : []);
  const hint = opts.workspace.mode === "implementation_worktree"
    ? explorationHint(opts.workspace.cwd, opts.prompt, role,
        engine.executionCapabilities?.readOnly === true && opts.worker.tools.includes("filesystem"), diagnostics)
    : "";
  const revision = opts.attempt?.priorFindings && opts.workspace.mode === "implementation_worktree"
    ? revisionFeedback(opts.attempt.priorFindings) : "";
  const prompt = (retry ? renderHandoff({ prompt: opts.prompt, messages: [], evidence: retry,
    interruption: "Prior attempt failed validation" }) : opts.prompt) + revision + hint;
  const sessionKey = `orchestration:${opts.lease.taskId}:${opts.lease.role}:${opts.lease.leaseId}`;
  const transportMeta = toLeaseTransportMeta({
    leaseId: opts.lease.leaseId,
    taskId: opts.lease.taskId,
    coordinatorId: opts.lease.coordinatorId,
    workerId: opts.worker.id,
    role: opts.lease.role,
    mode: opts.mode,
  });
  transportMeta["orchestrationWorkspace"] = {
    mode: opts.workspace.mode,
    cwd: opts.workspace.cwd,
    worktreePath: "handle" in opts.workspace
      ? opts.workspace.handle.path
      : (opts.workspace.mode === "review_bundle" ? opts.workspace.worktreePath ?? null : null),
    reviewBundlePath: "bundle" in opts.workspace ? opts.workspace.bundle.path : null,
    downgradeReason: opts.workspace.mode === "shared" ? opts.workspace.downgradeReason ?? null : null,
  };
  if (opts.reviewPolicy) {
    transportMeta["orchestrationReviewPolicy"] = opts.reviewPolicy as unknown as JsonObject;
  }
  const session = createSession({
    engine: opts.worker.provider,
    source: "web",
    ingressOrigin: "scheduler",
    executionRequirement: requirement,
    sourceRef: sessionKey,
    connector: "web",
    sessionKey,
    replyContext: { source: "web" },
    transportMeta,
    model: opts.model,
    effortLevel: opts.effortLevel,
    cwd: opts.workspace.cwd,
    title: opts.title ?? `${opts.lease.taskId} ${opts.lease.role}`,
    prompt,
  });

  insertMessage(session.id, "user", prompt);
  updateSession(session.id, { status: "running", lastActivity: new Date().toISOString(), lastError: null });

  const clearHandoff = registerHandoff(session.id, () => {
    const workspace = opts.workspace;
    if (workspace.mode !== "implementation_worktree" || !opts.contract
      || !runtime.validateLeaseForWorker(opts.worker.id, opts.lease.leaseId, opts.lease.taskId, opts.lease.coordinatorId).ok) return;
    const scope = hint && runtime.config.roles.find(r => r.id === opts.lease.role)?.exploration;
    const source = opts.contract.digest;
    const patch = patchWorktree(workspace.handle);
    const ranges = scope ? explore(workspace.cwd, opts.prompt, scope).slice(0, 5)
      .map(({ file, start, end, revision }) => ({ file, start, end, revision: source, fileHash: revision })) : [];
    const evidence = contracts.activeHandoff(opts.contract, workspace.handle, patch, ranges);
    return retry && evidence ? { ...evidence, retryPrompt: { dispatched: prompt, task: opts.prompt } } : evidence;
  });
  let completion: CapturedCompletion | undefined;
  const telemetryContext = contextWithCompletionCapture(opts.context, session.id, (payload) => {
    if (!completion || payload.error) completion = payload;
  });
  const trace = traceRole(opts.worker, runtime.config.workers, session.id, opts.lease.role, opts.model);
  telemetryContext.observeEngineTurn = trace.observe;
  const capacity = runtime.subscriptionCapacity(opts.worker.id);
  const shadow = observeShadowRoute({ context: opts.context, lease: opts.lease, worker: opts.worker,
    bound: opts.contract, model: opts.model });
  let stop: (() => void) | undefined;
  let evaluationEligible = false;
  let dispatchError: unknown;
  let outcomeError: string | null = null;

  try {
    const dispatch = opts.dispatch ?? (await resolveDefaultWebSessionDispatcher());
    stop = opts.attempt?.beginRole(session.id, opts.lease);
    await dispatch(session, prompt, engine, opts.context.getConfig(), telemetryContext);
    const settled = getSession(session.id);
    const receipt = completion as CapturedCompletion | undefined;
    const active = settled && !settled.executionBoundary?.cancelled
      && runtime.validateLeaseForWorker(opts.worker.id, opts.lease.leaseId, opts.lease.taskId, opts.lease.coordinatorId).ok;
    const last = trace.record.turns.at(-1);
    const authorized = settled?.engine === opts.worker.provider && allocatedProvider(trace.record);
    if (!active || settled.status !== "idle" || !receipt || receipt.error) {
      outcomeError = settled?.lastError || String(receipt?.error || "Role did not complete with an active lease");
      evaluationEligible = !!(opts.contract && active && authorized && last?.outcome === "error"
        && receipt?.error && !receipt.preempted && !/^Interrupted/i.test(String(receipt.error)));
    } else if (opts.contract && (!authorized || last?.outcome !== "completed")) {
      outcomeError = "Verified role completed on a different provider or lacked a successful engine receipt";
    }
  } catch (err) {
    dispatchError = err;
    // A failed claim or dispatcher setup must not leave a phantom active session.
    if (getSession(session.id)?.status === "running") {
      updateSession(session.id, { status: "error", lastError: "Role dispatch interrupted", lastActivity: new Date().toISOString() });
    }
    throw err;
  } finally {
    stop?.();
    clearHandoff();
    if (!opts.attempt) try {
      runtime.releaseLease(opts.lease.leaseId, opts.lease.coordinatorId);
    } catch (err) {
      logger.warn(`Orchestration release failed for lease ${opts.lease.leaseId}: ${err instanceof Error ? err.message : err}`);
    }
    const completed = getSession(session.id);
    appendRunTelemetrySafely(buildRunTelemetry({
      lease: opts.lease,
      worker: opts.worker,
      workspace: opts.workspace,
      sessionId: session.id,
      model: completed?.model ?? opts.model ?? null,
      mode: opts.mode,
      source: "orchestration",
      taskClass: opts.contract?.contract.taskClass,
      strategy: hint ? "exploration" : opts.mode,
      status: completed?.status ?? "interrupted",
      error: completed?.lastError ?? outcomeError ?? completion?.error ?? dispatchError ?? null,
      provenance: trace.record,
      contract: opts.contract,
      shadow, headroom: capacity?.remaining ?? null, capacityReset: capacity?.reset ?? null,
      contextTokens: completed?.lastContextTokens ?? null,
      effectiveEngine: completed?.engine ?? opts.worker.provider,
    }));
  }

  const completed = getSession(session.id);
  return {
    sessionId: session.id,
    provenance: trace.record,
    evaluationEligible,
    ...(shadow ? { shadowRoute: shadow } : {}),
    leaseId: opts.lease.leaseId,
    workerId: opts.worker.id,
    provider: opts.worker.provider,
    family: opts.worker.family,
    model: completed?.model ?? opts.model ?? null,
    role: opts.lease.role,
    status: completed?.status ?? "interrupted",
    error: completed?.lastError ?? outcomeError,
    cwd: opts.workspace.cwd,
    workspaceMode: opts.workspace.mode,
    worktreePath: "handle" in opts.workspace
      ? opts.workspace.handle.path
      : (opts.workspace.mode === "review_bundle" ? opts.workspace.worktreePath : undefined),
    reviewBundlePath: "bundle" in opts.workspace ? opts.workspace.bundle.path : undefined,
    reviewPolicy: opts.reviewPolicy,
  };
}

function contextWithCompletionCapture(
  context: ApiContext,
  sessionId: string,
  capture: (payload: CapturedCompletion) => void,
): ApiContext {
  return {
    ...context,
    emit: (event: string, payload: unknown) => {
      if (event === "session:completed" && payload && typeof payload === "object" && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        if (record.sessionId === sessionId) {
          capture({
            preempted: !!record.preempted,
            error: record.preempted ? "Role preempted" : record.error,
          });
        }
      }
      context.emit(event, payload);
    },
  };
}

function buildRunTelemetry(opts: {
  lease: Lease;
  worker: Worker;
  workspace: OrchestrationLeaseWorkspace;
  sessionId: string;
  model: string | null;
  mode: LiveRunMode;
  source: string;
  status: string;
  error: unknown;
  provenance: RoleProvenance;
  contract?: import("./contracts/store.js").BoundContract;
  shadow?: import("./shadow-routing.js").ShadowRecommendation;
  headroom: number | null;
  capacityReset: string | null;
  contextTokens: number | null;
  effectiveEngine: string;
  taskClass?: string;
  strategy: string;
}): OrchestrationRunTelemetryRecord {
  const counts = workspaceTelemetryCounts(opts.workspace);
  return {
    task_id: opts.lease.taskId,
    coordinator_id: opts.lease.coordinatorId,
    session_id: opts.sessionId,
    lease_id: opts.lease.leaseId,
    worker_id: opts.worker.id,
    provider: opts.worker.provider,
    family: opts.worker.family,
    model: opts.model,
    role: opts.lease.role,
    mode: opts.mode,
    source: opts.source,
    ...turnUsage(opts.provenance),
    subscription_headroom: opts.headroom,
    capacity_reset_at: opts.capacityReset,
    subscription_utilization: opts.headroom == null ? null : 100 - opts.headroom,
    contract_id: opts.contract?.id ?? null,
    run_id: opts.contract?.runId ?? null,
    ...(opts.shadow ? { shadow_route: opts.shadow } : {}),
    context_tokens: opts.contextTokens,
    effective_engine: opts.effectiveEngine,
    strategy: opts.strategy,
    task_class: opts.taskClass ?? null,
    files_changed: counts?.filesChanged ?? null,
    tests_added: counts?.testsAdded ?? null,
    tests_passed: null,
    review_blockers: null,
    human_edits: null,
    regressions: null,
    disposition: opts.status !== "idle" || opts.error ? "failed" : "completed",
    timestamp: new Date().toISOString(),
  };
}

function workspaceTelemetryCounts(workspace: OrchestrationLeaseWorkspace): { filesChanged: number; testsAdded: number } | null {
  if (workspace.mode !== "implementation_worktree") return null;
  try {
    return telemetryCountsFromDiff(diffWorktree(workspace.handle));
  } catch (err) {
    logger.warn(`Orchestration telemetry diff failed for task ${workspace.handle.taskId}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

function appendRunTelemetrySafely(record: OrchestrationRunTelemetryRecord): void {
  try {
    appendOrchestrationTelemetry(record, { fsync: false });
  } catch (err) {
    logger.warn(`Orchestration telemetry append failed for ${record.task_id}/${record.role}: ${err instanceof Error ? err.message : err}`);
  }
}

function prepareLeaseWorkspace(opts: {
  baseCwd: string;
  lease: Lease;
  role?: RoleDefinition;
  worker: Worker;
  worktrees: Map<string, WorktreeHandle>;
  reviewBundles: ReviewBundleHandle[];
  runtime: { getWorktreeOptions(): WorktreeOptions };
  implementationWorkspace?: ImplementationWorkspace;
}): OrchestrationLeaseWorkspace {
  if (isReviewerRole(opts.lease.role, opts.role)) {
    const source = opts.implementationWorkspace ?? { mode: "shared" as const, cwd: opts.baseCwd };
    const bundle = createReviewBundle({
      taskId: opts.lease.taskId,
      role: opts.lease.role,
      workerId: opts.worker.id,
      sourceCwd: source.cwd,
      sourceWorktree: "handle" in source ? source.handle : undefined,
      frozenPatch: "frozenPatch" in source ? source.frozenPatch : undefined,
      reviewBase: "base" in source ? source.base : undefined,
    });
    opts.reviewBundles.push(bundle);
    return {
      mode: "review_bundle",
      cwd: bundle.path,
      bundle,
      worktreePath: "handle" in source ? source.handle.path : undefined,
    };
  }
  if (opts.worker.workspacePolicy !== "isolated_worktree") return { mode: "shared", cwd: opts.baseCwd };

  const lane = opts.lease.role;
  const existing = opts.worktrees.get(lane);
  if (existing) return { mode: "implementation_worktree", cwd: existing.path, handle: existing };

  const prepared = createImplementationWorktree({
    taskId: opts.lease.taskId,
    lane,
    baseCwd: opts.baseCwd,
    worktrees: opts.runtime.getWorktreeOptions(),
  });
  if (prepared.mode === "shared") {
    logger.warn(`Orchestration worktree downgraded for task ${opts.lease.taskId}: ${prepared.downgradeReason}`);
    return { mode: "shared", cwd: prepared.cwd, downgradeReason: prepared.downgradeReason };
  }
  opts.worktrees.set(lane, prepared.handle);
  return { mode: "implementation_worktree", cwd: prepared.cwd, handle: prepared.handle };
}

function normalizeTaskPayload(
  parsed: z.infer<typeof liveRunTaskSchema>,
  context: ApiContext,
): LiveRunTaskPayload {
  return {
    taskId: parsed.taskId,
    coordinatorId: parsed.coordinatorId,
    coordinatorTemplate: parsed.coordinatorTemplate,
    template: parsed.template,
    requiredRoles: parsed.requiredRoles,
    optionalRoles: parsed.optionalRoles,
    allowedWorkerIds: parsed.allowedWorkerIds,
    priority: parsed.priority,
    leaseDurationMs: parsed.leaseDurationMs ?? resolveLiveLeaseDurationMs(context.getConfig()),
    prompt: parsed.prompt,
    cwd: parsed.cwd,
    title: parsed.title,
    model: parsed.model,
    effortLevel: parsed.effortLevel,
    openaiRole: parsed.openaiRole,
    anthropicRole: parsed.anthropicRole,
  };
}

/** A role failed unless its session is idle with no recorded error. */
export function orchestrationSessionFailed(session: OrchestrationRunSession): boolean {
  return session.status !== "idle" || Boolean(session.error);
}

export function releaseLeaseSafely(runtime: { listLeases(): Lease[]; releaseLease(leaseId: string, coordinatorId?: string): Lease }, lease: Lease): void {
  const current = runtime.listLeases().find((candidate) => candidate.leaseId === lease.leaseId);
  if (current && current.state !== "running") return;
  try {
    runtime.releaseLease(lease.leaseId, lease.coordinatorId);
  } catch (err) {
    logger.warn(`Orchestration release failed for lease ${lease.leaseId}: ${err instanceof Error ? err.message : err}`);
  }
}

function resolveWorkerEngine(context: ApiContext, worker: Worker, requirement: "read_only" | "standard"): Engine | undefined {
  const pty = context.ptyViewEngines?.[worker.provider];
  // Only the registered Codex batch adapter implements restricted review.
  // Keep interactive work and the Claude subscription path unchanged.
  if (worker.provider === "codex" && requirement === "read_only" && !pty?.executionCapabilities?.readOnly) {
    const restricted = context.sessionManager.getEngine(worker.provider);
    if (restricted?.executionCapabilities?.readOnly) return restricted;
  }
  return pty ?? context.sessionManager.getEngine(worker.provider);
}

function requireWorker(workers: Worker[], workerId: string): Worker {
  const worker = workers.find((candidate) => candidate.id === workerId);
  if (!worker) throw new Error(`allocated worker not found in runtime config: ${workerId}`);
  return worker;
}

function promptForRole(prompt: string, roleId: string, role: RoleDefinition | undefined): string {
  if (!isReviewerRole(roleId, role)) return prompt;
  return [
    "Review-only pass. Do not modify files.",
    "Your working directory is a generated review bundle, not the source repository.",
    "Inspect patch.diff and metadata.json, then report issues, risks, and missing validation.",
    "",
    prompt,
  ].join("\n");
}
