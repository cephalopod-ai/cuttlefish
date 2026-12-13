import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { wrapUntrustedMessage } from "../sessions/untrusted-input.js";
import { estimateTokens } from "../sessions/context-manager/budget.js";
import { scanSymbols } from "./exploration-symbols.js";
import type { RoleDefinition, Worker } from "./types.js";

type Scope = NonNullable<RoleDefinition["exploration"]>;
export interface ExplorationDiagnostic { file: string; line: number; fileHash: string }
const relationships = {
  diagnostic: [1, "Current diagnostic on these bytes"],
  declaration: [0.95, "Named declaration"],
  interface: [0.9, "Interface or type alias"],
  "re-export": [0.8, "Named export, target unresolved"],
  test: [0.7, "Call in a test file"],
  "registry entry": [0.6, "Matching object key or value"],
  "property read": [0.5, "Property access, receiver unresolved"],
  "possible caller": [0.5, "Call syntax, binding unresolved"],
} as const;

export interface Reference {
  file: string; start: number; end: number; symbol: string; revision: string;
  relationship: keyof typeof relationships; reason: string; confidence: number;
  method: "typescript" | "lexical" | "diagnostic";
}

type Limit = "disabled" | "unavailable" | "size" | "lines" | "files" | "tokens" | "terms" | "results" | "stale" | "lexical";
interface ExplorationReport {
  references: Reference[];
  coverage: "partial" | "complete";
  inspected: number;
  requested: number;
  limits: Limit[];
}

/** Only capabilities already granted by the host can survive intersection. */
export function narrowRoleTools(granted: readonly string[], allowed?: readonly string[]) {
  return granted.filter(tool => !allowed || allowed.includes(tool));
}

/** Use the same durable gateway boundary as a review bundle, including on fallback. */
export function roleRequirement(role: RoleDefinition | undefined, worker: Pick<Worker, "workspacePolicy">, workspaceMode: string) {
  return role?.toolPolicy === "read_only" || worker.workspacePolicy === "read_only" || workspaceMode === "review_bundle"
    ? "read_only" : "standard";
}

function source(root: string, file: string) {
  if (!file.split("/").every(p => /^[\w-][\w.-]*$/.test(p)) || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(file)) return;
  const target = path.join(root, file);
  try {
    if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile()) return;
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const size = fs.fstatSync(fd).size;
      if (size > 128 * 1024) return "size";
      const bytes = Buffer.alloc(size);
      if (fs.readSync(fd, bytes) !== size || bytes.includes(0)) return;
      return { text: bytes.toString(), revision: createHash("sha256").update(bytes).digest("hex") };
    } finally { fs.closeSync(fd); }
  } catch { return; }
}

function render(report: ExplorationReport) {
  return "\n\n" + wrapUntrustedMessage(JSON.stringify(report), { source: "local search" });
}

// Host-only search. The explorer receives no engine credentials, MCP
// configuration, shell, transcript or write capability. It never follows
// aliases or diagnostic paths to files outside the explicit scope.
export function inspectScope(cwd: string, prompt: string, scope: Scope, diagnostics: readonly ExplorationDiagnostic[] = []) {
  const limits = new Set<Limit>();
  const files = new Set(scope.files);
  const references: Reference[] = [];
  let inspected = 0;
  const report = (): ExplorationReport => ({ references, coverage: limits.size ? "partial" : "complete",
    requested: files.size, inspected, limits: [...limits] });
  const words = prompt.match(/\b[A-Za-z_]\w{2,63}\b/g) ?? [];
  const terms = new Set(words.slice(0, 48));
  if (scope.results <= 0 || scope.tokens < 64 || terms.size < 2
    || !/\b(across|callers?|references?|impact|refactor|trace|flow|multi-file)\b/i.test(prompt)) {
    limits.add("disabled");
    return report();
  }
  if (words.length > 48) limits.add("terms");
  if (files.size > 32) limits.add("files");
  let root: string;
  try { root = fs.realpathSync(cwd); }
  catch { limits.add("unavailable"); return report(); }
  const matches: Reference[] = [];
  for (const file of [...files].slice(0, 32)) {
    const input = source(root, file);
    if (!input || input === "size") { limits.add(input ?? "unavailable"); continue; }
    inspected++;
    const lines = input.text.split(/\r?\n/, 5001);
    if (lines.length > 5000 || lines.some(line => line.length > 1024)) limits.add("lines");
    const best: Reference[] = [];
    const add = (symbol: string, start: number, relationship: Reference["relationship"], method: Reference["method"]) => {
      if (start < 1 || start > 5000 || !lines[start - 1] || lines[start - 1].length > 1024) return;
      if (relationship === "possible caller" && /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.|(?:^|\/)test_|_test\./i.test(file)) relationship = "test";
      const [score, reason] = relationships[relationship];
      const confidence = method === "lexical" ? score * 0.7 : score;
      if (best.some(r => r.symbol === symbol && r.relationship === relationship && r.start === start)) return;
      if (best.length === 12) {
        limits.add("results");
        if (best[11].confidence >= confidence) return;
        best.pop();
      }
      best.push({ file, start, end: start, symbol, revision: input.revision, relationship, method, confidence, reason });
      best.sort((a, b) => b.confidence - a.confidence);
    };
    for (const diagnostic of diagnostics.slice(-12)) {
      if (diagnostic.file !== file) continue;
      if (diagnostic.fileHash !== input.revision || !Number.isInteger(diagnostic.line)
        || diagnostic.line < 1 || diagnostic.line > lines.length) limits.add("stale");
      else add("diagnostic", diagnostic.line, "diagnostic", "diagnostic");
    }
    if (scanSymbols(file, input.text, terms, add) === "lexical") limits.add("lexical");
    matches.push(...best);
  }
  const checked = new Map<string, boolean>();
  for (const match of matches.sort((a, b) => b.confidence - a.confidence || a.file.localeCompare(b.file) || a.start - b.start)) {
    if (references.length >= scope.results) { limits.add("results"); break; }
    if (!checked.has(match.file)) {
      const latest = source(root, match.file);
      checked.set(match.file, !!latest && latest !== "size" && latest.revision === match.revision);
    }
    if (!checked.get(match.file)) { limits.add("stale"); continue; }
    references.push(match);
    if (estimateTokens(render(report())) > scope.tokens) { limits.add("tokens"); break; }
  }
  // The coverage metadata itself counts against the same evidence budget.
  while (references.length && estimateTokens(render(report())) > scope.tokens) {
    references.pop();
    limits.add("tokens");
  }
  return report();
}

export function explore(cwd: string, prompt: string, scope: Scope, diagnostics?: readonly ExplorationDiagnostic[]) {
  return inspectScope(cwd, prompt, scope, diagnostics).references;
}

export function explorationHint(cwd: string, prompt: string, role: RoleDefinition | undefined, supported: boolean,
  diagnostics?: readonly ExplorationDiagnostic[]) {
  if (!supported || !role?.exploration) return "";
  const report = inspectScope(cwd, prompt, role.exploration, diagnostics);
  return report.references.length ? render(report) : "";
}
