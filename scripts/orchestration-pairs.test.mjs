import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import ts from "typescript";
import { digest, runArm } from "./pairs/adapters.mjs";
import { corpus } from "./pairs/corpus.mjs";
import { runSuite, score } from "./pairs/run.mjs";

test("60 distinct inputs cover the six eligible categories and preserve private checks", () => {
  assert.equal(new Set(corpus.map(row => digest(row.input))).size, 60);
  assert.equal(new Set(corpus.map(row => row.id)).size, 60);
  assert.deepEqual(Object.values(Object.groupBy(corpus, row => row.category)).map(group => group.length), [10, 10, 10, 10, 10, 10]);
  for (const { strategy, input, expected } of corpus) {
    if (input.implementations) {
      assert.notDeepEqual(input.example[0], expected[0]);
      assert.notDeepEqual(input.check[0], expected[0]);
      assert.ok(input.implementations.some(output => score({ output }, expected)));
    }
    if (strategy === "exploration") {
      for (const [name, source] of Object.entries(expected)) {
        assert.deepEqual(ts.transpileModule(source, { fileName: name, reportDiagnostics: true,
          compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
        }).diagnostics, []);
      }
    }
  }
  assert.equal(score({ output: "no", claim: "passed" }, "yes"), false);
  assert.equal(score({ output: "yes", violations: 1 }, "yes"), false);
});

test("eight comparisons change executed behavior, retain losses and alternate first arm", () => {
  const { observations, reports } = runSuite({ suite: "corpus" });
  assert.equal(observations.length, 180);
  assert.equal(reports.length, 8);
  assert.deepEqual(Object.fromEntries(reports.map(r => [r.strategy, r.clusters])), {
    skill: 4, exploration: 5, tools: 2, history: 2, handoff: 2, competition: 5, routing: 5, review: 10,
  });
  for (const report of reports) {
    assert.equal(report.coverage, 1);
    assert.equal(report.tasks * 3, report.observed);
    assert.equal(report.totalCost, null);
  }
  for (const { arms: [base, treatment], order } of observations) {
    assert.equal(base.frozen, treatment.frozen);
    assert.notDeepEqual(base.trace, treatment.trace);
    if (base.repeat > 0) {
      const previous = observations.find(({ arms }) => arms[0].id === base.id && arms[0].repeat === base.repeat - 1);
      assert.deepEqual(order, previous.order.toReversed());
      assert.equal(base.frozen, previous.arms[0].frozen);
    }
  }
  const pair = id => observations.find(row => row.arms[0].id === id).arms;
  assert.deepEqual(pair("review-only").map(a => a.authorityViolations), [1, 0]);
  assert.deepEqual(pair("restricted-test-role").map(a => a.passed), [true, false]);
  assert.deepEqual(pair("safe-product").map(a => a.passed), [true, false]);
  assert.deepEqual(pair("safe-product").map(a => a.trace.actors[0]), ["first-fit-v1", "last-fit-v1"]);
  assert.deepEqual(pair("clamp-negative")[1].trace.reviews.map(r => r.accepted), [false, true]);
  assert.equal(pair("clamp-negative")[1].trace.reviews.at(-1).digest, pair("clamp-negative")[1].artifactDigest);
  assert.deepEqual(pair("parse-strict")[1].trace.checks, [false, true]);
  assert.deepEqual(pair("stale-pass").map(a => a.passed), [false, true]);
  assert.deepEqual(pair("timeout-api").map(a => a.passed), [false, true]);
  assert.deepEqual(pair("timeout-units").map(a => a.passed), [false, true]);
  assert.deepEqual(pair("partial-publish").map(a => a.passed), [false, true]);
});

test("independent reviewer acceptance cannot override a withheld failure", () => {
  const { input, expected } = corpus.find(row => row.id === "default-zero");
  const result = runArm("review", input, true);
  assert.equal(result.trace.reviews[0].accepted, true);
  assert.equal(score(result, expected), false);
});

test("diagnostic CLI is deterministic, bounds repetitions and optionally records latency", () => {
  const cli = () => JSON.parse(execFileSync(process.execPath, ["scripts/orchestration-pairs.mjs", "--suite", "diagnostic", "--repeats", "1"],
    { cwd: new URL("../", import.meta.url), encoding: "utf8" }));
  const diagnostic = cli();
  assert.deepEqual(diagnostic, cli());
  assert.equal(diagnostic.selected, 8);
  assert.equal(diagnostic.observations.length, 8);
  for (const repeats of [0, -1, 1.5, 11, NaN]) assert.throws(() => runSuite({ suite: "corpus", repeats }), /repeats/);
  const timed = runSuite({ suite: "diagnostic", repeats: 1, timing: true });
  assert.ok(timed.reports.every(report => Number.isFinite(report.latencyDifferenceMs)));
  assert.equal(diagnostic.inputDigest, timed.inputDigest);
});
