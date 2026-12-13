import type {
  Approval,
  ApprovalDecision,
  CheckpointOption,
  CheckpointPayload,
  CheckpointResultingAction,
  JsonObject,
  Session,
} from "../shared/types.js";
import { ApprovalStateError, createApproval, getApproval, listApprovals, resolveApproval, resolveApprovalAsAutonomous } from "./approvals.js";
import { enqueueQueueItem, getSession, initDb, insertMessage, patchSessionTransportMeta, updateSession } from "../sessions/registry.js";
import type { ApiContext } from "./api/context.js";
import { dispatchPendingWebQueueHeadForSessionKey } from "./api/session-dispatch.js";
import { dispatchApprovedTurn } from "./approval-dispatch.js";
import { emitCheckpointDecisionBestEffort, knowledgeRelayOptions } from "../knowledge/outbox-service.js";
import { logger } from "../shared/logger.js";
import type { GatewayPrincipal } from "./auth.js";
import { ApprovalAuthorityError, assertApprovalDecisionAuthority } from "./approval-binding.js";
import { cancelSessionExecutionBoundary, queueDispatchAuthority } from "../sessions/execution-boundary.js";

const CHECKPOINT_META_KEY = "humanCheckpoint";

/** The checkpoint already has a different terminal decision. */
export class CheckpointDecisionConflictError extends Error {
  constructor(
    public readonly checkpoint: Approval,
    public readonly requestedDecision: ApprovalDecision,
  ) {
    super(`checkpoint is already ${checkpoint.state}; cannot apply ${requestedDecision}`);
  }
}

function safeTrim(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return items.length > 0 ? items : undefined;
}

function optionList(value: unknown): CheckpointOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = new Set<CheckpointOption>(["approved", "rejected", "deferred", "revised"]);
  const items = value.filter((item): item is CheckpointOption => typeof item === "string" && valid.has(item as CheckpointOption));
  return items.length > 0 ? items : undefined;
}

function updateSessionCheckpointMeta(sessionId: string, patch: JsonObject): void {
  patchSessionTransportMeta(sessionId, {
    [CHECKPOINT_META_KEY]: patch,
  });
}

async function exportCheckpointDecision(
  checkpoint: Approval,
  session: Session | undefined,
  context: ApiContext,
): Promise<void> {
  if (!context.knowledgeSink) return;
  try {
    await emitCheckpointDecisionBestEffort({
      checkpoint,
      session,
      sink: context.knowledgeSink,
      ...knowledgeRelayOptions(context.getConfig()),
    });
  } catch (err) {
    logger.warn(`knowledge: failed to export checkpoint decision ${checkpoint.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** List checkpoint approvals, optionally by state or session. */
export function listCheckpoints(filter?: { state?: Approval["state"] | "all"; sessionId?: string }): Approval[] {
  return listApprovals({ ...filter, type: "checkpoint" });
}

/** Read an approval by ID, only if it is a checkpoint. */
export function getCheckpoint(id: string): Approval | undefined {
  const approval = getApproval(id);
  return approval?.type === "checkpoint" ? approval : undefined;
}

/** Validate a request body. Unknown options are dropped, and an empty list means all four. */
export function parseCheckpointPayload(body: Record<string, unknown>): CheckpointPayload {
  const decisionNeeded = safeTrim(body.decisionNeeded);
  const why = safeTrim(body.why);
  if (!decisionNeeded) throw new Error("decisionNeeded is required");
  if (!why) throw new Error("why is required");
  const affectedFiles = stringList(body.affectedFiles);
  const affectedArtifacts = stringList(body.affectedArtifacts);
  const affectedActions = stringList(body.affectedActions);
  const resumePrompt = safeTrim(body.resumePrompt);
  const revisePrompt = safeTrim(body.revisePrompt);
  return {
    decisionNeeded,
    why,
    ...(affectedFiles && { affectedFiles }),
    ...(affectedArtifacts && { affectedArtifacts }),
    ...(affectedActions && { affectedActions }),
    options: optionList(body.options) ?? ["approved", "rejected", "deferred", "revised"],
    ...(resumePrompt && { resumePrompt }),
    ...(revisePrompt && { revisePrompt }),
  };
}

/**
 * Open a checkpoint. It pauses the session unless `pauseSession` is false.
 * Throws if the session is already waiting on another decision.
 */
export function createCheckpoint(input: {
  sessionId: string;
  payload: CheckpointPayload;
  pauseSession?: boolean;
}, context: ApiContext): { checkpoint: Approval; session: Session | undefined } {
  const result = initDb().transaction(() => {
    const session = getSession(input.sessionId);
    if (!session) throw new Error(`session ${input.sessionId} not found`);
    if (input.pauseSession !== false && session.status === "waiting") throw new ApprovalAuthorityError("Resolve the current wait before opening another pausing checkpoint");
    const checkpoint = createApproval({
      sessionId: input.sessionId,
      type: "checkpoint",
      payload: { ...input.payload, pauseSession: input.pauseSession !== false },
    });
    let updated = session;
    if (input.pauseSession !== false) {
      updated = updateSession(session.id, {
        status: "waiting",
        lastActivity: new Date().toISOString(),
        lastError: `Waiting on human checkpoint: ${input.payload.decisionNeeded}`,
      }) ?? session;
      insertMessage(
        session.id,
        "notification",
        `⏸️ Human checkpoint: ${input.payload.decisionNeeded}. ${input.payload.why}`,
      );
      updateSessionCheckpointMeta(session.id, {
        checkpointId: checkpoint.id,
        state: "pending",
        updatedAt: new Date().toISOString(),
      });
    }
    return { checkpoint, session: getSession(session.id) ?? updated };
  }).immediate();
  const { checkpoint } = result;
  if (input.pauseSession !== false) context.emit("session:updated", { sessionId: input.sessionId });
  context.emit("approval:created", { approvalId: checkpoint.id, sessionId: checkpoint.sessionId, type: "checkpoint" });
  context.emit("checkpoint:created", { checkpointId: checkpoint.id, sessionId: checkpoint.sessionId, pauseSession: input.pauseSession !== false });
  return result;
}

function decisionPrompt(payload: JsonObject, decision: ApprovalDecision, overridePrompt: string | null): string | null {
  if (overridePrompt) return overridePrompt;
  if (decision === "revised") {
    return safeTrim(payload.revisePrompt) ?? safeTrim(payload.resumePrompt);
  }
  if (decision === "approved") {
    return safeTrim(payload.resumePrompt);
  }
  return null;
}

function defaultResultingAction(
  decision: ApprovalDecision,
  payload: JsonObject,
  overridePrompt: string | null,
): CheckpointResultingAction {
  if (payload.pauseSession === false && decision !== "deferred") return "record_only";
  const prompt = decisionPrompt(payload, decision, overridePrompt);
  if (decision === "rejected") return "stop_session";
  if (decision === "deferred") return "stay_paused";
  if (decision === "revised") return prompt ? "resume_session" : "stay_paused";
  return prompt ? "resume_session" : "record_only";
}

/**
 * Resolve a checkpoint and carry out its resulting action.
 *
 * Repeating the same decision returns the stored result with `idempotent: true`. A
 * different one throws {@link CheckpointDecisionConflictError}. Deferring a pausing
 * checkpoint opens a linked follow-up. Deferring one that does not pause currently
 * throws. See CHK-DEFER-001 in docs/TODO_LEDGER.md.
 */
export async function applyCheckpointDecision(
  checkpointId: string,
  input: {
    decision: ApprovalDecision;
    actor?: string | null;
    notes?: string | null;
    resultingAction?: string | null;
    resumePrompt?: string | null;
    principal?: GatewayPrincipal;
    reviewedRevision?: string | null;
    /** ⚠️ INTENTIONAL SAFETY OVERRIDE — NOT A BUG (see gateway/autonomous-mode.ts
     *  docblock). True only for the dual-model-verdict autonomous path —
     *  never settable from an HTTP request body. Determines which resolver
     *  (and therefore which resolvedByKind) is written; the state machine
     *  below is identical either way. */
    autonomous?: boolean;
  },
  context: ApiContext,
): Promise<{ checkpoint: Approval; session?: Session; idempotent?: boolean }> {
  const checkpoint = getCheckpoint(checkpointId);
  if (!checkpoint) throw new Error(`checkpoint ${checkpointId} not found`);
  if (checkpoint.state !== "pending") {
    if (checkpoint.state === input.decision) {
      return { checkpoint, session: getSession(checkpoint.sessionId), idempotent: true };
    }
    throw new CheckpointDecisionConflictError(checkpoint, input.decision);
  }
  assertApprovalDecisionAuthority(checkpoint, input.principal, input.reviewedRevision);

  const prompt = decisionPrompt(checkpoint.payload, input.decision, input.resumePrompt ?? null);
  const resultingAction = (input.resultingAction ?? defaultResultingAction(input.decision, checkpoint.payload, input.resumePrompt ?? null)) as string;
  if (!["resume_session", "stay_paused", "stop_session", "record_only"].includes(resultingAction)
    || ((input.decision === "rejected" || input.decision === "deferred") && resultingAction === "resume_session")
    || (input.decision === "deferred" && resultingAction !== "stay_paused")) throw new ApprovalAuthorityError("Decision cannot authorize that resulting action");
  if (input.principal?.kind === "session" && ((input.resumePrompt && input.resumePrompt !== decisionPrompt(checkpoint.payload, input.decision, null))
    || resultingAction !== defaultResultingAction(input.decision, checkpoint.payload, null))) throw new ApprovalAuthorityError("Delegated decision cannot replace the reviewed resume operation");

  if (resultingAction === "resume_session") {
    const session = getSession(checkpoint.sessionId);
    if (!session) throw new Error(`session ${checkpoint.sessionId} not found`);
    const engine = context.sessionManager.getEngine(session.engine);
    if (!engine) throw new Error(`Engine "${session.engine}" not available`);
    if (!prompt) throw new Error("resumePrompt is required to resume a revised/approved checkpoint");
  }

  const resolve = input.autonomous ? resolveApprovalAsAutonomous : (...args: Parameters<typeof resolveApproval>) => resolveApproval(...args.slice(0, 5) as [string, ApprovalDecision, string | null, string | null, string | null], { principal: input.principal, reviewedRevision: input.reviewedRevision });
  let resolved: Approval;
  let followUp: Approval | undefined;
  let ownsPause = false;
  /** Reject a decision from a checkpoint that does not own the current wait. Runs inside the transaction. */
  function validateOwner() {
    const target = getSession(checkpoint!.sessionId);
    const marker = target?.transportMeta?.humanCheckpoint as JsonObject | undefined;
    const owner = marker?.followUpId ?? marker?.checkpointId;
    ownsPause = target?.status === "waiting" && owner === checkpoint!.id;
    if (checkpoint!.payload.pauseSession === false || (target?.status === "waiting" && !ownsPause)) {
      if (resultingAction !== "record_only") throw new ApprovalAuthorityError("Checkpoint does not own the current session wait");
    } else if (owner && owner !== checkpoint!.id && marker?.state === "pending") {
      throw new ApprovalAuthorityError("Checkpoint was superseded");
    }
    return target;
  }
  let queueItemId: string | undefined;
  try {
    // REL-003: for the resume_session outcome, commit the approval AND flip
    // the session back to "running" in one atomic transaction. Previously
    // these were two separate writes with dispatchWebSessionRun() dispatched
    // only after both — a crash between them left the checkpoint durably
    // approved while the session stayed "waiting" forever, invisible to
    // status-reconciler.ts (which only sweeps status:"running" sessions for
    // stalled heartbeats — a "running" session that failed to actually
    // dispatch IS covered by that sweep, so closing this narrower window is
    // sufficient). better-sqlite3 nests db.transaction() calls as SAVEPOINTs,
    // so this composes safely with resolve()'s and updateSession()'s own
    // internal transactions.
    if (resultingAction === "resume_session") {
      const db = initDb();
      resolved = db.transaction(() => {
        validateOwner();
        const approval = resolve(
          checkpoint.id,
          input.decision,
          input.actor ?? null,
          input.notes ?? null,
          resultingAction,
        );
        const target = getSession(approval.sessionId)!;
        const authority = queueDispatchAuthority(target, prompt!);
        const binding = approval.payload.reviewBinding;
        if (authority && binding && typeof binding === "object" && !Array.isArray(binding) && typeof binding.revision === "string") authority.decision = {
          approvalId: approval.id, revision: binding.revision, materialHash: binding.materialHash as string,
          engine: target.engine, model: target.model ?? null, delegateSessionId: input.principal?.kind === "session" ? input.principal.sessionId : null,
          delegationId: input.principal?.kind === "session" ? input.principal.operatorDelegationId ?? null : null,
        };
        queueItemId = enqueueQueueItem(approval.sessionId, target.sessionKey || target.sourceRef || approval.sessionId, prompt!, authority, `checkpoint:${approval.id}`);
        updateSession(approval.sessionId, {
          status: "running",
          lastActivity: new Date().toISOString(),
          lastError: null,
        });
        updateSessionCheckpointMeta(approval.sessionId, { checkpointId: approval.id, state: approval.state,
          resultingAction, updatedAt: new Date().toISOString() });
        return approval;
      })();
    } else {
      resolved = initDb().transaction(() => {
        const target = validateOwner();
        const approval = resolve(checkpoint.id, input.decision, input.actor ?? null, input.notes ?? null, resultingAction);
        if (!target || (resultingAction === "record_only" && !ownsPause && (target.status === "waiting" || checkpoint.payload.pauseSession === false))) return approval;
        const now = new Date().toISOString();
        if (resultingAction === "stay_paused") {
          const payload = { ...checkpoint.payload };
          delete payload.reviewBinding;
          followUp = createApproval({ sessionId: target.id, type: "checkpoint",
            payload: { ...payload, previousCheckpointId: approval.id, pauseSession: true } });
          updateSession(target.id, { status: "waiting", lastActivity: now, lastError: input.notes ?? `Checkpoint ${input.decision}` });
        } else if (resultingAction === "stop_session") {
          updateSession(target.id, { status: "error", lastActivity: now, lastError: input.notes ?? "Checkpoint rejected by operator",
            executionBoundary: cancelSessionExecutionBoundary(target) });
        } else if (ownsPause) {
          updateSession(target.id, { status: "idle", lastActivity: now, lastError: null });
        }
        updateSessionCheckpointMeta(target.id, { checkpointId: approval.id, state: approval.state, resultingAction,
          ...(followUp ? { followUpId: followUp.id } : {}), updatedAt: now });
        return approval;
      }).immediate();
    }
  } catch (err) {
    if (err instanceof ApprovalStateError) {
      const current = getCheckpoint(checkpoint.id);
      if (current?.state === input.decision) {
        return { checkpoint: current, session: getSession(current.sessionId), idempotent: true };
      }
      if (current) throw new CheckpointDecisionConflictError(current, input.decision);
    }
    throw err;
  }

  const session = getSession(resolved.sessionId);
  if (!session) {
    await exportCheckpointDecision(resolved, undefined, context);
    context.emit("approval:resolved", { kind: "checkpoint", approvalId: resolved.id, sessionId: resolved.sessionId, state: resolved.state });
    context.emit("checkpoint:resolved", { checkpointId: resolved.id, sessionId: resolved.sessionId, state: resolved.state, resultingAction });
    return { checkpoint: resolved };
  }

  if (resultingAction === "resume_session") {
    const engine = context.sessionManager.getEngine(session.engine)!;
    // status:"running" was already committed atomically with the approval
    // resolve above (see REL-003 comment); `session` (fetched after that
    // transaction) already reflects it — no second updateSession call here.
    const rolled = session;
    updateSessionCheckpointMeta(session.id, {
      checkpointId: resolved.id,
      state: resolved.state,
      updatedAt: new Date().toISOString(),
      resultingAction,
    });
    insertMessage(
      session.id,
      "notification",
      resolved.resolvedByKind === "autonomous_dual_model"
        ? "✅ AI reviewers approved reconsideration. Resuming session."
        : resolved.resolvedByKind === "operator_delegate"
          ? "✅ Operator delegate approved the reviewed continuation. Continuation queued."
        : input.decision === "revised"
          ? "📝 Human checkpoint revised the plan. Resuming with human instructions."
          : "✅ Human checkpoint approved. Resuming session.",
    );
    dispatchApprovedTurn(rolled, prompt!, engine, context, queueItemId!);
    await exportCheckpointDecision(resolved, rolled, context);
    context.emit("session:updated", { sessionId: session.id });
    context.emit("approval:resolved", { kind: "checkpoint", approvalId: resolved.id, sessionId: resolved.sessionId, state: resolved.state });
    context.emit("checkpoint:resolved", { checkpointId: resolved.id, sessionId: resolved.sessionId, state: resolved.state, resultingAction });
    return { checkpoint: resolved, session: getSession(session.id) ?? rolled };
  }

  if (resultingAction === "stay_paused") {
    const paused = session;
    insertMessage(
      paused.id,
      "notification",
      resolved.resolvedByKind === "operator_delegate"
        ? "⏸️ Operator delegate kept the checkpoint paused. Session remains paused."
      : input.decision === "deferred"
        ? "⏸️ Human checkpoint deferred. Session remains paused."
        : "📝 Human checkpoint revised the work. Session remains paused until resumed.",
    );
    if (followUp) {
      context.emit("approval:created", { approvalId: followUp.id, sessionId: paused.id, type: "checkpoint" });
      context.emit("checkpoint:created", { checkpointId: followUp.id, sessionId: paused.id });
    }
    const current = getSession(paused.id) ?? paused;
    await exportCheckpointDecision(resolved, current, context);
    context.emit("session:updated", { sessionId: paused.id });
    context.emit("approval:resolved", { kind: "checkpoint", approvalId: resolved.id, sessionId: resolved.sessionId, state: resolved.state });
    context.emit("checkpoint:resolved", { checkpointId: resolved.id, sessionId: resolved.sessionId, state: resolved.state, resultingAction });
    return { checkpoint: resolved, session: current };
  }

  if (resultingAction === "stop_session") {
    const stopped = session;
    insertMessage(stopped.id, "notification", resolved.resolvedByKind === "operator_delegate"
      ? "🚫 Operator delegate rejected the proposed action. Session stopped."
      : "🚫 Human checkpoint rejected the proposed action. Session stopped.");
    const current = getSession(stopped.id) ?? stopped;
    await exportCheckpointDecision(resolved, current, context);
    context.emit("session:updated", { sessionId: stopped.id });
    context.emit("approval:resolved", { kind: "checkpoint", approvalId: resolved.id, sessionId: resolved.sessionId, state: resolved.state });
    context.emit("checkpoint:resolved", { checkpointId: resolved.id, sessionId: resolved.sessionId, state: resolved.state, resultingAction });
    return { checkpoint: resolved, session: current };
  }

  const recorded = session;
  if (ownsPause && session.status === "idle") {
    await dispatchPendingWebQueueHeadForSessionKey(context, session.sessionKey || session.sourceRef || session.id);
  }
  const current = getSession(session.id) ?? session;
  await exportCheckpointDecision(resolved, current, context);
  context.emit("session:updated", { sessionId: recorded.id });
  context.emit("approval:resolved", { kind: "checkpoint", pauseSession: checkpoint.payload.pauseSession !== false, approvalId: resolved.id, sessionId: resolved.sessionId, state: resolved.state });
  context.emit("checkpoint:resolved", { checkpointId: resolved.id, sessionId: resolved.sessionId, state: resolved.state, resultingAction });
  return { checkpoint: resolved, session: current };
}
