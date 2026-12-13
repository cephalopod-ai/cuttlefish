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
