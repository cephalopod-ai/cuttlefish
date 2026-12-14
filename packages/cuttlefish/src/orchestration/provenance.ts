import { canonicalSha256 } from "../shared/canonical-json.js";
import type { Engine, EngineRunOpts, EngineResult } from "../shared/types.js";
import { detectRateLimit } from "../shared/rateLimit.js";
import type { Worker } from "./types.js";

export interface EngineTurn {
  sessionId: string;
  provider: string;
  host: string;
  requestedModel: string | null;
  model: string | null;
  modelRevision?: string | null;
  adapterVersion?: string | null;
  transport?: string | null;
  effort?: string | null;
  skillConfigHash?: string | null;
  toolConfigHash?: string | null;
  contextPolicy?: string | null;
  billingRoute?: EngineResult["billingRoute"];
  measuredCost?: number | null;
  reason: string;
  started: string;
  finished: string;
  outcome: "completed" | "error" | "limited" | "threw";
  input: number | null;
  output: number | null;
  cached: number | null;
  reasoning: number | null;
  calls: number | null;
  turns: number | null;
  cost: number | null;
  duration: number | null;
  reset: string | null;
}

export type TurnObserver = (turn: EngineTurn) => void;
export interface RoleProvenance {
  workerId: string;
  role: string;
  sessionId: string;
  requestedProvider: string;
  requestedModel: string | null;
  family: string | null;
  turns: EngineTurn[];
  truncated?: boolean;
  review?: import("./contracts/review-findings.js").ReviewEvidence;
}

function modelIdentity(value?: string) {
  return value && /^[a-zA-Z0-9_.:/@+-]{1,160}$/.test(value) ? value : null;
}

function measured(value?: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// Observe inside the engine environment, including throws and retries. Never
// retain invocation arguments, native handles, error text or completion bodies.
export async function observedRun(observer: TurnObserver | undefined, provider: string, reason: string,
  engine: Engine, opts: EngineRunOpts) {
  if (!observer) return engine.run(opts);
  const started = new Date().toISOString();
  const host = engine.name;
  let result: EngineResult | undefined;
  let calls = 0;
  try {
    result = await engine.run({ ...opts, onStream: opts.onStream && (delta => {
      if (delta.type === "tool_use") calls++;
      opts.onStream!(delta);
    }) });
    return result;
  } finally {
    const usage = result?.tokenUsage;
    const reset = measured(result?.rateLimit?.resetsAt);
    observer({
      sessionId: opts.sessionId ?? "", provider, host, reason, started, finished: new Date().toISOString(),
      requestedModel: modelIdentity(opts.model), model: modelIdentity(result?.model),
      modelRevision: immutableRevision(result?.modelRevision),
      adapterVersion: modelIdentity(result?.adapterVersion ?? engine.adapterVersion), transport: modelIdentity(result?.transport),
      effort: modelIdentity(result?.effortLevel), billingRoute: result?.billingRoute ?? "unknown",
      measuredCost: measured(result?.measuredCost),
      skillConfigHash: result?.skillConfigHash && /^[a-f0-9]{64}$/.test(result.skillConfigHash) ? result.skillConfigHash : null,
      toolConfigHash: canonicalSha256({ flags: opts.cliFlags ?? [], readOnly: !!opts.restrictToJudgeOnly,
        mcpRequired: !!opts.requiresMcp, reported: result?.toolConfigHash ?? null }),
      contextPolicy: reason === "rate_limit" ? "handoff" : opts.resumeSessionId ? "resume" : opts.historyMessages ? "history" : "fresh",
      outcome: !result ? "threw" : detectRateLimit(result).limited ? "limited" : result.error ? "error" : "completed",
      calls: opts.onStream ? calls : null, turns: measured(result?.numTurns), duration: measured(result?.durationMs),
      input: measured(usage?.inputTokens), output: measured(usage?.outputTokens), cached: measured(usage?.cachedTokens),
      reasoning: measured(usage?.reasoningTokens), cost: measured(result?.cost),
      reset: reset && reset <= 8640000000000 ? new Date(reset * 1000).toISOString() : null,
    });
  }
}

export function confirmedFamily(worker: Worker, workers: Worker[], key: string | null) {
  const family = worker.family.trim().toLowerCase();
  // A scheduler label alone cannot establish the identity of a resolved model.
  if (!key || /^(unknown|auto|default|other|mixed|unspecified|n\/a|latest|local)?$/i.test(key.trim())
    || !worker.modelFamilies || !Object.hasOwn(worker.modelFamilies, key)
    || worker.modelFamilies[key]?.trim().toLowerCase() !== family
    || /^(unknown|auto|default|other|mixed|unspecified|n\/a|local)?$/.test(family)) return null;
  return workers.every(w => !w.modelFamilies || !Object.hasOwn(w.modelFamilies, key)
    || w.modelFamilies[key].trim().toLowerCase() === family) ? family : null;
}

export function immutableRevision(value?: string | null) {
  return value && !/(^|[:/@-])(auto|latest|default|unknown)$/i.test(value) ? modelIdentity(value) : null;
}

export function traceRole(worker: Worker, workers: Worker[], sessionId: string, role: string, model?: string) {
  const record: RoleProvenance = { workerId: worker.id, requestedProvider: worker.provider, requestedModel: modelIdentity(model),
    sessionId, role, family: null, turns: [] };
  const observe: TurnObserver = turn => {
    if (turn.sessionId !== sessionId) return;
    if (record.turns.length === 64) { record.truncated = true; return; }
    record.turns.push({ ...turn, toolConfigHash: canonicalSha256({ tools: worker.tools, workspace: worker.workspacePolicy,
      invocation: turn.toolConfigHash }) });
    record.requestedModel ??= record.turns[0].requestedModel;
    const family = confirmedFamily(worker, workers, turn.model);
    record.family = family && (record.turns.length === 1 || record.family === family) ? family : null;
  };
  return { record, observe };
}

export function allocatedProvider(trace: RoleProvenance) {
  return !trace.truncated && trace.turns.length > 0 && trace.turns.every(t =>
    t.sessionId === trace.sessionId && t.provider === trace.requestedProvider && t.host === trace.requestedProvider);
}

export function independentFamilies(a: RoleProvenance, b: RoleProvenance) {
  return allocatedProvider(a) && allocatedProvider(b) && !!a.family && !!b.family && a.family !== b.family && a.requestedProvider !== b.requestedProvider
    && a.turns.every(t => t.model && b.turns.every(u => u.model && t.model?.toLowerCase() !== u.model.toLowerCase()));
}

export function turnUsage(trace: RoleProvenance) {
  const turns = trace.turns;
  const total = (field: "input" | "output" | "cached" | "reasoning" | "calls" | "turns" | "cost" | "duration") =>
    !turns.length || trace.truncated || turns.some(t => t[field] == null) ? null : turns.reduce((s, t) => s + t[field]!, 0);
  const path = [trace.requestedProvider];
  for (const turn of turns) if (turn.provider !== path.at(-1)) path.push(turn.provider);
  const input = total("input"), output = total("output");
  const last = turns.at(-1);
  const routes = new Set(turns.map(t => t.billingRoute ?? "unknown"));
  const route = !last || trace.truncated || routes.has("unknown") ? "unknown"
    : routes.size > 1 ? "mixed" : last.billingRoute!;
  const estimates = turns.filter(t => t.measuredCost == null && t.cost != null);
  const measuredTurns = turns.filter(t => t.measuredCost != null);
  const revision = immutableRevision(last?.modelRevision);
  const sameBuild = !trace.truncated && turns.every(t => t.provider === last?.provider && t.model === last?.model
    && t.modelRevision === revision && t.effort === last?.effort && t.transport === last?.transport
    && t.skillConfigHash === last?.skillConfigHash && t.toolConfigHash === last?.toolConfigHash
    && t.contextPolicy === last?.contextPolicy && t.adapterVersion === last?.adapterVersion && t.host === last?.host);
  return {
    requested_model: trace.requestedModel, adapter_version: last?.adapterVersion ?? null,
    tool_config_hash: last?.toolConfigHash ?? null, skill_config_hash: last?.skillConfigHash ?? null,
    context_policy: last?.contextPolicy ?? null,
    transport: last?.transport ?? null, effort: last?.effort ?? null,
    billing_route: route, billing_complete: !!last && !trace.truncated && measuredTurns.length === turns.length,
    host: last?.host ?? null, resolved_model: last?.model ?? null, model_revision: sameBuild ? revision : null,
    provider_path: path, provider_transitions: last && !trace.truncated ? path.length - 1 : null,
    usage_partial: input == null || output == null, rate_limit_events: last && !trace.truncated ? turns.filter(t => t.outcome === "limited").length : null,
    rate_limit_reset_at: turns.slice().reverse().find(t => t.reset)?.reset ?? null,
    input_tokens: input, output_tokens: output, tokens: input != null && output != null ? input + output : null,
    cached_input_tokens: total("cached"), reasoning_tokens: total("reasoning"), tool_calls: total("calls"),
    agent_turns: total("turns"), latency_ms: total("duration"),
    cost: measuredTurns.length ? measuredTurns.reduce((sum, t) => sum + t.measuredCost!, 0) : null,
    estimated_cost: estimates.length ? estimates.reduce((sum, t) => sum + t.cost!, 0) : null,
  };
}
