import { renderHandoff } from "./handoff.js";
import fs from "node:fs";
import path from "node:path";
import { TMP_DIR } from "../shared/paths.js";
import { RunPermit } from "./run-permit.js";
import type { Semaphore } from "../shared/async-lock.js";
import type {
  Connector,
  Employee,
  Engine,
  IncomingMessage,
  KnowledgeSink,
  CuttlefishConfig,
  Session,
  Target,
} from "../shared/types.js";
import { isInterruptibleEngine } from "../shared/types.js";
import {
  beginSessionRun,
  getSession,
  getSessionBySessionKey,
  getMessages,
  insertMessage,
  patchSessionTransportMeta,
  updateSession,
} from "./registry.js";
import { notifyConnectorNotification, notifyParentSession, notifyRateLimited, notifyRateLimitResumed } from "./callbacks.js";
import type { SessionNotificationSink } from "./notification-sink.js";
import { buildContext } from "./context.js";
import { buildContextPacket, contextManagerMode, isContextManagedHistoryEngine, logContextPacketMetadata } from "./context-manager/index.js";
import { SessionQueue } from "./queue.js";
import { resolveSessionWorkspace } from "./session-workspace.js";
import { logger } from "../shared/logger.js";
import { redactText } from "../shared/redact.js";
import { resolveEffort } from "../shared/effort.js";
import { resolveEngineInvocation } from "../shared/engine-arg-resolver.js";
import { effortLevelsForModel, engineAvailable, isKnownEngine, engineUnavailableMessage } from "../shared/models.js";
import { detectRateLimit, isDeadSessionError } from "../shared/rateLimit.js";
import { getClaudeExpectedResetAt, isLikelyNearClaudeUsageLimit } from "../shared/usageAwareness.js";
import { runSessionEngine } from "./turn-limits.js";
import { markTranscriptSyncedThrough } from "../gateway/external-turns.js";
import { requiresResolvedMcp, resolveMcpServers, writeMcpConfigFile, cleanupMcpConfigFile } from "../mcp/resolver.js";
import {
  handleRateLimit,
  rateLimitFallbackNotice,
  rateLimitSummary,
  rateLimitTimeoutError,
  rateLimitWaitingNotice,
} from "./rate-limit-handler.js";
import { finalizeManagedSessionTurn, mergeTransportMeta } from "./manager-helpers.js";
import { isUntrustedSource, wrapUntrustedMessage } from "./untrusted-input.js";
import { handleSessionCommand, resetSession } from "./session-commands.js";
import { createScopedSessionToken } from "../gateway/auth.js";
import type { ContentScreeningResult } from "../shared/types.js";
import { SessionDispatcher, type RouteOptions } from "./session-dispatcher.js";
import { queueDispatchAuthority } from "./execution-boundary.js";
import { currentSessionAttempt, sessionDispatchDenial } from "../gateway/session-dispatch-authorization.js";
import { isHumanCheckpointPaused } from "./human-checkpoint-state.js";
import { isGatewayShuttingDown } from "../gateway/shutdown-state.js";
export { mergeTransportMeta } from "./manager-helpers.js";
export type { RouteOptions } from "./session-dispatcher.js";

type UntrustedContentGateResult =
  | { action: "allow"; prompt: string; screening: ContentScreeningResult }
  | { action: "checkpoint"; prompt: string; screening: ContentScreeningResult; notification: string };

type UntrustedAttachmentGateResult =
  | { action: "allow"; attachments: string[]; resourceContext: string | null }
  | { action: "checkpoint"; notification: string };

/**
 * Deliver a user-facing reply, swallowing the connector error so it can't crash
 * the session — but LOG the failure instead of dropping it silently. The reply
 * content is already persisted to the session transcript, so the web UI still
 * shows it; this surfaces the lost connector (e.g. Slack) delivery for operators.
 * Use only for replyMessage (actual content), not cosmetic reactions/typing.
 */
function replyMessageLogged(
  connector: Connector,
  target: Target,
  text: string,
  sessionId: string,
): Promise<unknown> {
  return Promise.resolve(connector.replyMessage(target, redactText(text))).catch((err) => {
    logger.warn(
      `Session ${sessionId}: connector ${connector.name ?? "?"} failed to deliver a reply (persisted to transcript): ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

export class SessionManager {
  private config: CuttlefishConfig;
  private engines: Map<string, Engine>;
  private connectorNames: string[];
  private queue = new SessionQueue();
  private connectorProvider: () => Map<string, Connector> = () => new Map();
  private notificationSink: SessionNotificationSink | undefined;
  private knowledgeSink: KnowledgeSink | undefined;
  private apiToken: string | undefined;
  private untrustedContentGate?: (input: {
    session: Session;
    text: string;
    user: string;
    employee?: Employee;
  }) => Promise<UntrustedContentGateResult>;
  private untrustedAttachmentGate?: (input: {
    session: Session;
    attachments: string[];
    employee?: Employee;
  }) => Promise<UntrustedAttachmentGateResult>;

  constructor(
    config: CuttlefishConfig,
    engines: Map<string, Engine>,
    connectorNames: string[] = [],
    apiToken?: string,
    private readonly runSemaphore?: Semaphore,
  ) {
    this.config = config;
    this.engines = engines;
    this.connectorNames = connectorNames;
    this.apiToken = apiToken;
  }
  setConnectorProvider(provider: () => Map<string, Connector>): void {
    this.connectorProvider = provider;
  }
  setConfig(config: CuttlefishConfig): void {
    this.config = config;
    this.runSemaphore?.setLimit(config.sessions?.maxConcurrentRuns);
  }
  setConnectorNames(connectorNames: string[]): void {
    this.connectorNames = [...new Set(connectorNames)];
  }
  setNotificationSink(sink: SessionNotificationSink): void {
    this.notificationSink = sink;
  }
  setKnowledgeSink(sink: KnowledgeSink | undefined): void {
    this.knowledgeSink = sink;
  }
  setUntrustedContentGate(
    gate: (input: { session: Session; text: string; user: string; employee?: Employee }) => Promise<UntrustedContentGateResult>,
  ): void {
    this.untrustedContentGate = gate;
  }
  setUntrustedAttachmentGate(
    gate: (input: { session: Session; attachments: string[]; employee?: Employee }) => Promise<UntrustedAttachmentGateResult>,
  ): void {
    this.untrustedAttachmentGate = gate;
  }
  getEngine(name: string): Engine | undefined {
    return this.engines.get(name);
  }
  getEngines(): Map<string, Engine> {
    return this.engines;
  }
  getQueue(): SessionQueue {
    return this.queue;
  }

  private onConnectorSettled?: (key: string) => Promise<unknown>;

  setConnectorDrain(drain: (key: string) => Promise<unknown>): void {
    this.onConnectorSettled = drain;
  }

  async route(msg: IncomingMessage, connector: Connector, opts: RouteOptions = {}): Promise<{ sessionId: string } | void> {
    try {
      return await this.routeIncoming(msg, connector, opts);
    } finally {
      // The route owns temporary downloads even when the dispatcher rejects
      // the message before it can queue a turn. Never remove caller files.
      for (const { localPath } of msg.attachments) {
        if (!localPath || path.dirname(path.resolve(localPath)) !== path.resolve(TMP_DIR)) continue;
        try {
          fs.rmSync(localPath, { force: true });
        } catch (err) {
          logger.warn(`Could not remove connector download: ${String(err)}`);
        }
      }
    }
  }

  private async routeIncoming(msg: IncomingMessage, connector: Connector, opts: RouteOptions) {
    if (await this.handleCommand(msg, connector)) return;
    return new SessionDispatcher({
      config: this.config,
      queue: this.queue,
      runTurn: async (session, incoming, attachments, replyConnector, target, employee) => {
        const permit = this.runSemaphore && new RunPermit(session.id, this.runSemaphore, () => this.config);
        try {
          if (permit) await permit.acquire(undefined, opts.runSignal);
        } catch (err) {
          if (!opts.runSignal?.aborted) throw err;
          updateSession(session.id, { status: "error", lastError: "Cron run timed out while queued" });
          return;
        }
        try {
          await this.runSession(session, incoming, attachments, replyConnector, target, employee, permit, opts.runSignal);
        } finally {
          permit?.release();
        }
      },
    }).route(msg, connector, opts).finally(() => {
      // Connector turns use the same serializer as web turns, but have no
      // durable queue item of their own to trigger the normal drain.
      void this.onConnectorSettled?.(msg.sessionKey).catch(err =>
        logger.warn(`Could not wake queued reports after connector turn: ${String(err)}`));
    });
  }

  private async runSession(
    session: Session,
    msg: IncomingMessage,
    attachments: string[],
    connector: Connector,
    target: Target,
    employee?: Employee,
    runPermit?: RunPermit,
    runSignal?: AbortSignal,
  ): Promise<void> {
    const authority = queueDispatchAuthority(session, msg.text);
    const liveSession = getSession(session.id);
    if (!liveSession) {
      logger.warn(`Skipping queued turn for deleted session ${session.id}`);
      return;
    }
    session = liveSession;
    if (runSignal?.aborted) {
      updateSession(session.id, { status: "error", lastError: "Cron run timed out while queued" });
      return;
    }
    if (isGatewayShuttingDown()) {
      // The engines are already stopped. One started now would outlive the gateway.
      if (session.source === "cron") {
        // No one can resend a scheduled run. Without an error it counts as a success.
        updateSession(session.id, { status: "error", lastError: "Not started: the gateway was shutting down" });
        return;
      }
      await replyMessageLogged(connector, target, "The gateway is restarting, so this message was not accepted. Please resend it in a moment.", session.id);
      return;
    }

    const engine = this.engines.get(session.engine);
    if (!engine) {
      if (session.status !== "waiting") updateSession(session.id, { status: "error", lastError: `Engine "${session.engine}" not available` });
      logger.error(`Engine "${session.engine}" not found for session ${session.id}`);
      await connector.replyMessage(target, `Error: engine "${session.engine}" not available.`);
      return;
    }
    const initialDenial = sessionDispatchDenial(session, msg.text, engine, { authority });
    if (initialDenial || session.status === "waiting") {
      if (initialDenial && session.status !== "waiting") updateSession(session.id, { status: "error", lastError: initialDenial });
      await connector.replyMessage(target, "Session paused or unavailable. Message not accepted. Please resend after the session resumes.");
      return;
    }

    const inboundMessageId = insertMessage(session.id, "user", msg.text);

    // Pre-flight: fail fast with an actionable error if the engine's CLI binary
    // isn't installed. Otherwise the (interactive PTY) engine spawns a missing
    // command, exits silently, and the turn produces no output and no error.
    if (isKnownEngine(session.engine) && !engineAvailable(this.config, session.engine)) {
      const errMsg = engineUnavailableMessage(this.config, session.engine);
      logger.error(`Session ${session.id} blocked: ${errMsg}`);
      const erroredSession = updateSession(session.id, {
        status: "error",
        lastActivity: new Date().toISOString(),
        lastError: errMsg,
      });
      insertMessage(session.id, "assistant", `⛔ ${errMsg}`);
      await replyMessageLogged(connector, target, `⛔ ${errMsg}`, session.id);
      // Wake the parent COO if this was a delegated child session (parity with
      // the normal error path; no-op for top-level sessions).
      if (erroredSession) {
        notifyParentSession(erroredSession, { error: errMsg }, { alwaysNotify: employee?.alwaysNotify, sink: this.notificationSink });
      }
      return;
    }

    const capabilities = connector.getCapabilities();
    const decorateMessages = session.source !== "cron";

    if (decorateMessages && capabilities.reactions) {
      await connector.addReaction(target, "eyes").catch(() => {});
    }

    // Set native typing indicator (Slack assistant.threads.setStatus)
    const threadTs = target.thread || target.messageTs;
    if (decorateMessages && connector.setTypingStatus) {
      await connector.setTypingStatus(target.channel, threadTs, "is thinking...").catch(() => {});
    }

    // Resolve MCP config before try block so it's accessible in catch for cleanup
    let mcpConfigPath: string | undefined;

    let hierarchy: import("../shared/types.js").OrgHierarchy | undefined;
    try {
      const { scanOrg } = await import("../gateway/org.js");
      const { resolveOrgHierarchy, withPortalExecutive } = await import("../gateway/org-hierarchy.js");
      hierarchy = resolveOrgHierarchy(withPortalExecutive(scanOrg(), this.config.portal?.portalName, this.config));
    } catch { /* fallback to filesystem scan in context builder */ }

    try {
      const scopedSessionToken = this.apiToken
        ? createScopedSessionToken(session.id, this.apiToken, { executionGeneration: session.executionBoundary?.generation })
        : undefined;
      const systemPrompt = buildContext({
        source: session.source,
        channel: msg.channel,
        thread: msg.thread,
        user: msg.user,
        cwd: resolveSessionWorkspace(session),
        employee,
        connectors: this.connectorNames,
        config: this.config,
        sessionId: session.id,
        sessionToken: scopedSessionToken,
        executionBoundary: session.executionBoundary,
        channelName: (msg.transportMeta?.channelName as string) || undefined,
        hierarchy,
      });

      // Per-engine config keyed by engine name; unconfigured optional engines
      // resolve to {} (engine falls back to dynamic bin/model resolution).
      const engineConfig =
        (this.config.engines as unknown as Record<string, { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string } | undefined>)[
          session.engine
        ] ?? {};
      if (session.engine === "claude" || session.engine === "codex") {
        const mcpConfig = resolveMcpServers(this.config.mcp, employee);
        if (Object.keys(mcpConfig.mcpServers).length > 0) {
          mcpConfigPath = writeMcpConfigFile(mcpConfig, session.id);
        }
      }

      const effortLevel = resolveEffort(
        engineConfig,
        session,
        employee,
        effortLevelsForModel(this.config, session.engine, session.model ?? undefined),
      );

      // Mark running only after preflight (system prompt / engine config / effort)
      // succeeded — and inside the try, so any failure transitions to "error" in the
      // catch below instead of leaving the session stuck looking "running".
      session = updateSession(session.id, {
        status: "running",
        replyContext: msg.replyContext,
        messageId: msg.messageId ?? null,
        lastActivity: new Date().toISOString(),
      }) ?? session;
      session = patchSessionTransportMeta(session.id, (current) =>
        mergeTransportMeta(current, msg.transportMeta),
      ) ?? session;

      // If we previously switched engines while rate-limited, inject a sync transcript
      // so the original engine can resume with full context when it comes back online.
      const syncSinceIso = (session.transportMeta as any)?.claudeSyncSince;
      let promptToRun = isUntrustedSource(session.source)
        ? wrapUntrustedMessage(msg.text, { source: session.source, user: msg.user })
        : msg.text;
      if (isUntrustedSource(session.source) && this.untrustedContentGate) {
        const gated = await this.untrustedContentGate({
          session,
          text: msg.text,
          user: msg.user,
          employee,
        });
        promptToRun = gated.prompt;
        session = patchSessionTransportMeta(session.id, {
          latestUntrustedContentScreening: {
            source: gated.screening.source,
            verdict: gated.screening.verdict,
            action: gated.screening.action,
            summary: gated.screening.summary,
            suspiciousSpans: gated.screening.suspiciousSpans,
            screener: gated.screening.screener,
            occurredAt: gated.screening.occurredAt,
          },
        }) ?? session;
        if (gated.action === "checkpoint") {
          await replyMessageLogged(connector, target, gated.notification, session.id);
          return;
        }
      }
      // Connector/email attachments are attacker-controlled files, not a second
      // form of trusted operator input. Route them through the same fail-closed
      // screening boundary before an engine receives a local path. A standalone
      // SessionManager has no reviewer context, so its safe fallback is to omit
      // rather than leak an unscreened file into a tool-capable subprocess.
      let engineAttachments = attachments;
      let attachmentContext: string | null = null;
      if (isUntrustedSource(session.source) && attachments.length > 0) {
        if (!this.untrustedAttachmentGate) {
          logger.warn(`Session ${session.id}: withholding ${attachments.length} external attachment(s); no screening gate is configured`);
          engineAttachments = [];
          attachmentContext = "External attachments were withheld because security screening is unavailable.";
        } else {
          const attachmentGate = await this.untrustedAttachmentGate({ session, attachments, employee });
          if (attachmentGate.action === "checkpoint") {
            await replyMessageLogged(connector, target, attachmentGate.notification, session.id);
            return;
          }
          engineAttachments = attachmentGate.attachments;
          attachmentContext = attachmentGate.resourceContext;
        }
      }
      const syncSinceMs = typeof syncSinceIso === "string" ? new Date(syncSinceIso).getTime() : NaN;
      const syncRequested = session.engine === "claude" && typeof syncSinceIso === "string" && Number.isFinite(syncSinceMs);
      if (syncRequested) {
        promptToRun = renderHandoff({ sessionId: session.id, prompt: promptToRun,
          messages: getMessages(session.id).filter(message => message.id !== inboundMessageId), since: syncSinceMs,
          interruption: "Provider usage limit", constraint: session.executionBoundary?.requirement });
      }
      if (attachmentContext) promptToRun = `${promptToRun}\n\n${attachmentContext}`;

      // Heuristic preflight warning: Claude usage limits don't expose a precise "remaining" budget.
      // If we've hit the limit recently and this looks like a heavy turn, warn before we spend time.
      if (decorateMessages && session.engine === "claude" && isLikelyNearClaudeUsageLimit()) {
        const modelName = (session.model ?? engineConfig.model ?? "").toLowerCase();
        const heavyEffort = ["high", "xhigh", "max"].includes((effortLevel || "").toLowerCase());
        const heavyModel = modelName.includes("opus");
        const looksBig = attachments.length > 0 || msg.text.length > 6000;
        if ((heavyEffort || heavyModel) && looksBig) {
          const expectedResetAt = getClaudeExpectedResetAt();
          const resumeText = expectedResetAt
            ? expectedResetAt.toLocaleString("en-GB", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
            : null;
          await connector.replyMessage(
            target,
            `⚠️ Heads up: Claude usage limits were hit recently, and this looks like a bigger task. If you're near the limit, it may pause${resumeText ? ` until ~${resumeText}` : ""}.`,
          ).catch(() => {});
        }
      }

      // Reconcile explicit effort/cliFlags against the engine's implicit
      // capabilities (e.g. strip effort flags for engines with no effort mechanism).
      const invocation = resolveEngineInvocation(this.config, session.engine, {
        effortLevel,
        cliFlags: employee?.engine === session.engine ? employee.cliFlags : undefined,
      });
      const contextPacketMode = contextManagerMode(this.config);
      // Synthetic engines reload the registry unless given explicit history.
      // Exclude the original before selection so summaries cannot reinsert it.
      const prior = isContextManagedHistoryEngine(session.engine) && isUntrustedSource(session.source)
        ? getMessages(session.id).filter(message => message.id !== inboundMessageId)
        : undefined;
      const contextPacket = contextPacketMode === "off"
        ? null
        : buildContextPacket({
            config: this.config,
            engine: session.engine,
            model: session.model ?? engineConfig.model,
            systemPrompt,
            prompt: promptToRun,
            historyMessages: prior ?? getMessages(session.id),
          });
      const historyMessages = contextPacket?.historyMessages ?? prior;
      if (contextPacket) logContextPacketMetadata(contextPacket.metadata, session.id);

      const liveBeforeInvocation = getSession(session.id);
      if (!liveBeforeInvocation || liveBeforeInvocation.status === "waiting" || isHumanCheckpointPaused(liveBeforeInvocation)) {
        await connector.replyMessage(target, "Session paused before execution. Please resend after the decision.");
        return;
      }
      if (isGatewayShuttingDown() && liveBeforeInvocation.status === "interrupted") return;
      runSignal?.throwIfAborted();
      const invocationDenial = sessionDispatchDenial(liveBeforeInvocation, msg.text, engine, { authority });
      if (invocationDenial) { updateSession(session.id, { status: "error", lastError: invocationDenial }); return; }
      session = beginSessionRun({ sessionId: session.id, prompt: msg.text, transportMeta: liveBeforeInvocation.transportMeta }) ?? session;
      const result = await runSessionEngine(session, engine, this.config,
        scopedSessionToken ? { CUTTLEFISH_SESSION_TOKEN: scopedSessionToken } : {},
        mayRecover => engine.run({
        prompt: contextPacket?.prompt ?? promptToRun,
        resumeSessionId: session.engineSessionId ?? undefined,
        systemPrompt: contextPacket?.systemPrompt ?? systemPrompt,
        cwd: resolveSessionWorkspace(session),
        bin: engineConfig.bin,
        model: session.model ?? engineConfig.model,
        effortLevel: invocation.effortLevel,
        cliFlags: invocation.cliFlags,
        restrictToJudgeOnly: session.executionBoundary?.requirement === "read_only",
        mcpConfigPath,
        requiresMcp: session.engine === "muse" && requiresResolvedMcp(this.config.mcp, employee),
        attachments: engineAttachments.length > 0 ? engineAttachments : undefined,
        ...(historyMessages ? { historyMessages } : {}),
        sessionId: session.id,
        onNativeSessionReady: (nativeId) => {
          const live = currentSessionAttempt(session);
          if (live?.status !== "running" || live.engine !== session.engine) {
            throw new Error("Session changed before native turn dispatch.");
          }
          updateSession(live.id, { engineSessionId: nativeId });
        },
        source: session.source,
        onLateRecovery: ({ result: lateText, sessionId: engineSid }) => {
          if (!mayRecover() || isGatewayShuttingDown() || runSignal?.aborted) return;
          const live = getSession(session.id);
          if (!live || live.status === "running" || isHumanCheckpointPaused(live) || live.executionBoundary?.cancelled
            || live.transportMeta?.latestRunId !== session.transportMeta?.latestRunId) return;
          insertMessage(session.id, "assistant", lateText);
          const recovered = updateSession(session.id, {
            ...(engineSid.trim() ? { engineSessionId: engineSid } : {}),
            status: "idle",
            lastActivity: new Date().toISOString(),
            lastError: null,
          });
          // The parent/channel already saw this turn fail — label the late answer
          // so it reads as a supersede, not a fresh unprompted turn.
          const labelled = `(recovered — this supersedes the earlier reported failure)\n\n${lateText}`;
          notifyParentSession(recovered ?? live, { result: labelled, error: null }, { alwaysNotify: employee?.alwaysNotify, sink: this.notificationSink });
          void replyMessageLogged(connector, target, labelled, session.id);
          logger.info(`Session ${session.id} recovered by late Stop after a failed turn`);
        },
        }),
      );

      runSignal?.throwIfAborted();
      const wasInterrupted = result.error?.startsWith("Interrupted");

      // Dead session detection: if the engine session ID is stale (expired/invalid),
      // clear cached engine sessions from transportMeta so the next attempt starts fresh.
      // Also sets a flag so we skip the rate-limit retry loop below (a dead session
      // error can contain text like "429" that would otherwise match RATE_LIMIT_ERROR_RE).
      const automaticReplay = engine.executionCapabilities?.automaticReplay !== false;
      const isDead = automaticReplay && !wasInterrupted && isDeadSessionError(result);
      if (isDead) {
        logger.warn(`Dead session detected for ${session.id} — clearing stale engine IDs`);
        session = updateSession(session.id, {
          engineSessionId: null,
        }) ?? session;
        session = patchSessionTransportMeta(session.id, (current) => {
          delete current.engineSessions;
          delete current.engineOverride;
          return current;
        }) ?? session;
      }

      // Detect rate limit / usage limit errors and auto-retry.
      // Skip entirely for dead sessions — they are not rate limits.
      const rateLimit = (automaticReplay && !wasInterrupted && !isDead) ? detectRateLimit(result) : { limited: false as const };
      if (rateLimit.limited) {
        const waitEmoji = "hourglass_flowing_sand";
        const sourceEngine = session.engine;

        const outcome = await handleRateLimit({
          runPermit,
          runSignal,
          getConfig: () => this.config,
          dispatchAuthorization: { authority },
          session,
          prompt: msg.text,
          preparedPrompt: promptToRun,
          historyMessages,
          inboundMessageId,
          systemPrompt,
          engineConfig,
          effortLevel,
          cliFlags: employee?.engine === session.engine ? employee.cliFlags : undefined,
          mcpConfigPath,
          attachments: engineAttachments,
          config: this.config,
          engines: this.engines,
          employee,
          engine,
          sessionToken: scopedSessionToken,
          rateLimit,
          originalResult: result,
          hooks: {
            onFallbackStart: async ({ resumeAt, originalEngine, fallbackName }) => {
              const resumeText = resumeAt
                ? resumeAt.toLocaleString("en-GB", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
                : null;

              notifyConnectorNotification(
                `⚠️ ${rateLimitSummary(originalEngine)} reached. Session ${session.id}${session.employee ? ` (${session.employee})` : ""} switching to ${fallbackName}.`,
                { sink: this.notificationSink },
              );

              await connector.replyMessage(
                target,
                rateLimitFallbackNotice(originalEngine, fallbackName, resumeText),
              ).catch(() => {});

              // Switching away from the source engine — drop any warm PTY so it isn't orphaned.
              if (engine && isInterruptibleEngine(engine)) {
                engine.kill(session.id, "Interrupted: engine switched");
              }
            },
            onFallbackComplete: async (fallbackResult) => {
              if (!currentSessionAttempt(session)) return;
              const fallbackText = fallbackResult.result?.trim()
                ? fallbackResult.result
                : fallbackResult.error || "(No response from engine)";

              insertMessage(session.id, "assistant", fallbackText);

              if (decorateMessages && connector.setTypingStatus) {
                await connector.setTypingStatus(target.channel, threadTs, "").catch(() => {});
              }
              if (!currentSessionAttempt(session)) return;
              await replyMessageLogged(connector, target, fallbackText, session.id);
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, "eyes").catch(() => {});
              }

              const live = currentSessionAttempt(session); if (!live) return;
              const paused = isHumanCheckpointPaused(live);
              const updated = updateSession(session.id, {
                engineSessionId: fallbackResult.sessionId,
                ...(typeof fallbackResult.contextTokens === "number" ? { lastContextTokens: fallbackResult.contextTokens } : {}),
                status: paused ? "waiting" : fallbackResult.error ? "error" : "idle",
                replyContext: msg.replyContext,
                messageId: msg.messageId ?? null,
                transportMeta: mergeTransportMeta(getSessionBySessionKey(msg.sessionKey)?.transportMeta ?? session.transportMeta, msg.transportMeta),
                lastActivity: new Date().toISOString(),
                lastError: paused ? live.lastError : fallbackResult.error ?? null,
              });
              if (updated && !paused) {
                notifyParentSession(updated, { result: fallbackResult.result, error: fallbackResult.error ?? null, cost: fallbackResult.cost, durationMs: fallbackResult.durationMs }, { alwaysNotify: employee?.alwaysNotify, sink: this.notificationSink });
              }
            },
            onWaitingStart: async ({ resumeAt }) => {
              const resumeText = resumeAt
                ? resumeAt.toLocaleString("en-GB", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
                : null;

              // Send a deterministic connector notification — does not depend on the LLM
              notifyConnectorNotification(
                `⚠️ ${rateLimitSummary(sourceEngine)} reached. Session ${session.id}${session.employee ? ` (${session.employee})` : ""} paused${resumeText ? ` until ${resumeText}` : ""}.`,
                { sink: this.notificationSink },
              );

              // Clear "thinking" UI and show waiting state
              if (decorateMessages && connector.setTypingStatus) {
                await connector.setTypingStatus(target.channel, threadTs, "").catch(() => {});
              }
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, "eyes").catch(() => {});
                await connector.addReaction(target, waitEmoji).catch(() => {});
              }

              const waitingSession = getSessionBySessionKey(msg.sessionKey) ?? session;
              notifyRateLimited(
                waitingSession,
                resumeAt
                  ? resumeAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
                  : undefined,
                { sink: this.notificationSink },
              );

              await connector.replyMessage(
                target,
                rateLimitWaitingNotice(sourceEngine, resumeText),
              ).catch(() => {});
            },
            onRetryAttempt: async () => {
              // Show active processing again
              if (decorateMessages && connector.setTypingStatus) {
                await connector.setTypingStatus(target.channel, threadTs, "is thinking...").catch(() => {});
              }
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, waitEmoji).catch(() => {});
                await connector.addReaction(target, "eyes").catch(() => {});
              }
            },
            onStillLimited: async () => {
              // Return to waiting UI state
              if (decorateMessages && connector.setTypingStatus) {
                await connector.setTypingStatus(target.channel, threadTs, "").catch(() => {});
              }
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, "eyes").catch(() => {});
                await connector.addReaction(target, waitEmoji).catch(() => {});
              }
            },
            onRetrySuccess: async (retryResult) => {
              if (!currentSessionAttempt(session)) return;
              // Success or different error — handle normally
              const retryText = retryResult.result?.trim()
                ? retryResult.result
                : retryResult.error || "(No response from engine)";

              insertMessage(session.id, "assistant", retryText);

              // Clear typing indicator & reactions
              if (decorateMessages && connector.setTypingStatus) {
                await connector.setTypingStatus(target.channel, threadTs, "").catch(() => {});
              }
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, "eyes").catch(() => {});
                await connector.removeReaction(target, waitEmoji).catch(() => {});
              }

              if (!currentSessionAttempt(session)) return;
              await replyMessageLogged(connector, target, retryText, session.id);
              const live = currentSessionAttempt(session); if (!live) return;
              const paused = isHumanCheckpointPaused(live);
              const retryUpdated = updateSession(session.id, {
                ...(retryResult.sessionId?.trim() ? { engineSessionId: retryResult.sessionId } : {}),
                ...(typeof retryResult.contextTokens === "number" ? { lastContextTokens: retryResult.contextTokens } : {}),
                status: paused ? "waiting" : retryResult.error ? "error" : "idle",
                replyContext: msg.replyContext,
                messageId: msg.messageId ?? null,
                transportMeta: mergeTransportMeta(getSessionBySessionKey(msg.sessionKey)?.transportMeta ?? session.transportMeta, msg.transportMeta),
                lastActivity: new Date().toISOString(),
                lastError: paused ? live.lastError : retryResult.error ?? null,
              });
              if (retryUpdated && !paused) {
                notifyRateLimitResumed(retryUpdated, { sink: this.notificationSink });
                notifyConnectorNotification(
                  `✅ ${rateLimitSummary(sourceEngine)} cleared. Session ${session.id}${session.employee ? ` (${session.employee})` : ""} resumed.`,
                  { sink: this.notificationSink },
                );
                notifyParentSession(retryUpdated, { result: retryResult.result, error: retryResult.error ?? null, cost: retryResult.cost, durationMs: retryResult.durationMs }, { alwaysNotify: employee?.alwaysNotify, sink: this.notificationSink });
              }
            },
            onTimeout: async () => {
              if (!currentSessionAttempt(session) || isHumanCheckpointPaused(getSession(session.id))) return;
              const timeoutError = rateLimitTimeoutError(sourceEngine);
              notifyConnectorNotification(
                `❌ ${timeoutError}. Session ${session.id}${session.employee ? ` (${session.employee})` : ""} has been stopped.`,
                { sink: this.notificationSink },
              );
              await replyMessageLogged(connector, target, "Usage limit didn't reset in time. Please try again later.", session.id);
              updateSession(session.id, {
                status: "error",
                lastActivity: new Date().toISOString(),
                lastError: timeoutError,
              });

              // Clear reactions on failure
              if (decorateMessages && capabilities.reactions) {
                await connector.removeReaction(target, "eyes").catch(() => {});
                await connector.removeReaction(target, waitEmoji).catch(() => {});
              }
            },
          },
        });

        void outcome; // outcome handled entirely via hooks
        return;
      }

      await finalizeManagedSessionTurn({
        session,
        msg,
        // A dead resume ID must not be immediately restored by the generic
        // finalizer after the cleanup above.
        result: isDead ? { ...result, sessionId: "" } : result,
        connector,
        target,
        threadTs,
        capabilities,
        decorateMessages,
        wasInterrupted: Boolean(wasInterrupted),
        syncRequested,
        rateLimitLimited: Boolean(rateLimit.limited),
        employee,
        notificationSink: this.notificationSink,
        knowledgeSink: this.knowledgeSink,
        config: this.config,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error(`Session ${session.id} error: ${errMsg}`);
      const live = currentSessionAttempt(session); if (!live || (isGatewayShuttingDown() && live.status === "interrupted")) return;
      const paused = isHumanCheckpointPaused(live);
      const erroredSession = updateSession(session.id, {
        status: paused ? "waiting" : "error",
        lastActivity: new Date().toISOString(),
        lastError: paused ? live.lastError : errMsg,
      });
      if (erroredSession && !paused) {
        notifyParentSession(erroredSession, { error: errMsg }, { alwaysNotify: employee?.alwaysNotify, sink: this.notificationSink });
      }

      // Clear typing indicator on error
      if (decorateMessages && connector.setTypingStatus) {
        await connector.setTypingStatus(target.channel, threadTs, "").catch(() => {});
      }

      await replyMessageLogged(connector, target, `Error: ${errMsg}`, session.id);

      if (decorateMessages && capabilities.reactions) {
        await connector.removeReaction(target, "eyes").catch(() => {});
        await connector.removeReaction(target, "hourglass_flowing_sand").catch(() => {});
      }
    } finally {
      if (mcpConfigPath) cleanupMcpConfigFile(session.id);
      // NOTE: the interactive engine's per-session --settings file is intentionally
      // NOT cleaned up here. A warm PTY survives across turns and re-reads that file
      // on every hook invocation — its lifetime is owned by PtyLifecycleManager
      // (onCleanup → cleanupSessionSettings), not the per-turn runSession lifecycle.
    }
  }

  async handleCommand(msg: IncomingMessage, connector: Connector): Promise<boolean> {
    return handleSessionCommand(
      {
        config: this.config,
        queue: this.queue,
        engines: this.engines,
        connectorProvider: this.connectorProvider,
      },
      msg,
      connector,
    );
  }

  resetSession(sessionKey: string): void {
    resetSession({ engines: this.engines }, sessionKey);
  }
}
