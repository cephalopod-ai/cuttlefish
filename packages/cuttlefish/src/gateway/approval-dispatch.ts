import type { Engine, Session } from "../shared/types.js";
import type { ApiContext } from "./api/context.js";
import { dispatchWebSessionRun } from "./api/session-dispatch.js";
import { dispatchEmployeeSessionRun } from "./mid-pair-orchestrator.js";
import { scanOrg } from "./org.js";

/** Match the employee routing of ordinary follow-ups and restart replay.
 * Dispatch this decision ahead of the followers held by its own wait. */
export function dispatchApprovedTurn(session: Session, prompt: string, engine: Engine, context: ApiContext, queueItemId: string) {
  const employee = session.employee && (!session.parentSessionId || session.transportMeta?.crossRequest)
    ? scanOrg().get(session.employee) : undefined;
  if (!employee) {
    void dispatchWebSessionRun(session, prompt, engine, context.getConfig(), context, { queueItemId });
    return;
  }
  void dispatchEmployeeSessionRun(session, prompt, engine, context.getConfig(), context, employee, { queueItemId });
}
