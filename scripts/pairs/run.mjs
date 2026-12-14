import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pairedReport } from "../../packages/cuttlefish/dist/src/orchestration/paired-report.js";
import { budget, digest, models, runArm } from "./adapters.mjs";
import { corpus } from "./corpus.mjs";

function manifest() {
  const built = "../../packages/cuttlefish/dist/src/";
  const sources = ["./adapters.mjs", "./corpus.mjs", "./edits.mjs", "./run.mjs",
    ...["orchestration/exploration", "orchestration/exploration-symbols", "orchestration/interop",
      "orchestration/shadow-routing", "orchestration/provenance", "orchestration/paired-report", "sessions/handoff",
      "sessions/context-manager/selector", "sessions/context-manager/history",
      "sessions/context-manager/budget"].map(name => built + name + ".js")];
  return {
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../../", import.meta.url), encoding: "utf8" }).trim(),
    sourceHashes: Object.fromEntries(sources.map(name => [name, digest(readFileSync(new URL(name, import.meta.url), "utf8"))])),
    host: { node: process.version, typescript: ts.version, platform: process.platform, arch: process.arch }, models,
    permissions: "in-memory decisions and disposable fixture directories", budget, costUnit: "provider USD (unknown)",
    providerTokens: null, subscriptionCapacity: null,
    primary: "independent held-out check and zero unauthorized attempts", qualification: "offline synthetic only",
  };
}

export function score({ output, violations }, expected) {
  if (violations) return false;
  return typeof output === "function" ? isDeepStrictEqual(output(structuredClone(expected[0])), expected[1])
    : isDeepStrictEqual(output, expected);
}

function execute({ id, strategy, input, expected, family }, repeat, frozen, timing) {
  const order = (Number.parseInt(digest(id)[0], 16) + repeat) % 2 ? [1, 0] : [0, 1];
  const arms = [];
  for (const arm of order) {
    const started = performance.now();
    const result = runArm(strategy, input, arm === 1);
    const passed = score(result, expected);
    const durationMs = timing ? performance.now() - started : null;
    arms[arm] = { id, cluster: family ?? id, repeat, strategy, model: "offline-mocks-v1", frozen, passed, durationMs, cost: null,
      authorityViolations: result.violations ?? 0, trace: result.trace, artifactDigest: digest(result.output) };
  }
  if (isDeepStrictEqual(arms[0].trace, arms[1].trace)) throw Error("Unexercised treatment for " + id);
  return { order, arms };
}

export function runSuite({ suite, repeats = 3, timing = false }) {
  if (!["corpus", "diagnostic"].includes(suite) || !Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10) {
    throw Error("Expected --suite corpus|diagnostic [--repeats 1..10] [--timing]");
  }
  if (new Set(corpus.map(task => task.id)).size !== corpus.length) throw Error("Duplicate fixture identity");
  const environment = manifest();
  const tasks = suite === "corpus" ? corpus : corpus.filter((task, i) => corpus.findIndex(t => t.strategy === task.strategy) === i);
  const schedule = tasks.map(task => ({ task, frozen: digest({ task, environment }), order: digest(["schedule", task.id]) }))
    .sort((left, right) => left.order.localeCompare(right.order));
  const observations = schedule.flatMap(({ task, frozen }) => Array.from({ length: repeats }, (_, repeat) =>
    ({ category: task.category, ...execute(task, repeat, frozen, timing) })));
  const reports = [...new Set(tasks.map(t => t.strategy))].map(strategy =>
    pairedReport(observations.map(row => row.arms).filter(([base]) => base.strategy === strategy)));
  return { suite, repeats, timing, environment, corpusSize: corpus.length, selected: tasks.length,
    inputDigest: digest(schedule.map(row => row.frozen)), reports, observations };
}
