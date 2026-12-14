import type { ApiContext } from "../gateway/api/context.js";
import { comparisonKey } from "./contracts/comparison.js";
import { isKnownEngine, peekModelRegistry, type EngineName } from "../shared/models.js";
import type { BoundContract } from "./contracts/store.js";
import { matchesTurn } from "./contracts/task-metrics.js";
import { allocatedProvider, confirmedFamily, immutableRevision, turnUsage } from "./provenance.js";
import { isReviewerRole } from "./role-kinds.js";
import { readOrchestrationTelemetry } from "./telemetry.js";
import {
  SHADOW_AGE_MS, parseShadowRecommendation, recommendShadowRoute, type ShadowCandidate, type ShadowSample,
} from "./shadow-routing.js";
import type { Lease, Worker } from "./types.js";

interface Observation {
  context: ApiContext;
  lease: Lease;
  worker: Worker;
  bound?: BoundContract;
  model?: string | null;
}

function hostPriority(host: string) {
  switch (host) {
    case "codex": return 0;
    case "claude": return 1;
    case "antigravity": return 2;
    default: return 3;
  }
}

function qualify({ context, lease, bound, model }: Observation): ShadowCandidate[] {
  const runtime = context.orchestration?.runtime;
  const registry = peekModelRegistry();
  const contract = bound?.contract;
  if (!runtime || !registry || !contract) return [];
  const role = runtime.config.roles.find(r => r.id === lease.role);
  // Patch validation gives evidence about implementations, never reviewer accuracy.
  if (!role || isReviewerRole(lease.role, role)) return [];
  const config = context.getConfig();
  const allowed = contract.routing?.allowedWorkerIds;
  const modelFor = (provider: EngineName) =>
    contract.routing?.model ?? model ?? config.engines[provider]?.model ?? registry[provider]?.defaultModel;
  const independent = contract.review?.independence === "different_family_required" || contract.mode === "dual_lane";
  const workers = runtime.config.workers;
  const peerId = independent && runtime.listAllocations().find(a => a.leases.some(l => l.leaseId === lease.leaseId))
    ?.leases.find(l => l.leaseId !== lease.leaseId)?.workerId;
  const peer = workers.find(w => w.id === peerId);
  const peerModel = peer && isKnownEngine(peer.provider) ? modelFor(peer.provider) : undefined;
  const peerFamily = peer && peerModel && confirmedFamily(peer, workers, peerModel);
  if (independent && !peerFamily) return [];
  return runtime.shadowCandidates(lease.leaseId, allowed).flatMap(({ worker, status }) => {
    const { provider } = worker;
    if (!isKnownEngine(provider) || !status || status.engine !== provider
      || status.stale || status.estimated || status.source !== "live" || status.remainingPercent == null) return [];
    const entry = registry[provider];
    const engine = context.ptyViewEngines?.[provider] ?? context.sessionManager.getEngine(provider);
    if (!entry?.available || engine?.name !== provider || !config.engines[provider]) return [];
    if ((worker.workspacePolicy === "read_only" || role.toolPolicy === "read_only")
      && !engine.executionCapabilities?.readOnly) return [];
    const target = modelFor(provider);
    const info = entry.models.find(m => m.id === target);
    const effort = contract.routing?.effortLevel;
    if (!info || (effort && (!info.supportsEffort || !info.effortLevels.includes(effort)))) return [];
    if (contract.estimatedContextTokens && (info.contextWindow ?? 0) < contract.estimatedContextTokens) return [];
    if (independent) {
      const family = confirmedFamily(worker, workers, info.id);
      if (!family || family === peerFamily || provider === peer?.provider
        || info.id.toLowerCase() === peerModel?.toLowerCase()) return [];
    }
    return [{
      workerId: worker.id, provider, model: info.id, modelRevision: immutableRevision(info.modelRevision) ?? undefined, host: engine.name, eligible: true,
      adapterVersion: engine.adapterVersion,
      capacity: status.state, remainingPercent: status.remainingPercent,
      resetAtMs: status.resetsAt == null ? undefined : status.resetsAt * 1000,
    }];
  }).sort((a, b) => hostPriority(a.host) - hostPriority(b.host));
}

// Start from dispatched attempts. A missing, duplicate or contradictory log
// entry reduces coverage instead of dropping the worker's assignment.
function history({ context, lease, bound }: Observation, candidates: ShadowCandidate[], policy: string): ShadowSample[] {
  const runtime = context.orchestration?.runtime;
  if (!runtime || !bound) return [];
  const { records, skippedLines } = readOrchestrationTelemetry(context.orchestration?.telemetryLogPath,
    { maxBytes: 1 << 20, maxRecords: 1_000 });
  const outcomes = runtime.getStore().contracts.outcomes({ limit: 100 });
  const page = outcomes.cohort;
  if (page?.page.budgetLimited || (page?.page.nextOffset != null
    && (page.tasks.at(-1)?.admittedAt ?? Infinity) >= Date.now() - SHADOW_AGE_MS)) return [];
  const bySession = new Map<string, typeof records[number] | null>();
  for (const r of records) {
    if (!r.session_id || r.disposition === "selected" || r.disposition === "discarded") continue;
    bySession.set(r.session_id, bySession.has(r.session_id) ? null : r);
  }
  const samples: ShadowSample[] = [];
  for (const [session, outcome] of outcomes) {
    const turn = outcome.turn;
    if (!turn?.workerId || !turn.leaseId || turn.taskId === lease.taskId) continue;
    const worker = candidates.find(c => c.workerId === turn.workerId);
    if (!worker || (outcome.comparison && outcome.taskClass !== bound.contract.taskClass)) continue;
    if (!outcome.taskHash || !outcome.taskClass || !outcome.observedAt || !outcome.repository || !outcome.comparison) return [];
    if (outcome.mode !== bound.contract.mode || outcome.taskClass !== bound.contract.taskClass
      || outcome.comparison !== policy || (turn.role && turn.role !== lease.role)) continue;
    const r = bySession.get(session);
    const trace = outcome.provenance;
    const usage = trace && turnUsage(trace);
    const matched = !skippedLines && r && trace && usage && r.contract_id && r.lease_id && matchesTurn(turn, r)
      && r.task_class === outcome.taskClass && r.mode === outcome.mode && r.role === lease.role
      && trace.sessionId === session && trace.workerId === worker.workerId && trace.role === lease.role
      && trace.requestedProvider === worker.provider && r.provider === worker.provider && allocatedProvider(trace)
      && r.effective_engine === r.provider && r.provider_transitions === 0 && !r.provider_path?.some(p => p !== r.provider)
      && usage.host === r.host && r.host === worker.host && usage.resolved_model === r.resolved_model
      && usage.model_revision === r.model_revision && usage.adapter_version === r.adapter_version
      && usage.tool_config_hash === r.tool_config_hash && usage.skill_config_hash === r.skill_config_hash
      && usage.context_policy === r.context_policy && usage.transport === r.transport && usage.effort === r.effort
      && usage.billing_complete === r.billing_complete && usage.billing_route === r.billing_route
      && usage.estimated_cost === r.estimated_cost && usage.cost === r.cost && usage.input_tokens === r.input_tokens && usage.output_tokens === r.output_tokens
      && usage.usage_partial === r.usage_partial;
    const knownBuild = matched && usage.model_revision && worker.modelRevision && trace.turns.every(t => t.model === r.resolved_model);
    // Only an independently identified different configuration can start a
    // separate comparison period. Unknown identities remain in the population.
    if (knownBuild && (usage.model_revision !== worker.modelRevision || usage.adapter_version !== (worker.adapterVersion ?? null)
      || (trace.requestedModel ?? usage.resolved_model) !== worker.model)) continue;
    const completed = trace?.turns.at(-1)?.outcome === "completed";
    const failed = outcome.implementationFailed || (matched && !completed);
    const externalFailure = outcome.executionFailed && !failed;
    const uncertain = !matched || externalFailure || outcome.status === "stale" || outcome.cancelled || outcome.blocked
      || outcome.interrupted || (outcome.submitted && !failed && outcome.status !== "passed" && outcome.status !== "failed");
    samples.push({
      ...worker, taskId: outcome.taskHash, role: lease.role, taskClass: outcome.taskClass, policy,
      repository: outcome.repository, at: outcome.observedAt, revision: outcome.revision, rework: outcome.rework,
      incomparable: !knownBuild || usage.billing_route === "mixed",
      configuration: matched ? JSON.stringify([usage.transport, usage.effort, usage.billing_route, usage.resolved_model,
        usage.context_policy, usage.skill_config_hash, usage.tool_config_hash, r.strategy]) : undefined,
      submitted: !!outcome.submitted, uncertain: !!uncertain, executionFailed: !!failed,
      cancelled: outcome.cancelled, blocked: outcome.blocked || r?.disposition === "blocked", interrupted: outcome.interrupted,
      verified: outcome.status === "passed", passed: !!outcome.submitted && outcome.status === "passed" && !failed && !uncertain,
      externalFailure: !!externalFailure, tokens: matched ? usage.tokens : null,
      subscription: !!matched && usage.billing_route === "subscription", latencyMs: outcome.latency,
      cost: matched && r.mode === "single_worker" && r.billing_complete ? r.cost : null,
    });
  }
  return samples;
}

/** A failed observation only records abstention. It cannot change or reject a lease. */
export function observeShadowRoute(opts: Observation) {
  if (process.env.CUTTLEFISH_SHADOW_ROUTING !== "1") return;
  const { worker, lease, bound } = opts;
  const contract = bound?.contract;
  const input = {
    now: Date.now(), actual: worker.id, role: lease.role,
    taskClass: contract?.taskClass ?? "", repository: bound?.repositoryKind ?? "", policy: "",
    candidates: [], samples: [],
  };
  try {
    if (bound?.project && bound.routingConfig && contract && input.taskClass && input.repository && contract.completionPolicy === "evidence_required") {
      const candidates = qualify(opts);
      if (candidates.length > 1 && candidates.some(c => c.workerId === worker.id)) {
        const policy = comparisonKey(contract, bound.project, bound.routingConfig);
        return parseShadowRecommendation(recommendShadowRoute({ ...input, candidates, policy, samples: history(opts, candidates, policy) }));
      }
    }
  } catch {
    // Do not leak paths, input text or internal errors into session telemetry.
  }
  return parseShadowRecommendation(recommendShadowRoute(input));
}
