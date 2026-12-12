import type { ApiContext } from "./api/context.js";
import type { Employee, Session } from "../shared/types.js";
import { notifyParentSession } from "../sessions/callbacks.js";
import { getMessages, getSession, patchSessionTransportMeta } from "../sessions/registry.js";
import { maybeEmitTalkGraph } from "../talk/graph.js";
import { logger } from "../shared/logger.js";
import { connectorReplyOptions, deliverConnectorReply } from "./connector-reply.js";
import { emitSessionSummaryBestEffort, knowledgeRelayOptions } from "../knowledge/outbox-service.js";

export interface ImplementationReceipt {
  result?: string | null;
  error?: string | null;
  preempted?: boolean;
  cost?: number;
  durationMs?: number;
}

export function ownsReview(parent: Session, run: string): boolean {
  const live = getSession(parent.id);
  return !!live && !live.executionBoundary?.cancelled && (live.status === "running" || live.status === "idle")
    && live.transportMeta?.employeeRunId === run
    && live.transportMeta?.latestRunId === parent.transportMeta?.latestRunId;
}

/** One outward publication per employee attempt. An uncertain external send
 * stays claimed across restart and requires manual reconciliation. */
export async function publishReview(sessionId: string, run: string, employee: Employee,
  receipt: ImplementationReceipt, context: ApiContext): Promise<void> {
  const session = getSession(sessionId);
  const meta = session?.transportMeta;
  if (!session || !meta || meta.employeeRunId !== run || session.executionBoundary?.cancelled
    || meta.executionPublishedRun === run || !["done", "degraded", "failed"].includes(String(meta.executionPhase))) return;
  const failed = meta.executionPhase === "failed";
  if (session.status !== (failed ? "error" : "idle")) return;
  const result = failed ? null : receipt.result ?? "";
  const messages = result && context.knowledgeSink ? getMessages(sessionId) : [];
  const accepted = messages.filter(m => m.role === "assistant" && !m.partial).at(-1);
  const error = failed ? session.lastError ?? "Review failed" : null;
  const { cost, durationMs } = receipt;
  patchSessionTransportMeta(sessionId, { executionPublishedRun: run });
  const stillCurrent = () => {
    const live = getSession(sessionId);
    return live?.transportMeta?.employeeRunId === run && live.status === session.status
      && !live.executionBoundary?.cancelled && live.transportMeta?.latestRunId === meta.latestRunId;
  };
  const deliver = async (name: string, send: () => unknown) => {
    if (!stillCurrent()) return;
    try { await send(); } catch (err) {
      logger.warn(`[mid_pair] ${name} failed for ${sessionId}/${run}: ${String(err)}`);
    }
  };
  await deliver("parent", () => notifyParentSession(session,
    { result, error, cost, durationMs }, { alwaysNotify: employee.alwaysNotify, sink: context.notificationSink }));
  if (context.connectors && (result || error)) await deliver("reply", () => deliverConnectorReply(session,
    error ? `⛔ ${error}` : result!, context.connectors, connectorReplyOptions(session, context.emit)));
  const sink = context.knowledgeSink;
  if (sink && accepted && accepted.content === result) await deliver("knowledge", () => emitSessionSummaryBestEffort({
    session, messages: messages.filter(m => m.role === "user").slice(-1).concat(accepted), sink,
    ...knowledgeRelayOptions(context.getConfig()),
  }));
  if (!stillCurrent()) return;
  context.emit("session:completed", { sessionId, employee: session.employee, title: session.title,
    employeeRunId: run, result, error, cost, durationMs });
  maybeEmitTalkGraph(sessionId, "completed", { getSession, emit: context.emit });
}
