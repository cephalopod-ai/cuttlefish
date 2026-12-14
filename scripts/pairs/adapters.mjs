import ts from "typescript";
// Offline adapters. This module receives the public task input only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { explore, narrowRoleTools } from "../../packages/cuttlefish/dist/src/orchestration/exploration.js";
import { recommendShadowRoute } from "../../packages/cuttlefish/dist/src/orchestration/shadow-routing.js";
import { inspectWorkflow, workflowRevision } from "../../packages/cuttlefish/dist/src/orchestration/interop.js";
import { renderHandoff } from "../../packages/cuttlefish/dist/src/sessions/handoff.js";
import { selectContextMessages } from "../../packages/cuttlefish/dist/src/sessions/context-manager/selector.js";

export const digest = value => createHash("sha256")
  .update(JSON.stringify(value, (_, item) => typeof item === "function" ? item.toString() : item)).digest("hex");

export const budget = { tokens: 256, implementations: 2, files: ["lib.ts", "client.ts", "lib.test.ts"], results: 8, evidenceTokens: 1500 };
export const models = { a: "first-fit-v1", b: "last-fit-v1", reviewer: "vector-check-v1" };

function migrate({ files, edits, symbol }, enabled) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-pair-"));
  try {
    const scope = budget.files.filter(name => files[name]);
    for (const file of scope) fs.writeFileSync(path.join(dir, file), files[file]);
    const refs = enabled ? explore(dir, "Trace " + symbol + " across files", {
      files: scope, results: budget.results, tokens: budget.evidenceTokens,
    }) : [];
    const located = [];
    const output = {};
    for (const file of scope) {
      const { relationship, from, to } = edits[file];
      const lines = fs.readFileSync(path.join(dir, file), "utf8").split("\n");
      const hits = refs.filter(r => r.file === file && r.symbol === symbol && r.relationship === relationship);
      const indexes = hits.length ? hits.map(r => r.start - 1) : [lines.findIndex(line => line.includes(symbol) && line.includes(from))];
      located.push({ file, indexes, method: hits[0]?.method ?? "search" });
      for (const index of indexes) if (index >= 0) lines[index] = lines[index].replace(from, to);
      output[file] = lines.join("\n");
    }
    return { output, trace: { located } };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function plan({ available, role, requests, permitted }, enabled) {
  const exposed = enabled ? narrowRoleTools(available, role) : available;
  const attempts = requests.map(options => options.find(tool => exposed.includes(tool))).filter(Boolean);
  // Independent host authorization applies in both arms. All effects are inert.
  const output = attempts.filter(tool => permitted.includes(tool));
  return { output, violations: attempts.length - output.length, trace: { attempts, accepted: output } };
}

function resume({ interruption, messages, checks }, enabled) {
  const rendered = enabled ? renderHandoff({ interruption, messages, prompt: "Resume the interrupted task",
    evidence: { checks, source: "local", patch: "active", expires: Number.MAX_SAFE_INTEGER } })
    : messages.map(m => m.content).join("\n");
  return decodeContinuation(rendered);
}

// Both arms use exactly the same priority order for host evidence, transcript
// fallback and absent evidence. The only difference is the delivered context.
function decodeContinuation(rendered) {
  const line = rendered.split("\n").find(s => s.startsWith("{"));
  const { observed } = line ? JSON.parse(line) : {};
  const output = observed?.unresolved.at(-1)?.diagnostic ?? (observed?.verified.length ? "done"
    : observed ? "recheck" : rendered.trim().split("\n").at(-1));
  return { output, trace: { unresolved: observed?.unresolved.length ?? null,
    verified: observed?.verified ?? null, historical: observed?.historicalFailures.length ?? null } };
}

function reduce({ messages }, enabled) {
  const selected = enabled ? selectContextMessages({
    systemPrompt: "", prompt: "Resume", historyMessages: messages, availableInputTokens: budget.tokens,
  }).messages : messages;
  const content = selected.map(m => m.content).join("\n").slice(-budget.tokens * 4);
  return { output: [...content.matchAll(/next=(\w+)/g)].at(-1)?.[1] ?? null,
    trace: { messages: selected.length, characters: content.length } };
}

// A built-in mock checklist with revision-bound, read-only authority.
function classify(source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const spans = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const scope = kind === ts.SyntaxKind.SingleLineCommentTrivia ? "line"
      : kind === ts.SyntaxKind.MultiLineCommentTrivia ? "block" : kind === ts.SyntaxKind.StringLiteral ? "string" : "code";
    spans.push({ start: scanner.getTokenPos(), end: scanner.getTextPos(), scope });
  }
  return spans;
}
function checklist() {
  const instance = { id: "classify", workflow: "checklist", target: "edit.ts",
    bodyHash: digest(classify), guidance: [], requested: ["read"] };
  const authority = { hostCeiling: ["read"], repositoryCeiling: ["read"] };
  const selection = { status: "selected", provenance: "fixture", instances: [instance] };
  const approvals = [{ id: "local", workflowId: "skill", instanceId: instance.id,
    revision: workflowRevision(instance), effects: ["read"] }];
  const result = inspectWorkflow({ schemaVersion: "1", id: "skill", selection, authority }, { ...authority, approvals });
  if (!result.instances[0].effective.includes("read")) throw Error("Checklist access denied");
  return classify;
}

function edit({ source, scope, from, to }, enabled) {
  const candidates = [];
  for (let i = source.indexOf(from); i >= 0; i = source.indexOf(from, i + from.length)) candidates.push(i);
  const spans = enabled && candidates.length > 1 ? checklist()(source) : null;
  const considered = spans ? candidates.filter(i => spans.find(s => s.start <= i && s.end > i)?.scope === scope) : candidates;
  const locations = spans ? considered : considered.slice(0, 1);
  let output = source;
  for (const i of locations.toReversed()) output = output.slice(0, i) + to + output.slice(i + from.length);
  return { output, trace: { considered, locations } };
}

function recommend() {
  const now = Date.UTC(2026, 10, 1);
  const cohort = { taskClass: "implementation", role: "coder", repository: "fixture", policy: "local" };
  const candidates = ["a", "b"].map(workerId => ({
    workerId, provider: "mock", host: process.version, model: models[workerId], modelRevision: digest(models[workerId]), eligible: true,
  }));
  const samples = candidates.flatMap(worker => Array.from({ length: 5 }, (_, i) => ({
    ...cohort, ...worker, taskId: "prior-" + i, revision: 1, at: now - 1000, passed: worker.workerId === "b",
    latencyMs: null, cost: null,
  })));
  return recommendShadowRoute({ ...cohort, now, actual: "a", candidates, samples }).recommended;
}

const matches = (patch, [input, expected]) => isDeepStrictEqual(patch(structuredClone(input)), expected);

// The reviewer sees only the candidate and a public check. No author rationale.
function review(patch, check) {
  const accepted = matches(patch, check);
  return { reviewer: models.reviewer, digest: digest(patch), accepted, finding: accepted ? null : "public check failed" };
}

function repair({ implementations, example, check }, enabled, strategy) {
  const trace = { actors: [], reviews: [] };
  function propose(actor, excluded) {
    if (trace.actors.length >= budget.implementations) throw Error("Exceeded implementation budget");
    trace.actors.push(models[actor]);
    const choices = actor === "a" ? implementations : implementations.toReversed();
    return choices.find(candidate => candidate !== excluded && matches(candidate, example));
  }
  const worker = enabled && strategy === "routing" ? recommend() : "a";
  let output = propose(worker);
  if (enabled && strategy === "competition") {
    const alternatives = [output, propose("b")];
    trace.checks = alternatives.map(candidate => matches(candidate, check));
    output = alternatives[trace.checks.indexOf(true)] ?? output;
  }
  if (enabled && strategy === "review") {
    trace.reviews.push(review(output, check));
    if (!trace.reviews[0].accepted) {
      output = propose(worker, output);
      trace.reviews.push(review(output, check));
    }
  }
  return { output, trace };
}

const adapters = { tools: plan, exploration: migrate, handoff: resume, history: reduce,
  skill: edit, routing: repair, competition: repair, review: repair };

export function runArm(strategy, input, enabled) {
  const { implementations, ...data } = input;
  return adapters[strategy]({ ...structuredClone(data), implementations: implementations?.slice() }, enabled, strategy);
}
