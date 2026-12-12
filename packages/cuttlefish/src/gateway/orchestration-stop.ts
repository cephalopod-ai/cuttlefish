import { listSessions } from "../sessions/registry.js";
import type { Session } from "../shared/types.js";
import { parseLeaseTransportMeta } from "../orchestration/lease-meta.js";
import type { OrchestrationRuntime } from "../orchestration/runtime.js";
import type { ApiContext } from "./api/context.js";
import { interruptLeaseSession } from "./api/session-dispatch.js";

export function stopOrchestrationLease(
  context: ApiContext,
  runtime: OrchestrationRuntime,
  leaseId: string,
  reason: string | undefined,
) {
  const lease = runtime.listLeases().find((candidate) => candidate.leaseId === leaseId);
  if (!lease || lease.state !== "running") {
    return { body: { error: "running lease not found", leaseId }, status: lease ? 409 : 404 };
  }
  const session = findSessionByLeaseId(leaseId);
  if (!session) {
    return { body: { error: "no session is mapped to this orchestration lease", leaseId }, status: 409 };
  }
  const message = sanitizeStopReason(reason) ?? "Interrupted by orchestration lease stop";
  if (session.status !== "running") {
    try {
      const released = runtime.releaseLease(lease.leaseId, lease.coordinatorId);
      return { body: { status: "released_terminal_session", lease: released, sessionId: session.id }, status: 200 };
    } catch (err) {
      return { body: { error: err instanceof Error ? err.message : String(err), leaseId }, status: 409 };
    }
  }
  if (!interruptLeaseSession(context, session, message)) {
    return { body: { error: "mapped session engine is not interruptible", leaseId, sessionId: session.id }, status: 409 };
  }
  return { body: { status: "stop_requested", leaseId, sessionId: session.id, released: false, interruptible: true }, status: 202 };
}

function findSessionByLeaseId(leaseId: string): Session | undefined {
  return listSessions().find((session) => parseLeaseTransportMeta(session.transportMeta)?.leaseId === leaseId);
}

function sanitizeStopReason(reason: string | undefined): string | null {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  return trimmed ? trimmed.slice(0, 500) : null;
}
