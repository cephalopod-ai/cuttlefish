import { matchesTurn, measureTasks, type TaskMetrics } from "./contracts/task-metrics.js";
import { immutableRevision } from "./provenance.js";
import { parseShadowRecommendation, type ShadowRecommendation } from "./shadow-routing.js";
import type { PatchOutcomes } from "./contracts/metrics.js";
import fs from "node:fs";
import path from "node:path";
import { LOGS_DIR } from "../shared/paths.js";

export const INTERACTIVE_TELEMETRY_LIMITS = { maxBytes: 1_000_000, maxRecords: 5_000 } as const;
export const ORCHESTRATION_TELEMETRY_LOG = path.join(LOGS_DIR, "orchestration-telemetry.jsonl");

export type OrchestrationTelemetryDisposition =
  | "completed"
  | "failed"
  | "blocked"
  | "selected"
  | "discarded";

export interface OrchestrationRunTelemetryRecord {
  task_id: string;
  coordinator_id: string;
  session_id: string | null;
  lease_id: string | null;
  worker_id: string;
  provider: string;
  family: string;
  model: string | null;
  role: string;
  mode: string;
  source: string;
  cost: number | null;
  latency_ms: number | null;
  tokens: number | null;
  contract_id?: string | null;
  run_id?: string | null;
  model_revision?: string | null;
  requested_model?: string | null;
  tool_config_hash?: string | null;
  skill_config_hash?: string | null;
  context_policy?: string | null;
  adapter_version?: string | null;
  transport?: string | null;
  effort?: string | null;
  billing_route?: string;
  billing_complete?: boolean;
  capacity_reset_at?: string | null;
  host?: string | null;
  rate_limit_reset_at?: string | null;
  cached_input_tokens?: number | null;
  reasoning_tokens?: number | null;
  agent_turns?: number | null;
  tool_calls?: number | null;
  rate_limit_events?: number | null;
  auxiliary_calls?: number | null;
  provider_transitions?: number | null;
  local_compute_ms?: number | null;
  subscription_utilization?: number | null;
  subscription_headroom?: number | null;
  provider_path?: string[];
  usage_partial?: boolean;
  shadow_route?: ShadowRecommendation;
  context_tokens?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  resolved_model?: string | null;
  effective_engine?: string | null;
  task_class?: string | null;
  strategy?: string | null;
  estimated_cost?: number | null;
  files_changed: number | null;
  tests_added: number | null;
  tests_passed: boolean | null;
  review_blockers: number | null;
  human_edits: number | null;
  regressions: number | null;
  disposition: OrchestrationTelemetryDisposition;
  timestamp: string;
}

export interface TelemetryReadResult {
  truncated?: boolean;
  records: OrchestrationRunTelemetryRecord[];
  skippedLines: number;
}

export interface TelemetryReadOptions {
  maxBytes?: number;
  maxRecords?: number;
}

export interface TelemetryScoreOptions {
  now?: Date;
  halfLifeMs?: number;
  maxAgeMs?: number;
}

export interface TelemetryPruneOptions {
  logPath?: string;
  now?: Date;
  maxAgeMs?: number;
  maxRecords?: number;
}

export interface TelemetryPruneResult {
  kept: number;
  removed: number;
  skippedLines: number;
}

export interface TelemetryBucket {
  cachedInputTokens: number; cachedInputSamples: number;
  reasoningTokens: number; reasoningSamples: number;
  agentTurns: number; turnSamples: number;
  toolCalls: number; toolSamples: number;
  rateLimitEvents: number; rateLimitSamples: number;
  auxiliaryCalls: number; auxiliarySamples: number;
  localComputeMs: number; computeSamples: number;
  providerTransitions: number; transitionSamples: number;
  firstSubmissionSuccess: number | null;
  candidateConclusive: number; candidateVerified: number; selected: number;
  contextSamples: number; peakContextTokens: number | null; usagePartial: number;
  unknownBilling: number; latestCapacityResetAt: string | null;
  latestSubscriptionUtilization: number | null; latestSubscriptionHeadroom: number | null; latestResetAt: string | null;
  count: number;
  dispositions: Record<string, number>;
  totalCost: number;
  avgCost: number | null;
  totalLatencyMs: number;
  avgLatencyMs: number | null;
  totalTokens: number;
  avgTokens: number | null;
  filesChanged: number;
  testsAdded: number;
  testsPassed: number;
  reviewBlockers: number;
  humanEdits: number;
  regressions: number;
  score: number;
  regressionSamples: number; costSamples: number; latencySamples: number; tokenSamples: number;
  eligible: number; conclusive: number; verified: number; unknown: number;
  firstSubmitted: number; firstResolved: number; rework: number;
  coverage: number | null; passRate: number | null; firstPassResolution: number | null;
  inputTokens: number; outputTokens: number; inputSamples: number; outputSamples: number;
  totalEndToEndMs: number; endToEndSamples: number; estimatedCost: number; estimateSamples: number;
}

export interface OrchestrationTelemetrySummary {
  tasks: TaskMetrics | null;
  logTruncated: boolean;
  totals: TelemetryBucket;
  byProvider: Record<string, TelemetryBucket>;
  byFamily: Record<string, TelemetryBucket>;
  byRole: Record<string, TelemetryBucket>;
  byWorker: Record<string, TelemetryBucket>;
  byCohort: Record<string, TelemetryBucket>;
  skippedLines: number;
}

export interface TelemetryDiffCounts {
  filesChanged: number;
  testsAdded: number;
}

const DISPOSITIONS: OrchestrationTelemetryDisposition[] = ["completed", "failed", "blocked", "selected", "discarded"];
export const DEFAULT_TELEMETRY_SCORE_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1_000;
export const DEFAULT_TELEMETRY_SCORE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1_000;
export const DEFAULT_TELEMETRY_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
export const DEFAULT_TELEMETRY_RETENTION_RECORDS = 10_000;

export function appendOrchestrationTelemetry(
  record: OrchestrationRunTelemetryRecord,
  opts: { logPath?: string; fsync?: boolean } = {},
): void {
  const logPath = opts.logPath ?? ORCHESTRATION_TELEMETRY_LOG;
  const sanitized = sanitizeTelemetryRecord(record);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const existed = fs.existsSync(logPath);
  const fd = fs.openSync(logPath, "a", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(sanitized)}\n`);
    if (opts.fsync !== false) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) fs.chmodSync(logPath, 0o600);
}

export function readOrchestrationTelemetry(
  logPath = ORCHESTRATION_TELEMETRY_LOG,
  opts: TelemetryReadOptions = {},
): TelemetryReadResult {
  let raw: string, truncated: boolean;
  try {
    ({ raw, truncated } = readTelemetryLog(logPath, opts));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { records: [], skippedLines: 0 };
    throw err;
  }
  const records: OrchestrationRunTelemetryRecord[] = [];
  let skippedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(sanitizeTelemetryRecord(JSON.parse(line)));
    } catch {
      skippedLines += 1;
    }
  }
  if (typeof opts.maxRecords === "number" && Number.isFinite(opts.maxRecords) && opts.maxRecords >= 0 && records.length > opts.maxRecords) {
    records.splice(0, records.length - Math.floor(opts.maxRecords));
    truncated = true;
  }
  return { records, skippedLines, ...(truncated ? { truncated } : {}) };
}

export function summarizeOrchestrationTelemetry(read: TelemetryReadResult, outcomes?: PatchOutcomes): OrchestrationTelemetrySummary {
  const summary: OrchestrationTelemetrySummary = {
    tasks: null, logTruncated: !!read.truncated,
    totals: emptyBucket(),
    byProvider: {},
    byFamily: {},
    byRole: {},
    byWorker: {}, byCohort: {},
    skippedLines: read.skippedLines,
  };
  const turns = new Map<string, OrchestrationRunTelemetryRecord>();
  const choices = new Map<string, string>();
  for (const [index, record] of read.records.entries()) {
    const key = record.lease_id && record.session_id ? JSON.stringify([record.task_id, record.coordinator_id,
      record.lease_id, record.session_id, record.worker_id, record.role]) : String(index);
    if (record.disposition === "selected" || record.disposition === "discarded") {
      choices.set(key, record.disposition);
    } else {
      const prior = turns.get(key);
      // Host follow-up observations for a retained turn can amend regression
      // metadata without replacing the original dispatch or its charges.
      if (prior && record.regressions != null && record.contract_id && record.contract_id === prior.contract_id
        && record.run_id && record.run_id === prior.run_id && Date.parse(record.timestamp) > Date.parse(prior.timestamp)) {
        turns.set(key, { ...prior, regressions: record.regressions });
      } else turns.set(key, record);
    }
  }
  if (outcomes?.cohort) summary.tasks = measureTasks(outcomes.cohort, turns.values());
  const attributed = new Set<string>();
  for (const [key, record] of turns) {
    const id = record.session_id;
    const match = id ? outcomes?.get(id) : undefined;
    const outcome = id && !attributed.has(id) && match && (!match.turn || matchesTurn(match.turn, record)) ? match : undefined;
    if (outcome && id) attributed.add(id);
    // Aggregate role charges spanning multiple engines cannot be assigned
    // in full to either an initially requested or a final provider.
    const provider = (record.provider_transitions ?? 0) > 0 ? "mixed" : record.effective_engine ?? record.provider;
    const cohort = [record.role, record.task_class, provider,
      record.requested_model, record.resolved_model, record.model_revision, record.host, record.adapter_version,
      record.transport, record.effort, record.context_policy, record.tool_config_hash, record.skill_config_hash, record.billing_route, record.strategy ?? record.mode, outcome?.repository, outcome?.comparison ?? outcome?.policy]
      .map(value => value && /^[a-zA-Z0-9_.:/@+-]{1,160}$/.test(value) ? value : "unknown").join(" / ");
    const groups = [summary.totals];
    for (const [group, name] of [[summary.byProvider, provider], [summary.byFamily, provider === record.provider ? record.family : "unknown"],
      [summary.byRole, record.role], [summary.byWorker, record.worker_id], [summary.byCohort, cohort]] as const) {
      // Provider and worker totals include every observation. Only build
      // cohorts require a separately reported immutable deployment.
      if (group === summary.byCohort && (provider === "mixed" || !immutableRevision(record.model_revision))) continue;
      const label = Object.hasOwn(group, name) || !(name in group) ? name : "unknown";
      groups.push(group[label] ??= emptyBucket());
    }
    for (const bucket of groups) {
      addToBucket(bucket, record);
      const choice = choices.get(key);
      if (choice && choice !== record.disposition) bucket.dispositions[choice] = (bucket.dispositions[choice] ?? 0) + 1;
      if (!outcome || outcome.submitted === false) continue;
      if (outcome.candidateStatus === "passed" || outcome.candidateStatus === "failed") bucket.candidateConclusive++;
      if (outcome.candidateStatus === "passed") bucket.candidateVerified++;
      if (outcome.selected) bucket.selected++;
      bucket.eligible++;
      if (outcome.status === "passed" || outcome.status === "failed") bucket.conclusive++;
      else bucket.unknown++;
      if (outcome.status === "passed") bucket.verified++;
      if (outcome.blocker) bucket.reviewBlockers++;
      if (outcome.first ?? (outcome.revision === 1)) {
        bucket.firstSubmitted++;
        if (outcome.status === "passed" && !outcome.executionFailed) bucket.firstResolved++;
      } else if (outcome.rework ?? (outcome.revision > 1)) bucket.rework++;
      if (outcome.latency !== null) {
        bucket.totalEndToEndMs += outcome.latency;
        bucket.endToEndSamples++;
      }
    }
  }
  finalizeBucket(summary.totals);
  summary.totals.firstPassResolution = summary.tasks?.firstPassResolution ?? null;
  for (const group of [summary.byProvider, summary.byFamily, summary.byRole, summary.byWorker, summary.byCohort]) {
    for (const bucket of Object.values(group)) finalizeBucket(bucket);
  }
  return summary;
}

export function computeWorkerScores(records: OrchestrationRunTelemetryRecord[], opts?: TelemetryScoreOptions): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const record of records) {
    const score = scoreRecord(record) * scoreWeight(record, opts);
    if (score === 0) continue;
    scores[record.worker_id] = rounded((scores[record.worker_id] ?? 0) + score);
  }
  return scores;
}

export function pruneOrchestrationTelemetry(opts: TelemetryPruneOptions = {}): TelemetryPruneResult {
  const logPath = opts.logPath ?? ORCHESTRATION_TELEMETRY_LOG;
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kept: 0, removed: 0, skippedLines: 0 };
    throw err;
  }

  const nowMs = (opts.now ?? new Date()).getTime();
  const maxAgeMs = saneNonNegative(opts.maxAgeMs, DEFAULT_TELEMETRY_RETENTION_MS);
  const maxRecords = Math.max(0, Math.floor(saneNonNegative(opts.maxRecords, DEFAULT_TELEMETRY_RETENTION_RECORDS)));
  const cutoffMs = nowMs - maxAgeMs;
  const records: OrchestrationRunTelemetryRecord[] = [];
  let skippedLines = 0;
  let parsedLines = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    parsedLines += 1;
    try {
      const record = sanitizeTelemetryRecord(JSON.parse(line));
      const timestampMs = Date.parse(record.timestamp);
      if (!Number.isFinite(timestampMs) || timestampMs < cutoffMs) continue;
      records.push(record);
    } catch {
      skippedLines += 1;
    }
  }

  if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
  const next = records.map((record) => JSON.stringify(record)).join("\n");
  fs.writeFileSync(logPath, next ? `${next}\n` : "", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(logPath, 0o600);
  return {
    kept: records.length,
    removed: Math.max(0, parsedLines - skippedLines - records.length),
    skippedLines,
  };
}

export function telemetryCountsFromDiff(diff: string): TelemetryDiffCounts {
  const changed = changedFilesFromDiff(diff);
  return {
    filesChanged: changed.length,
    testsAdded: changed.filter(isTestPath).length,
  };
}

export function sanitizeTelemetryRecord(raw: unknown): OrchestrationRunTelemetryRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("telemetry record must be an object");
  const value = raw as Record<string, unknown>;
  const disposition = stringField(value, "disposition") as OrchestrationTelemetryDisposition;
  if (!DISPOSITIONS.includes(disposition)) throw new Error(`invalid telemetry disposition: ${disposition}`);
  const coordinator = stringField(value, "coordinator_id");
  const provider = stringField(value, "provider");
  const effective = nullableString(value, "effective_engine");
  // Older board callbacks wrote context occupancy to tokens and subscription
  // equivalents to cost. Normalize on reads (including retention rewrites).
  const occupancy = coordinator.startsWith("ticket-dispatch:") && value.input_tokens == null && value.output_tokens == null;
  // A mixed trace accounts for each segment separately. Normalizing it
  // again would discard API charges when it returns to a subscription.
  const route = nullableString(value, "billing_route") ?? "unknown";
  if (!["unknown", "local", "subscription", "metered", "mixed"].includes(route)) throw Error("Invalid billing route");
  // Only legacy logs overloaded cost with subscription equivalents. A name
  // is never evidence for the route or an immutable model snapshot.
  const legacy = value.billing_route == null;
  const isSubscriptionProvider = (p: string) => ["claude", "codex", "antigravity", "muse"].includes(p);
  const split = (nullableInteger(value, "provider_transitions") ?? 0) > 0
    && Array.isArray(value.provider_path) && value.provider_path.some(p => typeof p === "string" && !isSubscriptionProvider(p));
  const subscription = legacy && !split && (isSubscriptionProvider(provider) || (!!effective && isSubscriptionProvider(effective)));
  const cost = nullableNumber(value, "cost");
  const tokens = nullableInteger(value, "tokens");
  return {
    task_id: stringField(value, "task_id"),
    coordinator_id: coordinator,
    session_id: nullableString(value, "session_id"),
    lease_id: nullableString(value, "lease_id"),
    worker_id: stringField(value, "worker_id"),
    provider,
    family: stringField(value, "family"),
    model: nullableString(value, "model"),
    role: stringField(value, "role"),
    mode: stringField(value, "mode"),
    source: stringField(value, "source"),
    cost: subscription ? null : cost,
    latency_ms: nullableNumber(value, "latency_ms"),
    tokens: occupancy ? null : tokens,
    estimated_cost: nullableNumber(value, "estimated_cost") ?? (subscription ? cost : null),
    contract_id: nullableString(value, "contract_id"),
    run_id: nullableString(value, "run_id"),
    tool_config_hash: nullableString(value, "tool_config_hash"),
    skill_config_hash: nullableString(value, "skill_config_hash"),
    context_policy: nullableString(value, "context_policy"),
    requested_model: nullableString(value, "requested_model"),
    model_revision: legacy ? null : immutableRevision(nullableString(value, "model_revision")),
    adapter_version: nullableString(value, "adapter_version"),
    effort: nullableString(value, "effort"),
    transport: nullableString(value, "transport"),
    billing_route: route,
    billing_complete: nullableBoolean(value, "billing_complete") === true && cost != null,
    capacity_reset_at: nullableString(value, "capacity_reset_at"),
    host: nullableString(value, "host"),
    rate_limit_reset_at: nullableString(value, "rate_limit_reset_at"),
    cached_input_tokens: nullableInteger(value, "cached_input_tokens"),
    reasoning_tokens: nullableInteger(value, "reasoning_tokens"),
    agent_turns: nullableInteger(value, "agent_turns"),
    tool_calls: nullableInteger(value, "tool_calls"),
    rate_limit_events: nullableInteger(value, "rate_limit_events"),
    auxiliary_calls: nullableInteger(value, "auxiliary_calls"),
    provider_transitions: nullableInteger(value, "provider_transitions"),
    local_compute_ms: nullableNumber(value, "local_compute_ms"),
    subscription_utilization: percentage(value, "subscription_utilization"),
    subscription_headroom: percentage(value, "subscription_headroom"),
    provider_path: Array.isArray(value.provider_path) && value.provider_path.length <= 64
      && value.provider_path.every(v => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(v)) ? value.provider_path : undefined,
    usage_partial: nullableBoolean(value, "usage_partial") ?? undefined,
    shadow_route: parseShadowRecommendation(value.shadow_route),
    context_tokens: nullableInteger(value, "context_tokens") ?? (occupancy ? tokens : null),
    input_tokens: nullableInteger(value, "input_tokens"),
    output_tokens: nullableInteger(value, "output_tokens"),
    effective_engine: effective,
    resolved_model: nullableString(value, "resolved_model"),
    strategy: nullableString(value, "strategy"),
    task_class: nullableString(value, "task_class"),
    files_changed: nullableInteger(value, "files_changed"),
    tests_added: nullableInteger(value, "tests_added"),
    tests_passed: nullableBoolean(value, "tests_passed"),
    review_blockers: nullableInteger(value, "review_blockers"),
    human_edits: nullableInteger(value, "human_edits"),
    regressions: nullableInteger(value, "regressions"),
    disposition,
    timestamp: stringField(value, "timestamp"),
  };
}

function addToBucket(bucket: TelemetryBucket, record: OrchestrationRunTelemetryRecord): void {
  if (record.cached_input_tokens != null) { bucket.cachedInputSamples++; bucket.cachedInputTokens += record.cached_input_tokens; }
  if (record.reasoning_tokens != null) { bucket.reasoningSamples++; bucket.reasoningTokens += record.reasoning_tokens; }
  if (record.agent_turns != null) { bucket.turnSamples++; bucket.agentTurns += record.agent_turns; }
  if (record.tool_calls != null) { bucket.toolSamples++; bucket.toolCalls += record.tool_calls; }
  if (record.rate_limit_events != null) { bucket.rateLimitSamples++; bucket.rateLimitEvents += record.rate_limit_events; }
  if (record.auxiliary_calls != null) { bucket.auxiliarySamples++; bucket.auxiliaryCalls += record.auxiliary_calls; }
  if (record.local_compute_ms != null) { bucket.computeSamples++; bucket.localComputeMs += record.local_compute_ms; }
  if (record.provider_transitions != null) { bucket.transitionSamples++; bucket.providerTransitions += record.provider_transitions; }
  if (record.context_tokens != null) {
    bucket.contextSamples++;
    bucket.peakContextTokens = Math.max(bucket.peakContextTokens ?? 0, record.context_tokens);
  }
  if (!record.billing_route || record.billing_route === "unknown") bucket.unknownBilling++;
  if (record.usage_partial) bucket.usagePartial++;
  if (record.subscription_headroom != null || record.subscription_utilization != null) {
    bucket.latestSubscriptionHeadroom = record.subscription_headroom ?? null;
    bucket.latestSubscriptionUtilization = record.subscription_utilization ?? null;
    bucket.latestCapacityResetAt = record.capacity_reset_at ?? null;
  }
  if (record.rate_limit_reset_at) bucket.latestResetAt = record.rate_limit_reset_at;
  bucket.count += 1;
  if (record.cost != null) bucket.costSamples++;
  if (record.latency_ms != null) bucket.latencySamples++;
  if (record.tokens != null) bucket.tokenSamples++;
  if (record.input_tokens != null) { bucket.inputSamples++; bucket.inputTokens += record.input_tokens; }
  if (record.output_tokens != null) { bucket.outputSamples++; bucket.outputTokens += record.output_tokens; }
  if (record.estimated_cost != null) { bucket.estimateSamples++; bucket.estimatedCost += record.estimated_cost; }
  bucket.dispositions[record.disposition] = (bucket.dispositions[record.disposition] ?? 0) + 1;
  if (record.cost !== null) bucket.totalCost += record.cost;
  if (record.latency_ms !== null) bucket.totalLatencyMs += record.latency_ms;
  if (record.tokens !== null) bucket.totalTokens += record.tokens;
  if (record.files_changed !== null) bucket.filesChanged += record.files_changed;
  if (record.tests_added !== null) bucket.testsAdded += record.tests_added;
  if (record.tests_passed === true) bucket.testsPassed += 1;
  if (record.review_blockers !== null) bucket.reviewBlockers += record.review_blockers;
  if (record.human_edits !== null) bucket.humanEdits += record.human_edits;
  if (record.regressions != null) { bucket.regressionSamples++; bucket.regressions += record.regressions; }
  bucket.score += scoreRecord(record);
}

function finalizeBucket(bucket: TelemetryBucket): void {
  bucket.coverage = bucket.eligible ? rounded(bucket.conclusive / bucket.eligible) : null;
  bucket.passRate = bucket.conclusive ? rounded(bucket.verified / bucket.conclusive) : null;
  bucket.firstSubmissionSuccess = bucket.firstSubmitted ? rounded(bucket.firstResolved / bucket.firstSubmitted) : null;
  bucket.avgCost = bucket.costSamples > 0 ? rounded(bucket.totalCost / bucket.costSamples) : null;
  bucket.avgLatencyMs = bucket.latencySamples > 0 ? rounded(bucket.totalLatencyMs / bucket.latencySamples) : null;
  bucket.avgTokens = bucket.tokenSamples > 0 ? rounded(bucket.totalTokens / bucket.tokenSamples) : null;
}

function emptyBucket(): TelemetryBucket {
  return {
    cachedInputTokens: 0, cachedInputSamples: 0,
    reasoningTokens: 0, reasoningSamples: 0,
    agentTurns: 0, turnSamples: 0,
    toolCalls: 0, toolSamples: 0,
    rateLimitEvents: 0, rateLimitSamples: 0,
    auxiliaryCalls: 0, auxiliarySamples: 0,
    localComputeMs: 0, computeSamples: 0,
    providerTransitions: 0, transitionSamples: 0,
    firstSubmissionSuccess: null, candidateConclusive: 0, candidateVerified: 0, selected: 0,
    contextSamples: 0, peakContextTokens: null, usagePartial: 0,
    unknownBilling: 0, latestCapacityResetAt: null,
    latestSubscriptionUtilization: null, latestSubscriptionHeadroom: null, latestResetAt: null,
    count: 0,
    dispositions: {},
    totalCost: 0,
    avgCost: null,
    totalLatencyMs: 0,
    avgLatencyMs: null,
    totalTokens: 0,
    avgTokens: null,
    filesChanged: 0,
    testsAdded: 0,
    testsPassed: 0,
    reviewBlockers: 0,
    humanEdits: 0,
    regressions: 0,
    score: 0, regressionSamples: 0, costSamples: 0, latencySamples: 0, tokenSamples: 0,
    eligible: 0, conclusive: 0, verified: 0, unknown: 0, firstSubmitted: 0, firstResolved: 0, rework: 0,
    coverage: null, passRate: null, firstPassResolution: null, inputTokens: 0, outputTokens: 0,
    inputSamples: 0, outputSamples: 0, totalEndToEndMs: 0, endToEndSamples: 0, estimatedCost: 0, estimateSamples: 0,
  };
}

function scoreRecord(record: OrchestrationRunTelemetryRecord): number {
  const base = record.disposition === "selected" ? 2
    : record.disposition === "completed" ? 1
      : record.disposition === "discarded" || record.disposition === "blocked" ? -1
        : -2;
  return base - (record.review_blockers ?? 0) - (record.regressions ?? 0) * 2;
}

function scoreWeight(record: OrchestrationRunTelemetryRecord, opts: TelemetryScoreOptions | undefined): number {
  if (!opts) return 1;
  const timestampMs = Date.parse(record.timestamp);
  if (!Number.isFinite(timestampMs)) return 0;
  const nowMs = opts.now?.getTime() ?? Date.now();
  const ageMs = Math.max(0, nowMs - timestampMs);
  const maxAgeMs = sanePositive(opts.maxAgeMs, DEFAULT_TELEMETRY_SCORE_MAX_AGE_MS);
  if (ageMs > maxAgeMs) return 0;
  const halfLifeMs = sanePositive(opts.halfLifeMs, DEFAULT_TELEMETRY_SCORE_HALF_LIFE_MS);
  return Math.pow(0.5, ageMs / halfLifeMs);
}

function sanePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function saneNonNegative(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function changedFilesFromDiff(diff: string): string[] {
  const files = new Set<string>();
  let inUntracked = false;
  for (const line of diff.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match?.[2]) files.add(match[2]);
    if (line === "Untracked files:") {
      inUntracked = true;
      continue;
    }
    if (inUntracked && line.startsWith("  ") && line.trim()) files.add(line.trim());
  }
  return [...files].sort();
}

function isTestPath(filePath: string): boolean {
  return /(^|\/)(__tests__|tests?)\//i.test(filePath) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
}

function readTelemetryLog(logPath: string, opts: TelemetryReadOptions) {
  const maxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.floor(opts.maxBytes)
    : undefined;
  if (!maxBytes) return { raw: fs.readFileSync(logPath, "utf-8"), truncated: false };
  const stat = fs.statSync(logPath);
  if (stat.size <= maxBytes) return { raw: fs.readFileSync(logPath, "utf-8"), truncated: false };
  const start = stat.size - maxBytes;
  const fd = fs.openSync(logPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start - 1);
    const raw = buffer.subarray(0, bytesRead).toString("utf-8");
    return { raw: raw.replace(/^[^\n]*(?:\r?\n|$)/, ""), truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string" || !field.trim()) throw new Error(`telemetry ${key} must be a non-empty string`);
  return field;
}

function nullableString(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  if (field === null || field === undefined) return null;
  if (typeof field !== "string") throw new Error(`telemetry ${key} must be a string or null`);
  return field;
}

function nullableNumber(value: Record<string, unknown>, key: string): number | null {
  const field = value[key];
  if (field === null || field === undefined) return null;
  if (typeof field !== "number" || !Number.isFinite(field) || field < 0) throw new Error(`telemetry ${key} must be nonnegative and finite or null`);
  return field;
}

function percentage(value: Record<string, unknown>, key: string) {
  const field = nullableNumber(value, key);
  if (field != null && (field < 0 || field > 100)) throw new Error("Invalid subscription percentage");
  return field;
}

function nullableInteger(value: Record<string, unknown>, key: string): number | null {
  const field = nullableNumber(value, key);
  if (field !== null && !Number.isSafeInteger(field)) throw new Error(`telemetry ${key} must be an integer or null`);
  return field;
}

function nullableBoolean(value: Record<string, unknown>, key: string): boolean | null {
  const field = value[key];
  if (field === null || field === undefined) return null;
  if (typeof field !== "boolean") throw new Error(`telemetry ${key} must be a boolean or null`);
  return field;
}

function rounded(value: number): number {
  return Math.round(value * 1000) / 1000;
}
