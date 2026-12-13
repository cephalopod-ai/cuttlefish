import type { ApiContext } from "../gateway/api/context.js";
import { canonicalSha256 } from "../shared/canonical-json.js";
import { isKnownEngine, peekModelRegistry, type EngineName } from "../shared/models.js";
import type { BoundContract } from "./contracts/store.js";
import { matchesTurn } from "./contracts/task-metrics.js";
import { allocatedProvider, confirmedFamily, isSubscriptionProvider, turnUsage } from "./provenance.js";
import { isReviewerRole } from "./role-kinds.js";
import { readOrchestrationTelemetry } from "./telemetry.js";
import {
  parseShadowRecommendation, recommendShadowRoute, type ShadowCandidate, type ShadowSample,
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
      workerId: worker.id, provider, model: info.id, modelRevision: info.id, host: engine.name, eligible: true,
      subscription: isSubscriptionProvider(provider),
      capacity: status.state, remainingPercent: status.remainingPercent,
      resetAtMs: status.resetsAt == null ? undefined : status.resetsAt * 1000,
    }];
  }).sort((a, b) => hostPriority(a.host) - hostPriority(b.host));
}

function history({ context, lease, bound }: Observation): ShadowSample[] {
  const runtime = context.orchestration?.runtime;
  if (!runtime || !bound) return [];
  const { records, skippedLines } = readOrchestrationTelemetry(context.orchestration?.telemetryLogPath,
    { maxBytes: 1 << 20, maxRecords: 1_000 });
  if (!records.length || skippedLines) return [];
  const outcomes = runtime.getStore().contracts.outcomes({ limit: 100 });
  if (outcomes.cohort?.page.budgetLimited) return [];
  const seen = new Set<string>();
  const samples: ShadowSample[] = [];
  for (const r of records) {
    if (!r.session_id || r.mode !== bound.contract.mode || r.role !== lease.role
      || r.task_class !== bound.contract.taskClass || !r.task_class || r.task_id === lease.taskId) continue;
    const outcome = outcomes.get(r.session_id);
    if (!outcome?.turn || !outcome.taskHash || !outcome.repository || !outcome.submitted
      || outcome.taskClass !== r.task_class || outcome.mode !== r.mode || !outcome.observedAt
      || !r.contract_id || !r.lease_id || !matchesTurn(outcome.turn, r)) continue;
    if (seen.has(r.session_id)) return [];
    seen.add(r.session_id);
    if (outcome.status !== "passed" && outcome.status !== "failed") continue;
    // A telemetry line alone cannot establish execution identity or billing.
    const trace = outcome.provenance;
    if (outcome.executionFailed || !trace || !allocatedProvider(trace)
      || trace.sessionId !== r.session_id || trace.workerId !== r.worker_id || trace.role !== r.role
      || trace.requestedProvider !== r.provider || trace.turns.at(-1)?.outcome !== "completed"
      || trace.turns.some(t => !t.model || t.model !== r.resolved_model)) continue;
    const usage = turnUsage(trace);
    if (r.effective_engine !== r.provider || r.provider_transitions !== 0 || !r.host || !r.resolved_model
      || r.usage_partial !== false || usage.usage_partial || usage.host !== r.host || usage.model_revision !== r.model_revision
      || usage.cost !== r.cost || usage.input_tokens !== r.input_tokens || usage.output_tokens !== r.output_tokens
      || r.provider_path?.some(p => p !== r.provider)) continue;
    samples.push({
      taskId: outcome.taskHash, workerId: r.worker_id, provider: r.provider, host: r.host,
      model: r.resolved_model, modelRevision: r.model_revision ?? undefined, role: r.role,
      taskClass: r.task_class, policy: outcome.policy, repository: outcome.repository,
      at: outcome.observedAt, revision: outcome.revision, rework: outcome.rework,
      passed: outcome.status === "passed", latencyMs: outcome.latency,
      // A single role's bill cannot price a review pair or a revision chain.
      cost: r.mode === "single_worker" && !outcome.rework ? r.cost : null,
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
    if (contract && input.taskClass && input.repository && contract.completionPolicy === "evidence_required") {
      const candidates = qualify(opts);
      if (candidates.length > 1 && candidates.some(c => c.workerId === worker.id)) {
        const policy = canonicalSha256([contract.validation, contract.review, contract.humanGates]);
        return parseShadowRecommendation(recommendShadowRoute({ ...input, candidates, policy, samples: history(opts) }));
      }
    }
  } catch {
    // Do not leak paths, input text or internal errors into session telemetry.
  }
  return parseShadowRecommendation(recommendShadowRoute(input));
}
