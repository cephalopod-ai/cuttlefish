import { describe, expect, it } from "vitest";
import {
  capabilityProfile, parseShadowRecommendation, recommendShadowRoute, SHADOW_AGE_MS,
  type ShadowCandidate, type ShadowInput, type ShadowSample,
} from "../shadow-routing.js";

const cohort = { role: "coder", taskClass: "implementation", policy: "v1", repository: "clean" };
const now = Date.now();
const a: ShadowCandidate = { eligible: true, workerId: "a", provider: "one", host: "cli", model: "alpha", modelRevision: "build-1" };
const b: ShadowCandidate = { eligible: true, workerId: "b", provider: "two", host: "cli", model: "beta", modelRevision: "build-2" };
function history(worker: ShadowCandidate, passed: boolean, extra: Partial<ShadowSample> = {}): ShadowSample[] {
  return Array.from({ length: 5 }, (_, i) => ({
    ...cohort, ...worker, taskId: String(i), passed, revision: 1, latencyMs: 50, cost: 2, at: now - 100, ...extra,
  }));
}
function input(overrides: Partial<ShadowInput> = {}): ShadowInput {
  return { ...cohort, actual: "a", candidates: [a, b], samples: [...history(a, false), ...history(b, true)], now, ...overrides };
}

describe("shadow capability profiles", () => {
  it("compares verified tasks and never returns an execution directive", () => {
    const record = recommendShadowRoute(input());
    expect(record).toMatchObject({ actual: "a", recommended: "b", compared: 2, samples: 5,
      passRate: 1, meanCost: 2, latencyMs: 50, reworkRate: 0, confidence: "limited" });
    expect(parseShadowRecommendation(record)).toEqual(record);
    expect(parseShadowRecommendation({ ...record, reason: "input prompt" })).toBeUndefined();
    expect(parseShadowRecommendation({ ...record, run: true })).toBeUndefined();
    expect(parseShadowRecommendation({ ...record, recommended: "/tmp/key" })).toBeUndefined();
    expect(parseShadowRecommendation(undefined)).toBeUndefined();
  });

  it.each([
    { repository: "dirty" }, { role: "reviewer" }, { taskClass: "multi_file" }, { policy: "v2" },
    { host: "remote" }, { model: "alpha" }, { modelRevision: "v3" }, { provider: "other" },
    { at: now - SHADOW_AGE_MS - 1 }, { at: now + 1 }, { taskId: "all-same" },
  ])("abstains for insufficient comparable history %j", mismatch => {
    const choice = recommendShadowRoute(input({ samples: [...history(a, false), ...history(b, true, mismatch)] }));
    expect(choice).toMatchObject({ recommended: "a", confidence: "insufficient" });
  });

  it.each<Partial<ShadowCandidate>>([
    { eligible: false }, { capacity: "low" }, { capacity: "exhausted" }, { capacity: "unknown" },
    { resetAtMs: now - 1 }, { remainingPercent: 0 },
  ])("never advises a disqualified replacement %j", change => {
    expect(recommendShadowRoute(input({ candidates: [a, { ...b, ...change }] })).recommended).toBe("a");
  });

  it("counts revisions once, retains rework and abstains on conflicting observations", () => {
    const revised = input({ samples: [...history(a, false), ...history(b, false), ...history(b, true, { revision: 2 })] });
    expect(capabilityProfile(revised, b)?.metrics).toMatchObject({ samples: 5, reworkRate: 1, passRate: 0 });
    expect(capabilityProfile(revised, b)?.detail).toMatchObject({ assignments: 10, submitted: 10, assignmentResolution: 0.5, eventualResolution: 1, firstAttemptResolution: 0 });
    expect(recommendShadowRoute(revised).recommended).toBe("a");
    expect(recommendShadowRoute(input({ samples: [...input().samples, ...history(b, false)] })))
      .toMatchObject({ recommended: "a", reason: expect.stringContaining("Conflicting") });
  });

  it("keeps assignment outcomes visible but abstains on unconfirmed builds and configuration drift", () => {
    const moving = { ...b, model: "sol:latest", modelRevision: undefined };
    const choice = recommendShadowRoute(input({ candidates: [a, moving], samples: [...history(a, false), ...history(moving, true)] }));
    expect(choice).toMatchObject({ recommended: "a", confidence: "insufficient", profiles: [{ samples: 5 }, { passRate: 1 }] });
    const changed = input();
    changed.samples[0].configuration = "new-context-policy";
    expect(recommendShadowRoute(changed).confidence).toBe("insufficient");
  });

  it("abstains when two alternatives outrank the assignee but disagree with each other", () => {
    const c = { ...b, workerId: "c", model: "gamma", modelRevision: "build-3" };
    const assignments = (worker: ShadowCandidate, passes: number, submissions = 30): ShadowSample[] =>
      Array.from({ length: 30 }, (_, i) => ({
        ...cohort, ...worker, taskId: worker.workerId + i, passed: i < passes, submitted: i < submissions,
        revision: 1, latencyMs: 50, cost: null, at: now - 100,
      }));
    const others = [...assignments(a, 3), ...assignments(b, 24)];
    // B leads C on all assignments (80% vs 60%) but trails on submissions (80% vs 100%).
    const samples = [...others, ...assignments(c, 18, 18)];
    for (const candidates of [[a, b, c], [c, a, b], [b, c, a]]) {
      for (const { workerId: actual } of candidates) {
        expect(recommendShadowRoute(input({ actual, candidates, samples }))).toMatchObject({
          actual, recommended: actual, compared: 3, confidence: "insufficient",
          reason: "Assignment resolution and conditional verification disagree",
        });
      }
    }
    const consistent = [...others, ...assignments(c, 18)];
    expect(recommendShadowRoute(input({ candidates: [a, b, c], samples: consistent })))
      .toMatchObject({ recommended: "b", compared: 3, confidence: "moderate" });
    expect(recommendShadowRoute(input({ candidates: [a, b, { ...c, eligible: false }], samples })))
      .toMatchObject({ recommended: "b", compared: 2 });
  });

  it("requires comparable quality, complete costs and non-regressive time to favor economy", () => {
    const compare = (change: Partial<ShadowSample>) =>
      recommendShadowRoute(input({ samples: [...history(a, true), ...history(b, true, change)] }));
    expect(compare({ cost: 0 }).recommended).toBe("b");
    expect(compare({ cost: null }).recommended).toBe("a");
    expect(compare({ cost: 0, latencyMs: null }).recommended).toBe("a");
    expect(compare({ cost: 0, latencyMs: 51 }).recommended).toBe("a");
    expect(compare({ cost: 0, passed: false }).recommended).toBe("a");
  });

  it("considers observed capacity only when the current reset is later than expected completion", () => {
    const compare = (resetAtMs: number) => recommendShadowRoute(input({
      samples: [...history(a, true), ...history(b, true)],
      candidates: [{ ...a, capacity: "low", remainingPercent: 10, resetAtMs },
        { ...b, capacity: "ok", remainingPercent: 80 }],
    }));
    expect(compare(now + 5000).recommended).toBe("b");
    expect(compare(now + 1).recommended).toBe("a");
  });
});
