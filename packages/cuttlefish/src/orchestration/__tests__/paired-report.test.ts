import { expect, it } from "vitest";
import { pairedReport } from "../paired-report.js";

it("keeps missing pairs unknown and refuses model drift", () => {
  const a = { id: "a", repeat: 1, strategy: "history", frozen: "same", model: "local-1", passed: true, cost: 0 };
  const b = { ...a, passed: false };
  expect(pairedReport([[a, b], [{ ...a, id: "b" }, null]])).toMatchObject({
    eligible: 2, observed: 1, difference: -1, regressions: ["a"], totalCost: null, recommendation: "shadow",
  });
  expect(() => pairedReport([[a, { ...b, model: "local-2" }]])).toThrow(/mismatch/);
});

it("weights tasks equally across repetitions and preserves failed and missing observations", () => {
  const trial = (id: string, repeat: number, passed: boolean | null, durationMs = 10, cost = 1) => ({
    id, repeat, strategy: "fixture", frozen: id, model: "local-1", passed, durationMs, cost,
    authorityViolations: 0,
  });
  const result = pairedReport([
    [trial("a", 1, false), trial("a", 1, true, 20, 2)],
    [trial("a", 2, false), trial("a", 2, true, 20, 2)],
    [trial("b", 1, true), trial("b", 1, false)],
    [trial("c", 1, true), trial("c", 1, true)],
    [trial("d", 1, null), null],
  ]);
  expect(result).toMatchObject({
    eligibleTasks: 4, eligible: 5, observed: 4, tasks: 3, missing: 1, incomplete: 1,
    regressions: ["b"], improvements: ["a"], coverage: 0.8, difference: 0, relativeDifference: 0,
    baseline: { rate: 2 / 3, totalCost: 5, costPerVerifiedSuccess: 2.5, coverage: 0.8 },
    treatment: { rate: 2 / 3, totalCost: null, costPerVerifiedSuccess: null, coverage: 0.8 },
    costDifference: null, totalCost: null, interval95: [-1, 1],
    taskOutcomes: [{ id: "a", observed: 2, difference: 1 }, { id: "b", difference: -1 },
      { id: "c", difference: 0 }, { id: "d", difference: null }],
  });
  expect(result.latencyDifferenceMs).toBeCloseTo(10 / 3);
});

it("rejects duplicate observations, drift between repeats and impossible usage", () => {
  const a = { id: "a", repeat: 0, strategy: "tools", frozen: "x", model: "local", passed: true, cost: null };
  const changed = { ...a, repeat: 1, frozen: "y" };
  expect(() => pairedReport([[a, a], [a, a]])).toThrow(/mismatch/);
  expect(() => pairedReport([[a, a], [changed, changed]])).toThrow(/mismatch/);
  expect(() => pairedReport([[a, { ...a, cost: -1 }]])).toThrow(/usage/);
  expect(pairedReport([[{ ...a, passed: false }, a]])).toMatchObject({
    relativeDifference: null, difference: 1, totalCost: null, latencyDifferenceMs: null,
  });
  expect(pairedReport([])).toMatchObject({ difference: null, totalCost: null, coverage: null, interval95: null });
});

it("accounts for all pilot assignments and rejects changes of build, budget or qualification", () => {
  const pilot = { provider: "fixture", modelRevision: "fixed-1", adapterVersion: "1", budgetHash: "b".repeat(64) };
  const first = { pilot, model: "alias", id: "a", repeat: 1, strategy: "tools", frozen: "d".repeat(64),
    passed: false, cost: 0.5, inputTokens: 15, outputTokens: 10, durationMs: 100, agentTurns: 3, humanInterventions: 1 };
  const second = { ...first, id: "b", passed: true, outputTokens: null };
  const result = pairedReport([[first, first], [second, null]]);
  expect(result.baseline).toMatchObject({ assigned: 2, unresolved: 1, failed: 1, unknown: 0, resolutionRate: 0.5,
    inputTokens: 30, outputTokens: null, durationMs: 200, agentTurns: 6, humanInterventions: 2, totalCost: 1 });
  expect(result.treatment).toMatchObject({ assigned: 2, unresolved: 2, failed: 1, unknown: 1, inputTokens: null });
  for (const change of [{ modelRevision: "fixed-2" }, { modelRevision: "sol:latest" }, { budgetHash: "a".repeat(64) }]) {
    expect(() => pairedReport([[first, { ...first, pilot: { ...pilot, ...change } }]])).toThrow(/identity/);
  }
  expect(() => pairedReport([[first, { ...first, pilot: undefined }]])).toThrow(/identity/);
  expect(() => pairedReport([[first, { ...first, agentTurns: 1.5 }]])).toThrow(/usage/);
});

it("does not narrow the interval for more examples of the same template", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), strategy: "skill", frozen: "x", repeat: 1, model: "mock", cost: null, passed: false,
  }));
  const dependent = rows.map(row => ({ ...row, cluster: "template" }));
  expect(pairedReport(rows.map(row => [row, { ...row, passed: true }])).interval95?.[0]).toBeGreaterThan(0);
  expect(pairedReport(dependent.map(row => [row, { ...row, passed: true }]))).toMatchObject({
    interval95: [-1, 1], tasks: 20, clusters: 1, difference: 1,
  });
  expect(() => pairedReport([[dependent[0], rows[0]]])).toThrow(/mismatch/);
});
