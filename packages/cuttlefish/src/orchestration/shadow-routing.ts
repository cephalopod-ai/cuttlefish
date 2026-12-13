import { z } from "zod";

// Profiles are intentionally observational. The scheduler never consumes their scores.
export interface ShadowCandidate {
  workerId: string;
  provider: string;
  model: string;
  modelRevision?: string;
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
const quality = "Stronger verified success evidence without more rework";
const economy = "Lower observed cost with equally reliable verification and no added delay";
const capacity = "More subscription capacity before reset with equally reliable verification";
const rate = z.number().min(0).max(1).nullable();
const id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const recommendation = z.object({
  actual: id, recommended: id,
  reason: z.enum([sparse, unavailable, conflicting, unchanged, quality, economy, capacity]),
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

// One terminal observation per underlying task. Revisions never increase n.
// Only use resource measurements for which every observation is known.
export function capabilityProfile(input: ShadowInput, candidate: ShadowCandidate) {
  const tasks = new Map<string, ShadowSample>();
  const revisions = new Map<string, ShadowSample>();
  for (const sample of input.samples) {
    if (sample.workerId !== candidate.workerId || sample.provider !== candidate.provider
      || sample.model !== candidate.model || sample.modelRevision !== candidate.modelRevision
      || sample.host !== candidate.host || sample.taskClass !== input.taskClass || sample.role !== input.role
      || sample.repository !== input.repository || sample.policy !== input.policy
      || !sample.taskId || !Number.isSafeInteger(sample.revision) || sample.revision < 1
      || !Number.isFinite(sample.at) || sample.at > input.now || input.now - sample.at > SHADOW_AGE_MS) continue;
    const key = JSON.stringify([sample.taskId, sample.revision]);
    const prior = revisions.get(key);
    if (prior && (prior.passed !== sample.passed || prior.cost !== sample.cost
      || prior.rework !== sample.rework || prior.latencyMs !== sample.latencyMs)) return;
    revisions.set(key, sample);
    if ((tasks.get(sample.taskId)?.revision ?? 0) < sample.revision) tasks.set(sample.taskId, sample);
  }

  const rows = [...tasks.values()];
  const samples = rows.length;
  const passRate = mean(rows.map(s => Number(s.passed)));
  const reworkRate = mean(rows.map(s => Number(s.rework ?? s.revision > 1)));
  // Wilson score bounds, used as a conservative separation heuristic.
  // Observational samples aren't randomized trials or proof of superiority.
  const z = 1.96;
  const p = passRate ?? 0;
  const center = (samples * p + z * z / 2) / (samples + z * z);
  const margin = z * Math.sqrt(samples * p * (1 - p) + z * z / 4) / (samples + z * z);
  return {
    candidate, lower: center - margin, upper: center + margin,
    metrics: { samples, passRate, reworkRate,
      meanCost: mean(rows.map(s => s.cost)), latencyMs: mean(rows.map(s => s.latencyMs)) },
  };
}

type Profile = NonNullable<ReturnType<typeof capabilityProfile>>;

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
  const compared = profiles.filter(p => p && p.metrics.samples >= MIN_TASKS).length;
  const result = (reason: ShadowRecommendation["reason"], profile = current,
    confidence: ShadowRecommendation["confidence"] = "insufficient"): ShadowRecommendation => ({
    actual, recommended: profile?.candidate.workerId ?? actual, reason, confidence, compared,
    ...(profile?.metrics ?? { samples: 0, passRate: null, reworkRate: null, meanCost: null, latencyMs: null }),
  });
  if (profiles.some(p => !p)) return result(conflicting);
  if (!current || candidates.length < 2) return result(unavailable);
  if (!input.taskClass || !input.role || !input.policy || !input.repository || !Number.isFinite(now)) return result(sparse);
  if (current.metrics.samples < MIN_TASKS || compared < 2) return result(sparse);

  // Preserve the caller's qualification order for equal evidence.
  const alternatives = profiles.flatMap(p => {
    if (!p || p === current || p.metrics.samples < MIN_TASKS) return [];
    const reason = advantage(current, p, now);
    return reason ? [{ profile: p, reason }] : [];
  }).sort((a, b) => b.profile.lower - a.profile.lower
    || (a.profile.metrics.meanCost ?? Infinity) - (b.profile.metrics.meanCost ?? Infinity));
  const best = alternatives[0];
  if (!best) return result(unchanged, current, "limited");
  const support = Math.min(current.metrics.samples, best.profile.metrics.samples);
  return result(best.reason, best.profile, support >= 20 ? "moderate" : "limited");
}
