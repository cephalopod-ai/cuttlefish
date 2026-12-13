import { getSession, patchSessionTransportMeta, insertMessage, listChildSessions, listSessions } from "../sessions/registry.js";
import { resolveOrgHierarchy, withPortalExecutive } from "./org-hierarchy.js";
import { scanOrg } from "./org.js";
import { resolveManagerDelegationSynthesis } from "../sessions/manager-delegation.js";
import { notifyConnectorNotification } from "../sessions/callbacks.js";
import { hasSessionBackgroundActivity } from "../sessions/background-activity-state.js";
import { logger } from "../shared/logger.js";
import { DEFAULT_MODEL_LADDER } from "../shared/model-escalation.js";
import { getModelRegistry, isKnownEngine } from "../shared/models.js";
import type { CuttlefishConfig, Employee, ModelRegistry, Session } from "../shared/types.js";
import { beginLeaderEscalation, beginLeaderReminder, readLeaderAckMeta, type LeaderAckMeta } from "../sessions/leader-ack.js";

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_ESCALATIONS = 1;
const MIN_SUPERVISOR_CONTACT_ATTEMPTS = 2;

export interface LeaderAckEscalationDispatch {
  childSession: Session;
  recipient: Employee;
  ackLeaderName: string | null;
  timeoutMs: number;
}

export interface LeaderAckTriageModel {
  engine: string;
  model: string;
  effortLevel?: string;
}

export interface LeaderAckReconcilerDeps {
  emit: (event: string, payload: unknown) => void;
  getConfig: () => CuttlefishConfig;
  intervalMs?: number;
  now?: () => number;
  dispatchEscalation?: (input: LeaderAckEscalationDispatch) => Promise<void>;
  dispatchParentReminder?: (parentSessionId: string, message: string, displayMessage: string, child: Session) => Promise<void>;
}

function buildParentReminderMessage(child: Session): { message: string; displayMessage: string } {
  const worker = child.employee || "A delegated worker";
  return {
    message: [
      `Second notice: ${worker}'s delegated-work report is still awaiting your acknowledgement.`,
      `Review GET /api/sessions/${child.id}?last=20, then reply with the next action before the handoff escalates.`,
    ].join("\n"),
    displayMessage: `⏱️ Second notice: ${worker}'s report needs acknowledgement.`,
  };
}

/** Time allowed between supervisor contacts. Invalid settings use the default. */
export function resolveLeaderAckTimeoutMs(config: CuttlefishConfig): number {
  const raw = config.gateway?.leaderAckTimeoutMs;
  return typeof raw === "number" && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

/** Automatic escalations allowed per session lineage. Zero disables escalation. */
export function resolveLeaderAckMaxEscalations(config: CuttlefishConfig): number {
  const raw = config.gateway?.leaderAckMaxEscalations;
  return typeof raw === "number" && raw >= 0 ? raw : DEFAULT_MAX_ESCALATIONS;
}

/**
 * Routine acknowledgement triage should not start on the virtual COO's
 * high-capability default. Reuse the existing model ladder's cheap tier and
 * select the first model that is both configured and available. Returning
 * null preserves the working executive fallback on installations that do not
 * expose any cheap-tier model.
 */
export function resolveLeaderAckTriageModel(
  config: CuttlefishConfig,
  registry: ModelRegistry = getModelRegistry(config),
): LeaderAckTriageModel | null {
  for (const rung of DEFAULT_MODEL_LADDER[0] ?? []) {
    if (!isKnownEngine(rung.engine)) continue;
    const entry = registry[rung.engine];
    if (!entry?.available) continue;
    const model = entry.models.find((candidate) => candidate.id.toLowerCase() === rung.model.toLowerCase());
    if (!model) continue;
    const effortLevel = model.supportsEffort && model.effortLevels.includes("low") ? "low" : undefined;
    return { engine: rung.engine, model: model.id, ...(effortLevel ? { effortLevel } : {}) };
  }
  return null;
}

function formatDurationMinutes(ms: number): number {
  return Math.max(1, Math.round(ms / 60_000));
}

function escalationRecipientFor(child: Session, config: CuttlefishConfig): Employee | null {
  const registry = withPortalExecutive(scanOrg(), config.portal?.portalName, config);
  const hierarchy = resolveOrgHierarchy(registry);
  const currentLeader = child.parentSessionId ? getSession(child.parentSessionId)?.employee ?? null : null;
  if (!hierarchy.root) return null;
  const executive = registry.get(hierarchy.root) ?? null;
  if (!executive) return null;
  return executive.name === currentLeader ? null : executive;
}

function escalationTargetLabel(recipient: Employee | null): string {
  return recipient?.displayName || recipient?.name || "manual human review";
}

function buildChildEscalationMessage(child: Session, timeoutMs: number, recipient: Employee | null, ackLeaderName: string | null): string {
  const minutes = formatDurationMinutes(timeoutMs);
  const leader = ackLeaderName || "the assigned leader";
  return `🧭 Leader acknowledgement timeout: ${leader} did not acknowledge this report within ${minutes} minute${minutes === 1 ? "" : "s"}. Escalation requested for ${escalationTargetLabel(recipient)} for reassignment or backlog guidance.`;
}

/**
 * Whether this report is one member of an enforced manager fan-out whose batch
 * has not finished yet.
 *
 * The delegation barrier deliberately withholds every child callback from the
 * manager until the whole batch settles — only a `notification` row is written,
 * never an assistant turn. A report is acknowledged when the turn that delivered
 * it completes, so while the barrier holds, the leader is *structurally unable* to
 * acknowledge: the timeout would fire on every early-finishing sibling, and the
 * reminder is dispatched with `bypassManagerDelegationBarrier`, running a full
 * manager turn on partial results and defeating the one-synthesis guarantee.
 *
 * What is holding the ack here is the batch, not an unresponsive leader, so the
 * ack clock does not apply. Once the last sibling settles the synthesis turn
 * consumes the queue item that identifies each report in the batch.
 */
function isHeldByManagerDelegationBarrier(ack: LeaderAckMeta, childSessionId: string): boolean {
  const parent = getSession(ack.parentSessionId);
  if (!parent) return false;
  const decision = resolveManagerDelegationSynthesis(
    parent,
    listChildSessions(parent.id),
    { id: childSessionId, lastActivity: ack.reportedAt },
  );
  return decision.tracked && !decision.shouldDispatch && decision.reason === "waiting_for_children";
}

/** Store a delivery outcome, unless a newer report has replaced this one. */
function recordContact(childId: string, ack: LeaderAckMeta, channel: "reminder" | "escalation",
  outcome: "accepted" | "failed" | "unknown" | "suppressed") {
  const live = readLeaderAckMeta(getSession(childId));
  if (!live || live.reportId !== ack.reportId) return;
  patchSessionTransportMeta(childId, { leaderAck: { ...live, [channel]: outcome,
    ...(channel !== "escalation" ? {} : {
      state: outcome === "suppressed" ? "suppressed" : outcome === "accepted" ? "escalated" : "needs_attention",
    }) } });
  if (outcome === "failed" || outcome === "unknown") {
    insertMessage(childId, "notification", `Supervisor ${channel} delivery ${outcome}. Check the handoff before retrying. Report ${ack.reportId}.`);
  }
}

/** Prompt that asks the escalation recipient to triage a stalled handoff. */
export function buildLeaderAckEscalationPrompt(input: LeaderAckEscalationDispatch): string {
  const minutes = formatDurationMinutes(input.timeoutMs);
  const ackLeader = input.ackLeaderName || "the assigned leader";
  const ack = readLeaderAckMeta(input.childSession);
  const ticketText = ack?.boardTicketId ? `Related board ticket: ${ack.boardTicketId}.` : "No linked board ticket was recorded.";
  return [
    `A delegated worker reported back, but ${ackLeader} did not acknowledge the report within ${minutes} minutes.`,
    `Please triage this stalled management handoff for session ${input.childSession.id}.`,
    `Worker: ${input.childSession.employee || "unknown"}.`,
    `Session title: ${input.childSession.title || "(untitled)"}.`,
    ticketText,
    `Choose one of these actions and carry it through:`,
    `1. Reassign the remaining work to a different leader or specialist.`,
    `2. Put the remaining work back into backlog and explain what is blocked.`,
    `3. If the current leader should continue, send a clear acknowledgement/follow-up to the worker chat.`,
    `Reply with the concrete next action, then perform it if you have the authority.`,
  ].join("\n");
}

/**
 * Advance every overdue report one step: remind once, then escalate, then suppress
 * at the cap. Returns the number of escalations started in this pass.
 */
export function sweepLeaderAcknowledgements(deps: LeaderAckReconcilerDeps): number {
  const now = deps.now?.() ?? Date.now();
  const timeoutMs = resolveLeaderAckTimeoutMs(deps.getConfig());
  const maxEscalations = resolveLeaderAckMaxEscalations(deps.getConfig());
  let escalated = 0;

  for (const session of listSessions()) {
    const ack = readLeaderAckMeta(session);
    if (ack?.state === "escalating") {
      // A process may die after the durable claim but before receipt. Surface
      // the ambiguous send once, preserving its claim against automatic replay.
      const started = Date.parse(ack.escalatedAt ?? ack.reportedAt);
      if (!Number.isFinite(started) || now - started >= timeoutMs) {
        recordContact(session.id, ack, "escalation", "unknown");
        deps.emit("session:updated", { sessionId: session.id });
      }
      continue;
    }
    if (!ack || ack.state !== "pending") continue;
    const lastContactAt = Date.parse(ack.lastContactAttemptAt ?? ack.reportedAt);
    if (!Number.isFinite(lastContactAt) || now - lastContactAt < timeoutMs) continue;
    // The ack is armed when a callback is PARKED behind background activity, not
    // only when one is delivered — that is what gives a parked callback a
    // recovery path. But a leader cannot acknowledge a report it has not been
    // sent, so the clock must not run while the child is genuinely still
    // working: that would send a second notice, and eventually escalate, against
    // live work. Background activity is process-local and never persisted, so a
    // crash or restart leaves it empty and the parked callback still becomes
    // eligible here — which is precisely the case the arming exists to recover.
    if (hasSessionBackgroundActivity(session.id)) {
      logger.debug(`[leader-ack] session ${session.id} still has live background activity; deferring ack timeout`);
      continue;
    }
    // The batch barrier — not an unresponsive leader — is what is withholding
    // the acknowledgement. Waking the manager here would run a synthesis turn on
    // partial results (and a second one when the last sibling lands).
    if (isHeldByManagerDelegationBarrier(ack, session.id)) {
      logger.debug(`[leader-ack] session ${session.id} still inside an unfinished manager delegation batch; deferring ack timeout`);
      continue;
    }

    // The completion/error callback is the first direct-supervisor contact.
    // Give that same supervisor one explicit reminder and a fresh timeout
    // window before routing the handoff to an executive or manual review.
    if ((ack.contactAttemptCount ?? 1) < MIN_SUPERVISOR_CONTACT_ATTEMPTS) {
      const attemptedAt = new Date(now).toISOString();
      if (!beginLeaderReminder(session.id, session, { now: attemptedAt })) continue;
      const reminder = buildParentReminderMessage(session);
      const parent = getSession(ack.parentSessionId);
      if (parent) {
        if (deps.dispatchParentReminder) {
          void deps.dispatchParentReminder(parent.id, reminder.message, reminder.displayMessage, session)
            .then(() => recordContact(session.id, ack, "reminder", "accepted")).catch((err) => {
            recordContact(session.id, ack, "reminder", "failed");
            logger.warn(`[leader-ack] failed second supervisor contact for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        } else {
          recordContact(session.id, ack, "reminder", "unknown");
          insertMessage(parent.id, "notification", reminder.displayMessage);
          deps.emit("session:updated", { sessionId: parent.id });
        }
      } else recordContact(session.id, ack, "reminder", "failed");
      insertMessage(session.id, "notification", `⏱️ Supervisor acknowledgement is overdue. Second notice attempted for ${ack.leaderName || "the assigned leader"}.`);
      deps.emit("session:updated", { sessionId: session.id });
      logger.warn(`[leader-ack] session ${session.id} attempted second supervisor contact before escalation`);
      continue;
    }

    // Every completed child turn re-arms a fresh pending cycle (markLeaderAckPending),
    // including turns that are just administrative follow-up (e.g. HR sending a closing
    // note into the worker session). Without a cap, each of those re-arms times out
    // 10 minutes later and repeats the escalation forever on the same handoff.
    // Once this session lineage has already escalated maxEscalations times, stop paging
    // and settle quietly instead — a human already saw this once.
    if ((ack.escalationCount ?? 0) >= maxEscalations) {
      recordContact(session.id, ack, "escalation", "suppressed");
      deps.emit("session:updated", { sessionId: session.id });
      logger.warn(`[leader-ack] session ${session.id} hit repeat timeout after ${ack.escalationCount ?? 0} prior escalation(s); suppressing duplicate escalation`);
      continue;
    }

    const recipient = escalationRecipientFor(session, deps.getConfig());
    const recipientName = recipient?.name ?? "manual-review";
    if (!beginLeaderEscalation(session.id, session, {
      escalatedTo: recipientName,
      now: new Date(now).toISOString(),
    })) {
      continue;
    }

    const childMessage = buildChildEscalationMessage(session, timeoutMs, recipient, ack.leaderName);
    insertMessage(session.id, "notification", childMessage);
    deps.emit("session:updated", { sessionId: session.id });

    const parent = getSession(ack.parentSessionId);
    if (parent) {
      insertMessage(
        parent.id,
        "notification",
        `⏱️ A report from ${session.employee || "a report"} went unacknowledged and requires escalation to ${escalationTargetLabel(recipient)}.`,
      );
      deps.emit("session:updated", { sessionId: parent.id });
    }

    if (recipient && deps.dispatchEscalation) {
      void deps.dispatchEscalation({
        childSession: getSession(session.id) ?? session,
        recipient,
        ackLeaderName: ack.leaderName,
        timeoutMs,
      }).then(() => recordContact(session.id, ack, "escalation", "accepted")).catch((err) => {
        recordContact(session.id, ack, "escalation", "failed");
        logger.warn(`[leader-ack] failed to dispatch escalation for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else {
      recordContact(session.id, ack, "escalation", "unknown");
      // No executive to route to (no org root, or the unresponsive leader IS the
      // executive). Both notifications above land in session transcripts — the
      // child's, and the parent's that already ignored two contact attempts — so
      // without this the "escalated to manual human review" claim would be true
      // of nothing: no operator-facing surface would ever show it. Push it to the
      // notifications connector so a human actually sees the stalled handoff.
      notifyConnectorNotification(
        `🧭 Leader acknowledgement timeout with no escalation target: ${session.employee || "a delegated worker"}'s report ` +
        `(session ${session.id}) went unacknowledged by ${ack.leaderName || "the assigned leader"} for ` +
        `${formatDurationMinutes(timeoutMs)} minutes and needs manual human review.`,
      );
    }

    logger.warn(
      `[leader-ack] session ${session.id} escalation requested after ${formatDurationMinutes(timeoutMs)}m without leader acknowledgement` +
      (recipient ? ` -> ${recipient.name}` : " -> manual review"),
    );
    escalated++;
  }

  return escalated;
}

/**
 * Run the sweep on an interval and return a function that stops it. The timer does
 * not keep the process alive.
 */
export function startLeaderAckReconciler(deps: LeaderAckReconcilerDeps): () => void {
  const timer = setInterval(() => {
    try {
      sweepLeaderAcknowledgements(deps);
    } catch (err) {
      logger.warn(`[leader-ack] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, deps.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
