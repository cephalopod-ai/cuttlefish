import { randomUUID } from "node:crypto";
import type { Session } from "../shared/types.js";
import { cancelQueueItemForSession, enqueueQueueItem, getSession, initDb, listChildSessions, updateSession, type QueueItem } from "./registry.js";
import { queueDispatchAuthority } from "./execution-boundary.js";
import { acknowledgeLeaderAck, readLeaderAckMeta } from "./leader-ack.js";
import { markManagerDelegationSynthesisDispatched, resolveManagerDelegationSynthesis } from "./manager-delegation.js";

/** The durable queue item is the synthesis claim. Never mark a batch sent
 * before a crash-safe intent exists, or reuse a claim from an older batch. */
export function queueParentReport(parent: Session, prompt: string, child?: Session, reminder = false) {
  return initDb().transaction(() => {
    const live = getSession(parent.id);
    if (!live || live.executionBoundary?.cancelled) throw new Error("Report parent unavailable");
    const children = listChildSessions(live.id);
    const decision = reminder ? undefined : resolveManagerDelegationSynthesis(live, children, child);
    if (decision && !decision.shouldDispatch) return { pending: decision.pendingChildSessionIds };
    const batch = live.transportMeta?.managerDelegationEnforcement;
    const ids = decision?.tracked && batch && typeof batch === "object" && !Array.isArray(batch)
      && Array.isArray(batch.childSessionIds) ? batch.childSessionIds : [child?.id];
    const authority = queueDispatchAuthority(live, prompt, child);
    const reports = children.flatMap(candidate => {
      const ack = readLeaderAckMeta(candidate);
      const runId = candidate.transportMeta?.latestRunId;
      if (!ids.includes(candidate.id) || !ack?.reportId || ack.state !== "pending" || ack.parentSessionId !== live.id) return [];
      return [{ childId: candidate.id, runId: typeof runId === "string" ? runId : null, reportId: ack.reportId }];
    });
    if (authority && reports.length) authority.reports = reports;
    const key = live.sessionKey || live.sourceRef || live.id;
    const id = enqueueQueueItem(live.id, key, prompt, authority,
      reminder && reports[0] ? `callback:reminder:${reports[0].reportId}` : `callback:${randomUUID()}`);
    if (decision?.tracked) updateSession(live.id, {
      transportMeta: markManagerDelegationSynthesisDispatched(live.transportMeta),
    });
    return { id };
  }).immediate();
}

/**
 * Acknowledge the child reports that this queue item delivered to its parent.
 *
 * A report counts only if the child still belongs to the parent and neither its run
 * nor its report has been replaced. The parent must have settled to idle.
 */
export function acknowledgeConsumedReports(item: QueueItem, parent: Session): void {
  if (item.sessionId !== parent.id || parent.status !== "idle" || parent.executionBoundary?.cancelled) return;
  for (const report of item.dispatchAuthority?.reports ?? []) {
    const child = getSession(report.childId);
    const ack = readLeaderAckMeta(child);
    if (!child || child.parentSessionId !== parent.id || child.executionBoundary?.cancelled
      || (child.transportMeta?.latestRunId ?? null) !== report.runId || ack?.reportId !== report.reportId) continue;
    initDb().transaction(() => {
      if (!acknowledgeLeaderAck(child.id, child, { consumedBy: item.id, acknowledgedBy: ack.leaderName ?? parent.id })) return;
      // A reminder may have queued behind the report while its parent was busy.
      // Withdraw only the pending reminder for this exact acknowledged report.
      cancelQueueItemForSession(`callback:reminder:${report.reportId}`, parent.id, item.sessionKey);
    }).immediate();
  }
}
