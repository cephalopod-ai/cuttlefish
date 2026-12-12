import { enqueueQueueItem, getQueueItem, getSession, initDb } from "../sessions/registry.js";
import { queueDispatchAuthority } from "../sessions/execution-boundary.js";
import type { EmailMessageRecord } from "../shared/types.js";
import { persistEmailMessageWithState } from "./store.js";

/** Commit provider acceptance and replay intent together. No running status
 * is written here. A subsequent checkpoint can still retain the pending item. */
export function acceptScreenedEmail(message: EmailMessageRecord, sessionId: string, prompt: string, attachmentIds: string[]) {
  return initDb().transaction(() => {
    const key = `email:${message.inboxId}:${message.threadKey}`;
    const target = getSession(sessionId);
    if (!target || target.sessionKey !== key || target.executionBoundary?.cancelled || target.status === "waiting") {
      throw new Error("Email thread unavailable or paused. Message retained unread for retry.");
    }
    const id = `email:${message.id}`;
    const previous = getQueueItem(id);
    if (previous) {
      if (previous.sessionId !== sessionId || previous.prompt !== prompt || previous.sessionKey !== key) {
        throw new Error("Email receipt changed. Operator reconciliation required.");
      }
      return previous.id;
    }
    const authority = queueDispatchAuthority(target, prompt);
    if (!authority) throw new Error("Email session requires an execution boundary");
    authority.mail = { id: message.id, attachmentIds };
    enqueueQueueItem(sessionId, key, prompt, authority, id);
    persistEmailMessageWithState({ ...message, status: "ingested", sessionId, error: null },
      { status: "ingested", sessionId, error: null });
    return id;
  }).immediate();
}
