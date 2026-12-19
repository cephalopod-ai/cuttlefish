import { RunPermit } from "../../sessions/run-permit.js";
import fs from "node:fs";
import path from "node:path";
import { parseLeaseTransportMeta } from "../../orchestration/lease-meta.js";
import type { Lease } from "../../orchestration/types.js";
import { notifyAttachedTalkSessions } from "../../sessions/callbacks.js";
import {
  cancelQueueItem,
  cancelAllPendingQueueItems,
  deleteSession,
  getFilesByIds,
  getSession,
  getQueueItem,
  insertMessage,
  listChildSessions,
  listPendingQueueItems,
  listAllPendingQueueItems,
  listSessions,
  patchSessionTransportMeta,
  retainQueueItemPending,
  updateSession,
  type QueueItem,
} from "../../sessions/registry.js";
import { FILES_DIR } from "../../shared/paths.js";
import { logger } from "../../shared/logger.js";
import { isInterruptibleEngine, type ArchiveKind, type Employee, type Engine, type CuttlefishConfig, type Session } from "../../shared/types.js";
import { maybeEmitTalkGraph } from "../../talk/graph.js";
import { acknowledgeConsumedReports, queueParentReport } from "../../sessions/report-queue.js";
import { markEmailMessageRunFailed } from "../../email/store.js";
import { runWebSession } from "../run-web-session.js";
import { isGatewayShuttingDown } from "../shutdown-state.js";
import type { ApiContext } from "./context.js";
import { expireOperatorDelegationForPrompt } from "../../sessions/operator-delegation.js";
import { admitSessionDispatch } from "../session-dispatch-authorization.js";
import { queuedSessionResourceOptions } from "../session-resources.js";
import { cancelSessionExecutionBoundary, queueDispatchAuthority } from "../../sessions/execution-boundary.js";
import type { QueueDispatchAuthority } from "@cuttlefish/contracts";

/** Stop the session in its primary and terminal-view engines. Engines that cannot be interrupted are not counted. */
export function killSessionEngines(context: ApiContext, session: Session, reason: string): { interruptible: number; killed: number } {
  const engines = new Set<Engine>();
  const primary = context.sessionManager.getEngine(session.engine);
  const pty = context.ptyViewEngines?.[session.engine];
  if (primary) engines.add(primary);
  if (pty) engines.add(pty);

  let interruptible = 0;
  let killed = 0;
  for (const engine of engines) {
    if (!isInterruptibleEngine(engine)) continue;
    interruptible++;
    engine.kill(session.id, reason);
    killed++;
  }
  return { interruptible, killed };
}

/**
 * Stop a leased session, revoke its execution boundary and cancel its pending queue.
 * Returns false, changing nothing, if no engine could be interrupted.
 */
export function interruptLeaseSession(context: ApiContext, session: Session, reason: string): boolean {
  const stopped = killSessionEngines(context, session, reason);
  if (!stopped.killed) return false;
  const key = session.sessionKey || session.sourceRef || session.id;
  updateSession(session.id, {
    executionBoundary: cancelSessionExecutionBoundary(session),
    status: "interrupted", lastActivity: new Date().toISOString(), lastError: reason,
  });
  context.sessionManager.getQueue().clearQueue(key);
  cancelAllPendingQueueItems(key);
  context.emit("session:interrupted", { sessionId: session.id, reason });
  context.emit("session:updated", { sessionId: session.id });
  return true;
}

export interface ExpiredLeaseSessionInterruptResult {
  leaseId: string;
  sessionId: string | null;
  status: "interrupted" | "unmapped" | "not_running" | "not_interruptible";
  interruptible: boolean;
}

/** Interrupt the running session behind each expired lease and report one result per lease. */
export function interruptExpiredOrchestrationLeaseSessions(
  context: ApiContext,
  leases: Lease[],
  reason = "Interrupted: orchestration lease expired",
): ExpiredLeaseSessionInterruptResult[] {
  const sessions = listSessions();
  return leases.map((lease) => {
    const session = sessions.find((candidate) => parseLeaseTransportMeta(candidate.transportMeta)?.leaseId === lease.leaseId);
    if (!session) {
      return { leaseId: lease.leaseId, sessionId: null, status: "unmapped", interruptible: false };
    }
    if (session.status !== "running") {
      return { leaseId: lease.leaseId, sessionId: session.id, status: "not_running", interruptible: false };
    }
    if (!interruptLeaseSession(context, session, reason)) {
      return { leaseId: lease.leaseId, sessionId: session.id, status: "not_interruptible", interruptible: false };
    }
    return { leaseId: lease.leaseId, sessionId: session.id, status: "interrupted", interruptible: true };
  });
}

const ARCHIVE_KINDS = new Set<ArchiveKind>(["room", "scheduled", "chat"]);

/** Type guard for archive kinds received from a request. */
export function isArchiveKind(value: unknown): value is ArchiveKind {
  return typeof value === "string" && ARCHIVE_KINDS.has(value as ArchiveKind);
}

/** Stop a session and permanently delete it. Returns false if it no longer existed. */
export function teardownAndDeleteSession(context: ApiContext, session: Session, reason: string): boolean {
  killSessionEngines(context, session, reason);
  context.sessionManager.getQueue().clearQueue(session.sessionKey || session.sourceRef || session.id);
  maybeEmitTalkGraph(session.id, "removed", { getSession, emit: context.emit });
  const deleted = deleteSession(session.id);
  if (deleted) context.emit("session:deleted", { sessionId: session.id });
  return deleted;
}

// Mid_pair reviewer bypass fix: queue-replay and notification dispatch below
// previously called dispatchWebSessionRun directly, skipping the mid_pair
// orchestrator (only a session's first dispatch, at creation, went through
// it). `mid-pair-orchestrator.ts` statically imports dispatchWebSessionRun
// from this file, so a static back-import would be circular — use the
// codebase's established lazy-import pattern instead (same as this file's
// callers use for org.js).
async function resolveDispatchEmployeeForSession(
  session: Session,
  registry?: Map<string, Employee>,
): Promise<Employee | undefined> {
  if (!session.employee || (session.parentSessionId && !session.transportMeta?.crossRequest)) return undefined;
  const orgRegistry = registry ?? (await importScanOrg()).scanOrg();
  return orgRegistry.get(session.employee);
}

function importScanOrg() {
  return import("../org.js");
}

function importDispatchEmployeeSessionRun() {
  return import("../mid-pair-orchestrator.js");
}

/** Only web sessions and items with recorded gateway provenance may be replayed, and never while the session waits. */
function canReplay(session: Session, item: QueueItem): boolean {
  const key = session.sessionKey || session.sourceRef || session.id;
  return key === item.sessionKey && session.status !== "waiting"
    && (session.source === "web" || !!item.dispatchAuthority?.sourceSessionId || !!item.dispatchAuthority?.decision
      || !!item.dispatchAuthority?.mail || /^(callback|turn|checkpoint|fallback):/.test(item.id));
}

function resourceOptions(session: Session, item: QueueItem) {
  const mail = item.dispatchAuthority?.mail;
  if (!mail) return queuedSessionResourceOptions(session);
  const attachments = resolveAttachmentPaths(mail.attachmentIds);
  if (attachments.length !== mail.attachmentIds.length) throw new Error("Queued email attachment is unavailable");
  return { attachments };
}

function failUnavailableQueueEngine(session: Session, item: QueueItem): void {
  const lastError = `Engine "${session.engine}" not available`;
  if (!cancelQueueItem(item.id)) return;
  updateSession(session.id, { status: "error", lastActivity: new Date().toISOString(), lastError });
  if (item.dispatchAuthority?.mail) markEmailMessageRunFailed(item.dispatchAuthority.mail.id, lastError);
}

/**
 * Replay unclaimed items after a restart when `sessions.autoResumeOnBoot` is on.
 * Items that were running stay quarantined and are not repeated.
 */
export async function resumePendingWebQueueItems(context: ApiContext): Promise<void> {
  if (context.getConfig().sessions?.autoResumeOnBoot !== true) return;

  const pending = listAllPendingQueueItems();
  if (pending.length === 0) return;

  // Memoize once for the whole boot-time replay rather than per item —
  // scanOrg() reads every org YAML from disk.
  const [{ scanOrg }, { dispatchEmployeeSessionRun }] = await Promise.all([
    importScanOrg(),
    importDispatchEmployeeSessionRun(),
  ]);
  const registry = scanOrg();

  let resumed = 0;
  for (const item of pending) {
    const existingSession = getSession(item.sessionId);
    if (!existingSession) {
      cancelQueueItem(item.id);
      continue;
    }
    let session = existingSession;
    if (!canReplay(session, item)) continue;
    session = maybeRevertEngineOverride(session);
    if (context.sessionManager.getQueue().isPaused(item.sessionKey)) continue;

    const config = context.getConfig();
    const engine = context.sessionManager.getEngine(session.engine);
    if (!engine) {
      failUnavailableQueueEngine(session, item);
      continue;
    }

    updateSession(session.id, { status: "running", lastActivity: new Date().toISOString(), lastError: null });
    const employee = await resolveDispatchEmployeeForSession(session, registry);
    dispatchEmployeeSessionRun(session, item.prompt, engine, config, context, employee, { queueItemId: item.id, ...queuedSessionResourceOptions(session) });
    resumed++;
  }

  if (resumed > 0) {
    logger.info(`Re-dispatched ${resumed} pending web queue item(s) after gateway restart`);
  }
}

/**
 * Dispatch the head of one queue, unless it is paused or already scheduled.
 * Returns the number dispatched, 0 or 1.
 */
export async function redispatchPendingWebQueueItemsForSessionKey(
  context: ApiContext,
  sessionKey: string,
): Promise<number> {
  // Work started now would outlive the engines' shutdown. It stays pending.
  if (!sessionKey || isGatewayShuttingDown() || context.sessionManager.getQueue().isPaused(sessionKey)) return 0;
  if (queueHasScheduled(context, sessionKey)) return 0;

  const pending = listPendingQueueItems(sessionKey);
  if (pending.length === 0) return 0;

  return (await dispatchPendingQueueItem(context, pending[0])) ? 1 : 0;
}

/** Name used by in-module and checkpoint callers for {@link redispatchPendingWebQueueItemsForSessionKey}. */
export function dispatchPendingWebQueueHeadForSessionKey(
  context: ApiContext,
  sessionKey: string,
): Promise<number> {
  return redispatchPendingWebQueueItemsForSessionKey(context, sessionKey);
}

function queueHasScheduled(context: ApiContext, sessionKey: string): boolean {
  const queue = context.sessionManager.getQueue();
  return typeof queue.hasScheduled === "function"
    ? queue.hasScheduled(sessionKey)
    : queue.isRunning(sessionKey);
}

async function dispatchPendingQueueItem(context: ApiContext, item: QueueItem): Promise<boolean> {
  const existingSession = getSession(item.sessionId);
  if (!existingSession) {
    cancelQueueItem(item.id);
    return false;
  }
  let session = existingSession;
  if (!canReplay(session, item)) return false;
  session = maybeRevertEngineOverride(session);

  const config = context.getConfig();
  const engine = context.sessionManager.getEngine(session.engine);
  if (!engine) {
    failUnavailableQueueEngine(session, item);
    return false;
  }

  updateSession(session.id, { status: "running", lastActivity: new Date().toISOString(), lastError: null });
  const [employee, { dispatchEmployeeSessionRun }] = await Promise.all([
    resolveDispatchEmployeeForSession(session),
    importDispatchEmployeeSessionRun(),
  ]);
  dispatchEmployeeSessionRun(session, item.prompt, engine, config, context, employee, { queueItemId: item.id, ...queuedSessionResourceOptions(session) });
  return true;
}

/**
 * Return a session to its original engine once a temporary override has expired.
 * Otherwise returns the session unchanged.
 */
export function maybeRevertEngineOverride(session: Session): Session {
  const meta = (session.transportMeta || {}) as Record<string, unknown>;
  const override = meta["engineOverride"] as Record<string, unknown> | undefined;
  if (!override) return session;

  const originalEngine = typeof override.originalEngine === "string" ? override.originalEngine : null;
  const originalEngineSessionId = typeof override.originalEngineSessionId === "string"
    ? override.originalEngineSessionId
    : null;
  const syncSince = typeof override.syncSince === "string" ? override.syncSince : null;
  const untilIso = typeof override.until === "string" ? override.until : null;
  if (!originalEngine || !untilIso) return session;

  const until = new Date(untilIso);
  if (Number.isNaN(until.getTime())) return session;
  if (until.getTime() > Date.now()) return session;

  const engineSessionsRaw = meta["engineSessions"];
  const engineSessions = (engineSessionsRaw && typeof engineSessionsRaw === "object" && !Array.isArray(engineSessionsRaw))
    ? { ...(engineSessionsRaw as Record<string, unknown>) }
    : {};

  if (session.engine && session.engineSessionId) {
    engineSessions[String(session.engine)] = session.engineSessionId;
  }

  const restoredSessionId = originalEngineSessionId
    ?? (typeof engineSessions[originalEngine] === "string" ? (engineSessions[originalEngine] as string) : null);

  const nextMeta = { ...meta, engineSessions } as Record<string, unknown>;
  if (originalEngine === "claude" && syncSince && session.engine !== "claude") {
    nextMeta["claudeSyncSince"] = syncSince;
  }
  delete (nextMeta as Record<string, unknown>)["engineOverride"];
  return updateSession(session.id, {
    engine: originalEngine,
    // Overrides saved before originalModel was recorded carry no model to restore.
    ...(typeof override.originalModel === "string" || override.originalModel === null ? { model: override.originalModel } : {}),
    engineSessionId: restoredSessionId,
    transportMeta: nextMeta as any,
    lastError: null,
  }) ?? session;
}

/**
 * Queue a turn and run it when the session and global capacity allow.
 *
 * Admission is checked again at the head of the queue. The promise resolves when the
 * turn settles; failures are recorded on the session and do not reject. Each settled
 * queue item starts the next pending one.
 */
export function dispatchWebSessionRun(
  session: Session,
  prompt: string,
  engine: Engine,
  config: CuttlefishConfig,
  context: ApiContext,
  opts?: { delayMs?: number; queueItemId?: string; attachments?: string[]; resourceContext?: string | null; dispatchAuthority?: QueueDispatchAuthority | null;
    turnContext?: ApiContext;
    beforeTurn?: (current: Session) => Session | undefined;
    afterTurn?: () => Promise<void>;
    eligible?: () => boolean;
  },
): Promise<void> {
  const item = opts?.queueItemId ? getQueueItem(opts.queueItemId) : undefined;
  const authority = item?.dispatchAuthority ?? opts?.dispatchAuthority ?? queueDispatchAuthority(session, prompt);
  let consumed = false;
  const observer = item?.dispatchAuthority?.reports?.length && !opts?.turnContext
    ? { ...context, emit(event: string, payload: unknown) {
        const p = payload as { sessionId?: string; error?: string; preempted?: boolean };
        if (event === "session:completed" && p?.sessionId === session.id && !p.error && !p.preempted) consumed = true;
        context.emit(event, payload);
      } } : opts?.turnContext ?? context;
  const run = async () => {
    const sessionKey = session.sessionKey || session.sourceRef;
    try {
      await context.sessionManager.getQueue().enqueue(sessionKey, async () => {
        // Acquire global capacity only after this session reaches the head of
        // its serialization queue. Same-session followers must not consume
        // permits while they are still ineligible to execute.
        const runPermit = context.runSemaphore
          ? new RunPermit(session.id, context.runSemaphore, () => context.getConfig())
          : undefined;
        if (runPermit) await runPermit.acquire();
        try {
          const current = getSession(session.id);
          const currentEngine = current && (context.ptyViewEngines?.[current.engine] === engine ? engine : context.sessionManager.getEngine(current.engine));
          if (!current || opts?.eligible?.() === false) return;
          if (isGatewayShuttingDown()) {
            // Claimed just before shutdown began, but no engine has seen it.
            if (opts?.queueItemId) retainQueueItemPending(opts.queueItemId);
            return;
          }
          if (!admitSessionDispatch(current, prompt, currentEngine ?? engine, context, { queueItemId: opts?.queueItemId, authority })) {
            const mail = item?.dispatchAuthority?.mail;
            if (item && mail && getQueueItem(item.id)?.status === "denied") {
              markEmailMessageRunFailed(mail.id, getSession(session.id)?.lastError ?? "Dispatch denied");
            }
            return;
          }
          const turn = opts?.beforeTurn ? opts.beforeTurn(current) : session;
          if (!turn) return;
          context.emit("session:started", { sessionId: session.id });
          if (opts?.queueItemId) context.emit("queue:updated", { sessionId: session.id, sessionKey });
          const mail = item?.dispatchAuthority?.mail;
          const resources = mail && item ? resourceOptions(turn, item) : opts;
          await runWebSession(turn, prompt, engine, config, runPermit ? { ...observer, runPermit } : observer, resources?.attachments, opts?.resourceContext, { queueItemId: opts?.queueItemId, authority });
        } finally {
          runPermit?.release();
        }
        // Retain queue ownership while child roles use the released global permit.
        await opts?.afterTurn?.();
        const live = getSession(session.id);
        if (item && live && (consumed || (opts?.afterTurn && live.transportMeta?.executionPublishedRun
          && live.transportMeta.executionPublishedRun === live.transportMeta.employeeRunId))) acknowledgeConsumedReports(item, live);
        if (item?.dispatchAuthority?.mail && live?.status === "error") {
          markEmailMessageRunFailed(item.dispatchAuthority.mail.id, live.lastError ?? "agent run failed");
        }
      }, opts?.queueItemId);
    } finally {
      const latest = getSession(session.id);
      const retained = opts?.queueItemId && getQueueItem(opts.queueItemId)?.status === "pending";
      const expiredGrant = latest && !retained ? expireOperatorDelegationForPrompt(latest, prompt, new Date().toISOString(), authority?.delegationId) : null;
      if (expiredGrant) {
        patchSessionTransportMeta(session.id, { operatorDelegation: expiredGrant as any });
        context.emit("session:updated", { sessionId: session.id });
      }
      if (opts?.queueItemId) context.emit("queue:updated", { sessionId: session.id, sessionKey });
      // Checkpoint resumes have no queue item, but must release retained followups too.
      if (opts?.queueItemId || listPendingQueueItems(sessionKey).length > 0) {
        // Not awaited: the next item is its own turn. Its failure must not be lost
        // as an unhandled rejection, which marks the whole gateway unhealthy.
        void dispatchPendingWebQueueHeadForSessionKey(context, sessionKey).catch((err) => {
          logger.error(`Could not start the next queued turn for ${sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
  };

  const launch = () => {
    return run().catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error(`Web session ${session.id} dispatch error: ${errMsg}`);
      if (item?.dispatchAuthority?.mail) markEmailMessageRunFailed(item.dispatchAuthority.mail.id, errMsg);
      const live = getSession(session.id);
      if (!live || live.executionBoundary?.cancelled || live.status === "waiting" || opts?.eligible?.() === false) return;
      const erroredOnDispatch = updateSession(session.id, {
        status: "error",
        lastActivity: new Date().toISOString(),
        lastError: errMsg,
      });
      context.emit("session:completed", {
        sessionId: session.id,
        result: null,
        error: errMsg,
      });
      if (erroredOnDispatch) notifyAttachedTalkSessions(erroredOnDispatch, { error: errMsg }, { sink: context.notificationSink });
      maybeEmitTalkGraph(session.id, "completed", { getSession, emit: context.emit });
    });
  };

  if (opts?.delayMs && opts.delayMs > 0) {
    return new Promise((resolve) => {
      setTimeout(() => resolve(launch()), opts.delayMs);
    });
  }
  return launch();
}

/**
 * Deliver a notification to a session as a durable queue item.
 *
 * Stale or cancelled child reports are dropped, except that a reminder throws so its
 * caller can record the failure. If the session is busy or waiting, the item stays
 * queued for a later drain.
 */
export async function dispatchSessionNotification(
  sessionId: string,
  message: string,
  displayMessage: string | undefined,
  context: ApiContext,
  opts?: { sourceChildSessionId?: string; sourceRunId?: string; bypassManagerDelegationBarrier?: boolean },
): Promise<void> {
  const existingSession = getSession(sessionId);
  if (!existingSession || existingSession.executionBoundary?.cancelled) {
    if (opts?.bypassManagerDelegationBarrier) throw new Error("Reminder parent unavailable");
    return;
  }
  let session = maybeRevertEngineOverride(existingSession);
  const engine = context.sessionManager.getEngine(session.engine);
  if (!engine) throw new Error(`Engine "${session.engine}" not available`);

  const sourceChild = opts?.sourceChildSessionId ? getSession(opts.sourceChildSessionId) : undefined;
  if (opts?.sourceChildSessionId && (!sourceChild || sourceChild.parentSessionId !== session.id || sourceChild.executionBoundary?.cancelled
    || (typeof sourceChild.transportMeta?.latestRunId === "string" && sourceChild.transportMeta.latestRunId !== opts.sourceRunId))) {
    if (opts?.bypassManagerDelegationBarrier) throw new Error("Reminder no longer matches child");
    return;
  }

  const banner = displayMessage && displayMessage.trim() ? displayMessage : message;
  insertMessage(session.id, "notification", banner);
  context.emit("session:notification", { sessionId: session.id, message: banner });
  const report = queueParentReport(session, message, sourceChild, opts?.bypassManagerDelegationBarrier);
  if (!report.id) return;
  const queueItemId = report.id;
  context.sessionManager.getQueue().clearCancelled(session.sessionKey || session.sourceRef || session.id);
  const [employee, { dispatchEmployeeSessionRun }] = await Promise.all([
    resolveDispatchEmployeeForSession(session),
    importDispatchEmployeeSessionRun(),
  ]);
  // A checkpoint may open while these dependencies load, or during an already
  // scheduled turn. Keep the callback durable until that turn's fresh drain.
  session = getSession(session.id) ?? session;
  const sessionKey = session.sessionKey || session.sourceRef || session.id;
  const queue = context.sessionManager.getQueue();
  const scheduled = typeof queue.hasScheduled === "function" ? queue.hasScheduled(sessionKey)
    : typeof queue.isRunning === "function" && queue.isRunning(sessionKey);
  if (session.status === "waiting" || scheduled || listPendingQueueItems(sessionKey)[0]?.id !== queueItemId) {
    context.emit("queue:updated", { sessionId: session.id, sessionKey });
    if (!scheduled && session.status !== "waiting") await dispatchPendingWebQueueHeadForSessionKey(context, sessionKey);
    return;
  }
  dispatchEmployeeSessionRun(session, message, engine, context.getConfig(), context, employee, { queueItemId });
}

/** Resolve an array of file IDs to local filesystem paths for engine consumption. */
export function resolveAttachmentPaths(fileIds: unknown): string[] {
  if (!Array.isArray(fileIds)) return [];
  const ids = fileIds.filter((id): id is string => typeof id === "string" && !!id.trim());
  const byId = new Map(getFilesByIds(ids).map((meta) => [meta.id, meta]));
  const paths: string[] = [];
  for (const id of ids) {
    const meta = byId.get(id);
    if (!meta) {
      logger.warn(`Attachment file not found: ${id}`);
      continue;
    }
    const filePath = path.join(FILES_DIR, meta.id, meta.filename);
    if (fs.existsSync(filePath)) {
      paths.push(filePath);
    } else if (meta.path && fs.existsSync(meta.path)) {
      paths.push(meta.path);
    } else {
      logger.warn(`Attachment file missing on disk: ${id} (${meta.filename})`);
    }
  }
  return paths;
}
