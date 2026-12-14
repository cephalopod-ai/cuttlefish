import { z } from "zod";
import { immutableRevision } from "./provenance.js";
import { canonicalSha256 } from "../shared/canonical-json.js";

// Profiles are intentionally observational. The scheduler never consumes their scores.
export interface ShadowCandidate {
  workerId: string;
  provider: string;
  model: string;
  modelRevision?: string;
  adapterVersion?: string;
  host: string;
  eligible: boolean;
  subscription?: boolean;
  capacity?: "ok" | "low" | "unknown" | "exhausted";
  remainingPercent?: number;
  resetAtMs?: number;
}

interface Cohort {
  taskClass: string;
  role: string;
  repository: string;
  policy: string;
}

export interface ShadowSample extends Cohort, Omit<ShadowCandidate, "eligible"> {
  taskId: string;
  revision: number;
  at: number;
  passed: boolean;
  submitted?: boolean;
  verified?: boolean;
  uncertain?: boolean;
  incomparable?: boolean;
  configuration?: string;
  cancelled?: boolean;
  blocked?: boolean;
  interrupted?: boolean;
  executionFailed?: boolean;
  externalFailure?: boolean;
  tokens?: number | null;
  rework?: boolean;
  latencyMs: number | null;
  cost: number | null;
}

export interface ShadowInput extends Cohort {
  now: number;
  actual: string;
  candidates: ShadowCandidate[];
  samples: ShadowSample[];
}

const sparse = "Insufficient recent, comparable verified tasks";
const unavailable = "No qualified alternative with current resource and model evidence";
const conflicting = "Conflicting outcomes for the same task revision";
const unchanged = "No clear advantage over the selected worker";
const biased = "Assignment resolution and conditional verification disagree";
const incomplete = "Incomplete or incomparable assignment evidence";
const quality = "Stronger verified success evidence without more rework";
const economy = "Lower observed cost with equally reliable verification and no added delay";
const capacity = "More subscription capacity before reset with equally reliable verification";
const rate = z.number().min(0).max(1).nullable();
const id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const count = z.number().int().nonnegative();
const profileSchema = z.object({
  workerId: id, samples: count, assignments: count, submitted: count, noPatch: count, executionFailed: count,
  assignmentResolution: rate, externalFailure: count, implementationTokens: z.number().nonnegative().nullable(),
  cancelled: count, blocked: count, interrupted: count, unknown: count, coverage: rate, submissionRate: rate,
  conditionalPassRate: rate, firstAttemptResolution: rate, eventualResolution: rate, passRate: rate,
  reworkRate: rate, meanCost: z.number().finite().nonnegative().nullable(), latencyMs: z.number().finite().nonnegative().nullable(),
}).strict();
const recommendation = z.object({
  actual: id, recommended: id,
  profiles: z.array(profileSchema).max(128).optional(),
  reason: z.enum([biased, incomplete, sparse, unavailable, conflicting, unchanged, quality, economy, capacity]),
  confidence: z.enum(["insufficient", "limited", "moderate"]),
  compared: z.number().int().nonnegative(),
  samples: z.number().int().nonnegative(),
  passRate: rate,
  meanCost: z.number().finite().nonnegative().nullable(),
  latencyMs: z.number().finite().nonnegative().nullable(),
  reworkRate: rate,
}).strict();

export type ShadowRecommendation = z.infer<typeof recommendation>;

export function parseShadowRecommendation(value: unknown): ShadowRecommendation | undefined {
  const parsed = recommendation.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const SHADOW_AGE_MS = 30 * 86_400_000;
const MIN_TASKS = 5;

function mean(values: (number | null)[]): number | null {
  if (!values.length || values.some(x => x === null || !Number.isFinite(x) || x < 0)) return null;
  return values.reduce<number>((sum, x) => sum + x!, 0) / values.length;
}

// Use each worker’s first assignment per task for ranking and retain all retries for recovery and cost.
// Only use resource measurements for which every observation is known.
export function capabilityProfile(input: ShadowInput, candidate: ShadowCandidate) {
  const tasks = new Map<string, ShadowSample[]>();
  const revisions = new Map<string, ShadowSample>();
  for (const sample of input.samples) {
    if (sample.workerId !== candidate.workerId || sample.provider !== candidate.provider
      || sample.model !== candidate.model || sample.modelRevision !== candidate.modelRevision
      || sample.adapterVersion !== candidate.adapterVersion || sample.host !== candidate.host || sample.taskClass !== input.taskClass || sample.role !== input.role
      || sample.repository !== input.repository || sample.policy !== input.policy
      || !sample.taskId || !Number.isSafeInteger(sample.revision) || sample.revision < 1
      || !Number.isFinite(sample.at) || sample.at > input.now || input.now - sample.at > SHADOW_AGE_MS) continue;
    const key = JSON.stringify([sample.taskId, sample.revision]);
    const prior = revisions.get(key);
    if (prior) {
      if (canonicalSha256(prior) !== canonicalSha256(sample)) return;
      continue;
    }
    revisions.set(key, sample);
    const history = tasks.get(sample.taskId) ?? [];
    history.push(sample);
    tasks.set(sample.taskId, history);
  }

  const histories = [...tasks.values()].map(rows => rows.sort((a, b) => a.revision - b.revision));
  const rows = histories.map(history => history[0]);
  const attempts = [...revisions.values()];
  const samples = rows.length;
  const submitted = attempts.filter(s => s.submitted !== false);
  const uncertain = (s: ShadowSample) => s.uncertain || s.cancelled || s.blocked || s.interrupted || s.externalFailure;
  const unknown = attempts.filter(uncertain).length;
  const solved = (s: ShadowSample) => s.passed && s.submitted !== false && !s.executionFailed && !uncertain(s);
  const passRate = mean(rows.map(s => Number(solved(s))));
  const reworkRate = mean(histories.map(h => Number(h.length > 1 || !!h[0].rework || h[0].revision > 1)));
  const sum = (history: ShadowSample[], field: "cost" | "latencyMs") => {
    const average = mean(history.map(s => s[field]));
    return average == null ? null : average * history.length;
  };
  // Wilson score bounds, used as a conservative separation heuristic.
  // Observational samples aren't randomized trials or proof of superiority.
  const z = 1.96;
  const p = passRate ?? 0;
  const center = (samples * p + z * z / 2) / (samples + z * z);
  const margin = z * Math.sqrt(samples * p * (1 - p) + z * z / 4) / (samples + z * z);
  return {
    incomparable: !immutableRevision(candidate.modelRevision)
      || attempts.some(s => s.incomparable) || new Set(attempts.map(s => s.configuration)).size > 1,
    candidate: { ...candidate, subscription: candidate.subscription ?? (attempts.length > 0 && attempts.every(s => s.subscription)) },
    lower: center - margin, upper: center + margin,
    metrics: { samples, passRate, reworkRate,
      meanCost: mean(histories.map(h => sum(h, "cost"))), latencyMs: mean(histories.map(h => sum(h, "latencyMs"))) },
    detail: {
      workerId: candidate.workerId, assignments: attempts.length, submitted: submitted.length, noPatch: attempts.length - submitted.length,
      submissionRate: attempts.length ? submitted.length / attempts.length : null, unknown,
      assignmentResolution: mean(attempts.map(s => Number(solved(s)))),
      externalFailure: attempts.filter(s => s.externalFailure).length,
      implementationTokens: attempts.length && attempts.every(s => s.tokens != null)
        ? attempts.reduce((sum, s) => sum + s.tokens!, 0) : null,
      coverage: attempts.length ? 1 - unknown / attempts.length : null,
      conditionalPassRate: mean(submitted.map(s => Number(s.verified ?? s.passed))),
      firstAttemptResolution: passRate, eventualResolution: mean(histories.map(h => Number(h.some(solved)))),
      executionFailed: attempts.filter(s => s.executionFailed).length, cancelled: attempts.filter(s => s.cancelled).length,
      interrupted: attempts.filter(s => s.interrupted).length, blocked: attempts.filter(s => s.blocked).length,
    },
  };
}

type Profile = NonNullable<ReturnType<typeof capabilityProfile>>;

function rankingsDisagree(a: Profile["detail"], b: Profile["detail"]) {
  const differences = [
    b.firstAttemptResolution! - a.firstAttemptResolution!,
    b.assignmentResolution! - a.assignmentResolution!,
    b.conditionalPassRate! - a.conditionalPassRate!,
    b.eventualResolution! - a.eventualResolution!,
  ];
  return Math.min(...differences) < 0 && Math.max(...differences) > 0;
}

function advantage(current: Profile, other: Profile, now: number): ShadowRecommendation["reason"] | undefined {
  const a = current.metrics;
  const b = other.metrics;
  if (b.reworkRate! > a.reworkRate!) return;
  if (other.lower > current.upper) return quality;
  if (a.passRate !== 1 || b.passRate !== 1 || b.samples < a.samples
    || a.latencyMs === null || b.latencyMs === null || b.latencyMs > a.latencyMs) return;
  if (a.meanCost !== null && b.meanCost !== null && b.meanCost < a.meanCost) return economy;
  const selected = current.candidate;
  if (selected.capacity === "low" && other.candidate.capacity === "ok"
    && (selected.resetAtMs ?? 0) > now + a.latencyMs
    && selected.remainingPercent !== undefined && other.candidate.remainingPercent !== undefined
    && selected.remainingPercent < other.candidate.remainingPercent
    && ((selected.subscription && other.candidate.subscription)
      || (a.meanCost !== null && b.meanCost !== null && b.meanCost <= a.meanCost))) return capacity;
}

export function recommendShadowRoute(input: ShadowInput): ShadowRecommendation {
  const { actual, now } = input;
  const candidates = input.candidates.filter(c => c.eligible && c.model && c.provider && c.host
    && c.capacity !== "exhausted" && (c.resetAtMs === undefined || c.resetAtMs > now)
    && (c.remainingPercent === undefined || (c.remainingPercent > 0 && c.remainingPercent <= 100))
    && (c.workerId === actual || (c.capacity !== "low" && c.capacity !== "unknown")));
  const profiles = candidates.map(c => capabilityProfile(input, c));
  const current = profiles.find(p => p?.candidate.workerId === actual);
  const supported = profiles.filter((p): p is Profile => !!p && p.metrics.samples >= MIN_TASKS);
  const compared = supported.length;
  const result = (reason: ShadowRecommendation["reason"], profile = current,
    confidence: ShadowRecommendation["confidence"] = "insufficient"): ShadowRecommendation => ({
    profiles: profiles.flatMap(p => p ? [{ ...p.metrics, ...p.detail }] : []),
    actual, recommended: profile?.candidate.workerId ?? actual, reason, confidence, compared,
    ...(profile?.metrics ?? { samples: 0, passRate: null, reworkRate: null, meanCost: null, latencyMs: null }),
  });
  if (profiles.some(p => !p)) return result(conflicting);
  if (!current || candidates.length < 2) return result(unavailable);
  if (!input.taskClass || !input.role || !input.policy || !input.repository || !Number.isFinite(now)) return result(sparse);
  if (current.metrics.samples < MIN_TASKS || compared < 2) return result(sparse);

  if (supported.some(p => p.incomparable || p.detail.unknown || p.detail.conditionalPassRate == null)) return result(incomplete);
  // Two alternatives can each beat the assignee while reversing order against one another.
  for (const [i, profile] of supported.entries()) {
    for (let j = 0; j < i; j++) {
      if (rankingsDisagree(profile.detail, supported[j].detail)) return result(biased);
    }
  }

  // Preserve the caller's qualification order for equal evidence.
  const alternatives = supported.flatMap(p => {
    if (p === current) return [];
    const reason = advantage(current, p, now);
    return reason ? [{ profile: p, reason }] : [];
  }).sort((a, b) => b.profile.lower - a.profile.lower
    || (a.profile.metrics.meanCost ?? Infinity) - (b.profile.metrics.meanCost ?? Infinity));
  const best = alternatives[0];
  if (!best) return result(unchanged, current, "limited");
  const support = Math.min(current.metrics.samples, best.profile.metrics.samples);
  return result(best.reason, best.profile, support >= 20 ? "moderate" : "limited");
}
