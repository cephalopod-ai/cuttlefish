import type { ManagementDecisionsConfig } from "@cuttlefish/contracts";

import type {
  ConnectorInstance,
  SlackConnectorConfig,
  TwilioConnectorConfig,
  WebConnectorConfig,
  WhatsAppConnectorConfig,
} from "./connectors.js";
import type { GlobalModelFallbackConfig } from "./engine.js";
import type { McpGlobalConfig } from "./mcp.js";
import type { EngineName } from "../models.js";
import type { ModelConfigEntry, ModelsConfig, PortalConfig } from "./models.js";
import type { CronDelivery } from "./operations.js";
import type { EmailConfig } from "./email.js";

export interface BoardWorkerScheduleWindow {
  start: string;
  end: string;
}

export interface BoardWorkerConfig {
  enabled?: boolean;
  idleMinutes?: number;
  timezone?: string;
  schedule?: {
    weekday?: BoardWorkerScheduleWindow;
    weekend?: BoardWorkerScheduleWindow;
  };
  usage?: {
    minRemainingPercent?: number;
  };
}

/**
 * ⚠️ INTENTIONAL SAFETY OVERRIDE — NOT A BUG. Enabling this lets a two-model
 * (Claude + Codex) consensus verdict resolve approvals/checkpoints without a
 * human. Deliberate, operator-authorized feature — see the full rationale and
 * safety properties in gateway/autonomous-mode.ts's module docblock before
 * changing anything here or in its config-schema.ts validation.
 */
export interface AutonomousModeConfig {
  /** Per-project opt-in. Paired with the global features.autonomousMode kill
   *  switch — both must be true for anything to be authorized autonomously.
   *  At most one workspace profile may set this true (config-validated). */
  enabled?: boolean;
  /** Let the dual-model verdict auto-resolve Bash/tool security checkpoints. */
  toolReview?: boolean;
  /** Let the dual-model verdict auto-resolve HR/org-change approvals. Since
   *  HR is a gateway-wide singleton lane (not per-project), enabling this is
   *  effectively gateway-wide, not confined to this profile's cwd. */
  orgChangeOverride?: boolean;
  /** Auto-pick the next todo ticket for this project immediately on session
   *  completion, instead of waiting for the board-worker's 5-minute tick. */
  continuousDispatch?: boolean;
  /** Safety valve for continuousDispatch: max immediate re-dispatches per
   *  rolling hour. Default applied in code if unset. */
  maxAutoDispatchesPerHour?: number;
}

export interface WorkspaceProfileConfig {
  /** Stable id used by API clients when creating sessions. */
  id?: string;
  /** Human label shown in the dashboard. */
  label?: string;
  /** Repository/working directory for sessions launched under this profile. */
  cwd?: string;
  /** Product- or repo-specific instructions injected into the first turn. */
  instructions?: string | string[];
  /** Optional default employee slug for dashboard clients that want to preselect an agent. */
  employee?: string;
  /** Required (and cwd becomes required) when enabling autonomous authorization mode. */
  autonomousMode?: AutonomousModeConfig;
}

export interface OrchestrationRuntimeConfig {
  enabled?: boolean;
  configDir?: string;
  dbPath?: string;
  leaseDurationMs?: number;
  reaperIntervalMs?: number;
  worktreeRoot?: string;
  maxWorktrees?: number;
  sameFamilyReviewerFallback?: boolean;
  empiricalRouting?: boolean;
}

export interface KnowledgeWebhookRetryConfig {
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface KnowledgeWebhookSinkConfig {
  url?: string;
  token?: string;
  batchSize?: number;
  timeoutMs?: number;
  retry?: KnowledgeWebhookRetryConfig;
}

export interface KnowledgeJsonlSinkConfig {
  path?: string;
}

export interface KnowledgeSinkConfig {
  type?: "noop" | "jsonl" | "webhook";
  jsonl?: KnowledgeJsonlSinkConfig;
  webhook?: KnowledgeWebhookSinkConfig;
}

export interface KnowledgeReadProviderWebhookConfig {
  url?: string;
  token?: string;
  timeoutMs?: number;
}

export interface KnowledgeReadProviderConfig {
  type?: "none" | "webhook";
  webhook?: KnowledgeReadProviderWebhookConfig;
}

export interface KnowledgeConfig {
  sink?: KnowledgeSinkConfig;
  readProvider?: KnowledgeReadProviderConfig;
}

export interface A2AClientConfig {
  /** Stable external caller identity used to scope durable A2A tasks. */
  id: string;
  /** Bearer or x-api-key credential. Keep the config file private; this value is never advertised. */
  token: string;
  /** Optional per-caller narrowing of the organization-level service allowlist. */
  allowedServices?: string[];
}

export interface A2ADestinationConfig {
  /** Stable local name used by outbound workflows and API routes. */
  id: string;
  /** Absolute URL of the remote A2A Agent Card. */
  agentCardUrl: string;
  /** Credential sent only to explicitly allowed origins. */
  token: string;
  /** Credential form expected by the peer. MADA's `api_key` option uses `x-api-key`. */
  credentialType?: "bearer" | "x-api-key";
  /** Remote Agent Card skill ids this Cuttlefish instance may invoke. */
  allowedSkills: string[];
  /** Optional local service names that make selected remote skills available to internal cross-requests. */
  services?: Array<{ name: string; description: string; skillId: string }>;
  /** Additional exact origins allowed for card-advertised A2A interfaces. */
  allowedOrigins?: string[];
  /** Explicit local-development escape hatch; private/reserved hosts are blocked by default. */
  allowPrivateHosts?: boolean;
  /** Operator assertion that repeated sends with one messageId return the same logical request. */
  messageIdDeduplication?: "guaranteed";
  /** Per-request network deadline for card, task, and stream operations. */
  timeoutMs?: number;
}

export interface A2AConfig {
  /** A2A is opt-in; disabled or absent configurations expose no A2A routes. */
  enabled?: boolean;
  /** Absolute URL advertised for the HTTP+JSON interface (normally ends in /a2a). */
  publicUrl?: string;
  /** Explicit organization service names eligible for Agent Card publication. */
  allowedServices?: string[];
  /** Authenticated external callers. Duplicate ids or tokens are rejected. */
  clients?: A2AClientConfig[];
  /** Explicit outbound peers. Each destination is origin- and skill-confined. */
  destinations?: A2ADestinationConfig[];
  /** Bound on decoded text/structured input accepted per A2A message. */
  maxInputBytes?: number;
  /** Bound on the combined decoded raw-file parts accepted per A2A message. */
  maxArtifactBytes?: number;
  /** Session projection cadence while a blocking or streaming request is active. */
  pollIntervalMs?: number;
}

export interface CuttlefishConfig {
  managementDecisions?: ManagementDecisionsConfig;
  cuttlefish?: { version?: string };
  workspaces?: {
    roots?: string[];
    defaultCwd?: string;
    profiles?: Record<string, WorkspaceProfileConfig> | WorkspaceProfileConfig[];
  };
  gateway: {
    port: number;
    host: string;
    streaming?: boolean;
    /** Opt-in unsafe local convenience: allow POST /api/files to write a custom managed path. Default false. */
    allowFileCustomPaths?: boolean;
    /** Opt-in unsafe local convenience: allow POST /api/files {open:true} to open uploaded files. Default false. */
    allowFileOpen?: boolean;
    /** Legacy explicit enable; authentication is now required by default on every bind. */
    authRequired?: boolean;
    /** Explicitly disable gateway auth. Refused on network binds unless insecureAllowUnauthenticatedNetwork is true. */
    authDisabled?: boolean;
    /** Explicit escape hatch for unauthenticated 0.0.0.0/LAN/Tailscale binds. */
    insecureAllowUnauthenticatedNetwork?: boolean;
    /** Opt-in: when set, POST /api/sessions reads the forwarded SSO identity
     *  from this request header (set by an auth proxy such as oauth2-proxy,
     *  Traefik forward-auth, or IAP) and persists it on the session. Accepts a
     *  single header name or a priority-ordered list. Unset = single-user
     *  no-op (sessions default to "web-user", header never read). */
    userHeader?: string | string[];
    /** Stall detection: inactivity threshold in ms before a stalled turn is flagged. */
    turnStallInactivityMs?: number;
    /** Stall detection: inactivity threshold in ms before a manager/leader review notice is emitted. */
    turnStallLeaderCheckMs?: number;
    /** Escalate a finished report to HR/COO when its leader has not acknowledged it within this many ms. */
    leaderAckTimeoutMs?: number;
    /** Cap on automatic leader-ack escalations per child session lineage before further timeouts are suppressed instead of re-paging HR. Default 1. */
    leaderAckMaxEscalations?: number;
    /** Stall detection: max ceiling in ms before hard-timeout. */
    turnStallCeilingMs?: number;
    /** Stall detection: number of retries before giving up. */
    turnStallRetries?: number;
    /** Opt-in: include resolved file paths in file API responses. Default false. */
    exposeResolvedFilePaths?: boolean;
  };
  engines: {
    /** B-INV-001: derived from the canonical `ENGINE_NAMES` in `shared/models.ts`. */
    default: EngineName;
    claude: {
      bin: string;
      model: string;
      effortLevel?: string;
      childEffortOverride?: string;
      maxLivePtys?: number;
    };
    codex: { bin: string; model: string; effortLevel?: string; childEffortOverride?: string };
    antigravity?: { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string };
    grok?: { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string };
    pi?: { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string };
    /** Ollama (`ollama` CLI) engine. `bin` optional — PATH-resolved. No effort. */
    ollama?: { bin?: string; model?: string };
    /** Aider (`aider` CLI) engine. `bin` optional — PATH-resolved. `model` optional —
     *  omit or set "default" to let aider auto-detect from env API keys. No effort. */
    aider?: { bin?: string; model?: string };
    /** Kilo (`kilo` CLI) engine. `bin` optional — PATH-resolved. */
    kilo?: { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string };
    /** Hermes (`hermes` CLI) engine. `bin` optional — PATH-resolved. No effort. */
    hermes?: { bin?: string; model?: string };
    /** Kiro engine. `bin` optional — PATH-resolved. */
    kiro?: { bin?: string; model?: string; effortLevel?: string; creditBudget?: number; billingAnchorDay?: number };
    /** Vibe (Mistral AI's `vibe-acp` CLI) engine. `bin` optional — PATH-resolved. No effort. */
    vibe?: { bin?: string; model?: string };
    muse?: { bin?: string; model?: string; effortLevel?: string; childEffortOverride?: string };
  };
  models?: ModelsConfig;
  connectors: Record<string, any> & {
    web?: WebConnectorConfig;
    slack?: SlackConnectorConfig;
    whatsapp?: WhatsAppConnectorConfig;
    twilio?: TwilioConnectorConfig;
    instances?: ConnectorInstance[];
  };
  email?: EmailConfig;
  logging: { file: boolean; stdout: boolean; level: string; maxSizeBytes?: number; maxFiles?: number };
  mcp?: McpGlobalConfig;
  modelFallback?: GlobalModelFallbackConfig;
  orchestration?: OrchestrationRuntimeConfig;
  budgets?: { employees: Record<string, number> };
  sessions?: {
    modelLadder?: import("../model-escalation.js").ModelLadder;
    maxModelEscalations?: number;
    maxDurationMinutes?: number;
    maxCostUsd?: number;
    interruptOnNewMessage?: boolean;
    rateLimitStrategy?: "wait" | "fallback";
    fallbackEngine?: EngineName;
    autoResumeOnBoot?: boolean;
    /** Ledger-0007 Finding 2: cap on concurrent turn dispatches across the whole
     *  gateway (the default (non-orchestration) dispatch path had no cap at all —
     *  one caller could spawn unbounded parallel runs). Default 12. */
    maxConcurrentRuns?: number;
  };
  boardWorker?: BoardWorkerConfig;
  cron?: {
    defaultDelivery?: CronDelivery;
    alertChannel?: string;
    alertConnector?: string;
    alertThresholdMs?: number;
    /** Max wall-clock a single cron run may hold the per-job overlap guard before
     *  the guard is force-cleared so the schedule is not wedged forever by a hung
     *  run (audit E2). 0 disables the watchdog. Defaults to 6h. */
    maxRunMs?: number;
  };
  notifications?: {
    connector?: string;
    channel?: string;
  };
  portal?: PortalConfig;
  context?: {
    maxChars?: number;
    managerMode?: "off" | "shadow" | "on";
  };
  stt?: {
    enabled?: boolean;
    model?: string;
    /** @deprecated Use `languages` instead. Kept for backwards compat. */
    language?: string;
    languages?: string[];
  };
  /** /talk voice loop — optional, off unless explicitly configured. */
  talk?: {
    enabled?: boolean;
    /** Engine for the hands-free voice orchestrator session. When unset (or
     *  unavailable) the talk session falls back to `engines.default`, then to the
     *  first available engine — see talk/engine-resolver.ts. */
    engine?: string;
    /** Model for the hands-free voice orchestrator session (default: "sonnet" — capable enough to orchestrate). */
    orchestratorModel?: string;
    kokoro?: {
      voice?: string;
      modelDir?: string;
      sidecarPort?: number;
    };
  };
  /** Official Agent2Agent Protocol boundary adapter. Internal orchestration remains unchanged. */
  a2a?: A2AConfig;
  knowledge?: KnowledgeConfig;
  remotes?: Record<string, { url: string; label?: string; token?: string }>;
  /** Feature flags (kill switches and opt-ins for in-progress features). */
  features?: {
    /** Enable multi-role employee execution (mid_pair tier). Default false — all employees run as solo. */
    multiRoleEmployeeExecution?: boolean;
    /** Global kill switch for autonomous authorization mode. Default false.
     *  Also requires the single opted-in workspace profile's
     *  autonomousMode.enabled to be true — both gates must hold. */
    autonomousMode?: boolean;
  };
}
