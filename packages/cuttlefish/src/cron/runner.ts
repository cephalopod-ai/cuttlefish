import crypto from "node:crypto";
import type { CronJob, Connector, CronRunEntry, CuttlefishConfig } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { appendRunLog } from "./jobs.js";
import { scanOrg, findEmployee, isActiveEmployee } from "../gateway/org.js";
import { CronConnector } from "../connectors/cron/index.js";
import type { SessionManager } from "../sessions/manager.js";
import { getSession } from "../sessions/registry.js";
import { portalEmployeeSlug } from "../shared/portal-slug.js";

export async function runCronJob(
  job: CronJob,
  sessionManager: SessionManager,
  config: CuttlefishConfig,
  connectors: Map<string, Connector>,
  opts: {
    runId?: string;
    trigger?: CronRunEntry["trigger"];
    sessionKey?: string;
    /** False after an external watchdog has already persisted the terminal outcome. */
    shouldRecordTerminal?: () => boolean;
    runSignal?: AbortSignal;
    onTerminalRecorded?: () => void;
  } = {},
): Promise<CronRunEntry> {
  const startTime = Date.now();
  const runId = opts.runId ?? crypto.randomUUID();
  const trigger = opts.trigger ?? "scheduled";
  logger.info(`Cron job "${job.name}" (${job.id}) starting`);

  const delivery = job.delivery || config.cron?.defaultDelivery;
  const cooSlug = portalEmployeeSlug(config.portal?.portalName);
  if (delivery && job.employee && job.employee !== cooSlug) {
    logger.debug(
      `Cron job "${job.name}" targets employee "${job.employee}" directly (skipping COO delegation).`,
    );
  }

  const connector = new CronConnector(connectors, delivery);
  const startedAt = new Date().toISOString();
  // Prefer the caller's sessionKey (scheduler.ts generates one up front so its
  // watchdog can look up and kill this run's session if it wedges) over minting
  // a fresh one, so both sides agree on the same key.
  const sessionKey = opts.sessionKey ?? `cron:${job.id}:${Date.now()}`;
  appendRunLog(job.id, {
    runId,
    timestamp: startedAt,
    startedAt,
    sessionKey,
    status: "running",
    trigger,
    error: null,
    resultPreview: null,
  });

  let recorded: CronRunEntry | undefined;
  try {
    // Org scanning lives inside the try: org/ hot-reloads, and a malformed YAML
    // mid-edit must surface as a logged job failure, not an unhandled rejection.
    let employee;
    if (job.employee) {
      const orgRegistry = scanOrg();
      employee = findEmployee(job.employee, orgRegistry);
      if (!employee || !isActiveEmployee(employee)) throw new Error(`Scheduled employee "${job.employee}" is missing or inactive`);
    }

    const engine = job.engine || employee?.engine || config.engines.default;
    // A model id belongs to one engine: an employee's model applies only on that
    // employee's engine, and the configured default is the resolved engine's own.
    const engineDefaults = config.engines as unknown as Record<string, { model?: string } | undefined>;
    const model = job.model
      || (employee?.engine === engine ? employee?.model : undefined)
      || engineDefaults[engine]?.model;

    const routeResult = await sessionManager.route(
      {
        connector: connector.name,
        source: "cron",
        sessionKey,
        replyContext: {
          channel: delivery?.channel || job.id,
          messageTs: null,
          cronJobId: job.id,
          cronJobName: job.name,
          deliveryConnector: delivery?.connector ?? null,
        },
        messageId: undefined,
        channel: delivery?.channel || job.id,
        thread: undefined,
        user: "system",
        userId: "system",
        text: job.prompt,
        attachments: [],
        raw: { jobId: job.id, trigger: "cron" },
        transportMeta: {
          cronJobId: job.id,
          cronJobName: job.name,
          deliveryConnector: delivery?.connector ?? null,
          deliveryChannel: delivery?.channel ?? null,
        },
      },
      connector,
      {
        ingressOrigin: "scheduler",
        runSignal: opts.runSignal,
        employee,
        engine,
        model,
        title: job.name,
      },
    );

    const durationMs = Date.now() - startTime;
    const finishedAt = new Date().toISOString();
    // Derive true status from the session's terminal state — route() resolving
    // does not mean the turn succeeded; engine errors are recorded on the session.
    const finalSessionId = routeResult?.sessionId ?? null;
    const finalSession = finalSessionId ? getSession(finalSessionId) : undefined;
    // Absence of an error is not completion: checkpoints and missing sessions
    // must not become successful cron history or suppress failure alerts.
    let completionError: string | null = null;
    if (!finalSession) completionError = "Cron run did not produce a completed session";
    else if (finalSession.lastError) completionError = finalSession.lastError;
    else if (finalSession.status !== "idle") {
      completionError = finalSession.status === "error"
        ? "session ended in error" : `Session did not complete (status: ${finalSession.status})`;
    }
    const sessionFailed = completionError !== null;
    const finalEntry: CronRunEntry = {
      runId,
      timestamp: finishedAt,
      startedAt,
      finishedAt,
      sessionKey,
      sessionId: finalSessionId,
      status: sessionFailed ? "error" : "success",
      trigger,
      durationMs,
      error: completionError,
      resultPreview: null,
    };
    if (opts.shouldRecordTerminal?.() === false) {
      logger.warn(`Cron job "${job.name}" settled after its terminal outcome was already recorded; ignoring late ${finalEntry.status}`);
      return finalEntry;
    }
    appendRunLog(job.id, finalEntry);
    recorded = finalEntry;
    opts.onTerminalRecorded?.();
    if (sessionFailed) {
      logger.error(`Cron job "${job.name}" failed (session error) in ${durationMs}ms: ${finalEntry.error}`);
    } else {
      logger.info(`Cron job "${job.name}" completed in ${durationMs}ms`);
    }

    const alertConnector = config.cron?.alertConnector;
    const alertChannel = config.cron?.alertChannel;
    // Send failure alert if session ended in error
    if (sessionFailed && alertConnector && alertChannel) {
      const alertTarget = connectors.get(alertConnector);
      if (alertTarget) {
        await alertTarget.sendMessage(
          { channel: alertChannel },
          `Cron job "${job.name}" failed (session error):\n${String(finalEntry.error).slice(0, 500)}`,
        ).catch((alertErr) => {
          logger.error(`Failed to send cron failure alert: ${alertErr instanceof Error ? alertErr.message : alertErr}`);
        });
      }
    }
    // Latency alert: warn if job exceeded threshold
    const thresholdMs = config.cron?.alertThresholdMs;
    if (thresholdMs && durationMs > thresholdMs) {
      if (alertConnector && alertChannel) {
        const alertTarget = connectors.get(alertConnector);
        if (alertTarget) {
          const mins = (durationMs / 60_000).toFixed(1);
          const threshMins = (thresholdMs / 60_000).toFixed(1);
          await alertTarget.sendMessage(
            { channel: alertChannel },
            `Cron latency alert: "${job.name}" (${job.id}) exceeded threshold — took ${mins}min (threshold: ${threshMins}min). Session: ${finalSessionId ?? "unknown"}`,
          ).catch((alertErr) => {
            logger.error(`Failed to send latency alert: ${alertErr instanceof Error ? alertErr.message : alertErr}`);
          });
        }
      }
    }
    return finalEntry;
  } catch (err) {
    if (recorded) {
      logger.warn(`Cron job "${job.name}" alert failed after terminal record: ${String(err)}`);
      return recorded;
    }
    const message = err instanceof Error ? err.message : String(err);
    const finishedAt = new Date().toISOString();
    const finalEntry: CronRunEntry = {
      runId,
      timestamp: finishedAt,
      startedAt,
      finishedAt,
      sessionKey,
      status: "error",
      trigger,
      durationMs: Date.now() - startTime,
      error: message,
      resultPreview: null,
    };
    if (opts.shouldRecordTerminal?.() === false) {
      logger.warn(`Cron job "${job.name}" failed after its terminal outcome was already recorded; ignoring late error`);
      return finalEntry;
    }
    appendRunLog(job.id, finalEntry);
    recorded = finalEntry;
    opts.onTerminalRecorded?.();
    logger.error(`Cron job "${job.name}" failed: ${message}`);

    // Send alert if configured
    const alertConnector = config.cron?.alertConnector;
    const alertChannel = config.cron?.alertChannel;
    if (alertConnector && alertChannel) {
      const alertTarget = connectors.get(alertConnector);
      if (alertTarget) {
        await alertTarget.sendMessage(
          { channel: alertChannel },
          `⚠️ Cron job "${job.name}" failed:\n${message.slice(0, 500)}`,
        ).catch((alertErr) => {
          logger.error(`Failed to send cron alert: ${alertErr instanceof Error ? alertErr.message : alertErr}`);
        });
      }
    }
    return finalEntry;
  }
}
