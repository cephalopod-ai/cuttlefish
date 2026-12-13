#!/usr/bin/env node
// Provider-free synthetic edits on historical sources. The scorer keeps the target line private.
// Each arm receives a fresh copy of the parent file, never the solution diff.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { explore } from "../packages/cuttlefish/dist/src/orchestration/exploration.js";
import { pairedReport } from "../packages/cuttlefish/dist/src/orchestration/paired-report.js";
import { renderHandoff } from "../packages/cuttlefish/dist/src/sessions/handoff.js";
import { selectContextMessages } from "../packages/cuttlefish/dist/src/sessions/context-manager/selector.js";

const { values } = parseArgs({ options: {
  suite: { type: "string", default: "historical" }, repeats: { type: "string" }, timing: { type: "boolean" },
} });
if (values.suite === "historical") {
  if (values.repeats || values.timing) throw Error("The historical smoke test uses two fixed repetitions");
  historical();
} else {
  const { runSuite } = await import("./pairs/run.mjs");
  console.log(JSON.stringify(runSuite({ ...values, repeats: Number(values.repeats ?? 3) }), null, 2));
}

function historical() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tasks = [
    ["18c8c91", "a2a/executor.ts", "CuttlefishA2AExecutor", 101],
    ["a71c8bb", "cli/migrate.ts", "writeClaudeMigrateSettings", 85],
    ["f42982c", "web/routes/settings/settings-config-sections.test.tsx", "supportedEngines", 6],
    ["12b6f8a", "cli/setup-engine.ts", "SETUP_ENGINES", 1],
    ["25dc3d7", "gateway/api.ts", "handleApiRequest", 61],
    ["3fd00be", "gateway/board-service.ts", "mergeBoardTickets", 401],
    ["9daeeda", "collaboration/__tests__/recipient-resolution.test.ts", "projectSession", 21],
    ["22a60a4", "engines/claude-interactive-transcript.ts", "MODEL_PRICES", 13],
    ["5940eea", "orchestration/run-ledger-integration.ts", "recordOrchestrationPolicySnapshot", 66],
    ["cb22d35", "cli/status.ts", "runStatus", 6],
    ["a8c45f8", "sessions/context.ts", "DEFAULT_MAX_CONTEXT_CHARS", 30],
    ["3afde98", "web/routes/settings/settings-config-sections.tsx", "Option", 7],
    ["845f111", "web/components/org/employee-node.tsx", "EmployeeNode", 25],
    ["0332bbc", "cli/setup.ts", "runSetup", 432],
    ["59d3c98", "gateway/api/session-dispatch.ts", "resumePendingWebQueueItems", 120],
    ["19554cb", "gateway/employee-execution.ts", "buildReviewPacketPrompt", 260],
    ["d564e38", "cron/validation.ts", "UPDATE_FIELDS", 6],
    ["ed9b09b", "cli/migrate.ts", "runMigrate", 130],
    ["9046b12", "shared/config-schema.ts", "TIME_OF_DAY_RE", 24],
    ["6cfb9f0", "sessions/context.ts", "buildCronContext", 636],
  ];
  const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 5000 });
  const fixtures = tasks.map(([id, name, symbol, expected]) => {
    const file = name.startsWith("web/") ? "packages/web/src/" + name.slice(4) : "packages/cuttlefish/src/" + name;
    const base = git("rev-parse", id + "^").trim();
    const source = git("show", base + ":" + file);
    if (!source.split("\n")[expected - 1]?.includes(symbol)) throw Error("Stale fixture " + id);
    return { id, base, name, source, symbol, expected };
  });
  const model = "local-lexical-v2";
  const tools = ["search", "read", "list"];
  const strategies = ["handoff", "exploration", "tools", "history-tight", "history-ample", "review"];
  const reports = strategies.map(strategy => {
    const pairs = [];
    let matchedBaseline = 0;
    const listCalls = [0, 0];
    let matchedTreatment = 0;
    for (const fixture of fixtures) {
      const { id, base, name, symbol, source, expected } = fixture;
      const tokens = strategy === "history-tight" ? 256 : 4096;
      // Restrict edits to one declaration. Compare the entire resulting file
      // against an independent held-out byte digest, including untouched lines.
      const replacement = symbol + "Fixture";
      const prompt = "Trace " + symbol + " across files. Rename only its declaration to " + replacement + ".";
      const expectedLines = source.split("\n");
      expectedLines[expected - 1] = expectedLines[expected - 1].replace(symbol, replacement);
      const heldOut = hash(expectedLines.join("\n"));
      const frozen = hash({ id, base, source, prompt, heldOut, model, tools, tokens, timeout: 5000 });
      for (let repeat = 0; repeat < 2; repeat++) {
        const order = (Number.parseInt(hash(id)[0], 16) + repeat) % 2 ? [1, 0] : [0, 1];
        const pair = [];
        for (const arm of order) {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-pair-"));
          try {
            const started = performance.now();
            const target = path.join(dir, name);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, source);
            const treatment = arm === 1 ? strategy : "baseline";
            const granted = treatment === "tools" ? tools.filter(t => t !== "list") : tools;
            let messages = [{ role: "assistant", content: "Used search\n" + "interrupted ".repeat(128) },
              { role: "user", content: prompt }];
            if (treatment.startsWith("history-")) messages = selectContextMessages({
              systemPrompt: "", prompt, historyMessages: messages, availableInputTokens: tokens,
            }).messages;
            const context = treatment === "handoff" ? renderHandoff({ messages, prompt, interruption: "search interrupted" })
              : messages.map(m => m.content).join("\n");
            const query = context.slice(-tokens * 4).match(/Trace (\w+) across files/)?.[1];
            if (granted.includes("list")) {
              listCalls[arm]++;
              if (!fs.readdirSync(path.dirname(target)).includes(path.basename(target))) throw Error("Fixture unavailable");
            }
            const lines = fs.readFileSync(target, "utf8").split("\n");
            let line = query && granted.includes("search") ? lines.findIndex(l => l.includes(query)) + 1 : 0;
            if (treatment === "exploration") line = explore(dir, prompt, { files: [name], results: 8, tokens: 1500 })[0]?.start ?? line;
            if (treatment === "review" && query) {
              const declared = lines.findIndex(l => new RegExp("\\b(?:class|function|type|const|interface)\\s+" + query + "\\b").test(l));
              if (declared >= 0) line = declared + 1;
            }
            if (line === expected) {
              if (arm === 0) matchedBaseline++;
              else matchedTreatment++;
            }
            if (line && query && granted.includes("read")) {
              lines[line - 1] = lines[line - 1].replace(query, replacement);
              fs.writeFileSync(target, lines.join("\n"));
            }
            const passed = performance.now() - started > 5000 ? null : hash(fs.readFileSync(target, "utf8")) === heldOut;
            pair[arm] = { id, repeat, strategy, model, frozen, passed, cost: null };
          } finally { fs.rmSync(dir, { recursive: true, force: true }); }
        }
        pairs.push(pair);
      }
    }
    return { ...pairedReport(pairs), listCalls, declarationMatches: { baseline: matchedBaseline, treatment: matchedTreatment }, inputDigest: hash(pairs.map(([a]) => a.frozen)) };
  });
  console.log(JSON.stringify({ primary: "first-attempt exact synthetic declaration edit", qualification: "historical smoke test with simulated review only", host: process.version,
    costUnit: "provider USD", reports }, null, 2));
}
