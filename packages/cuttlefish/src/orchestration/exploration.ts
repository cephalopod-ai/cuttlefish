import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { wrapUntrustedMessage } from "../sessions/untrusted-input.js";
import { estimateTokens } from "../sessions/context-manager/budget.js";
import type { RoleDefinition } from "./types.js";

type Scope = NonNullable<RoleDefinition["exploration"]>;
export interface Reference {
  file: string; start: number; end: number; symbol: string; revision: string;
  relationship: "declaration" | "possible caller"; reason: string; confidence: number;
}

function source(root: string, file: string) {
  if (!file.split("/").every(p => /^[\w-][\w.-]*$/.test(p)) || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(file)) return;
  const target = path.join(root, file);
  try {
    if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile()) return;
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const size = fs.fstatSync(fd).size;
      if (size > 128 * 1024) return;
      const bytes = Buffer.alloc(size);
      if (fs.readSync(fd, bytes) !== size || bytes.includes(0)) return;
      return { text: bytes.toString(), revision: createHash("sha256").update(bytes).digest("hex") };
    } finally { fs.closeSync(fd); }
  } catch { return; } // Optional hints disappear when a file moves or is unavailable.
}

// Host-only search. The explorer receives no engine credentials, MCP
// configuration, shell, transcript or write capability.
export function explore(cwd: string, prompt: string, scope: Scope): Reference[] {
  if (!scope.results || scope.tokens < 64) return [];
  const terms = new Set(prompt.match(/\b[A-Za-z_]\w{3,63}\b/g)?.slice(0, 48));
  if (terms.size < 2 || !/\b(across|callers?|references?|impact|refactor|trace|flow|multi-file)\b/i.test(prompt)) return [];
  const root = fs.realpathSync(cwd);
  const matches: Reference[] = [];
  for (const file of new Set(scope.files.slice(0, 32))) {
    const input = source(root, file);
    if (!input) continue;
    const lines = input.text.split(/\r?\n/, 5000);
    const seen = new Set<string>();
    for (const [index, line] of lines.entries()) {
      if (line.length > 1024 || seen.size >= 12) continue;
      const declared = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|def|func|fn|struct)\s+(\w+)/.exec(line)?.[1];
      const symbol = declared && terms.has(declared) ? declared
        : [...line.matchAll(/\b(\w+)\s*\(/g)].find(m => terms.has(m[1]))?.[1];
      if (!symbol) continue;
      const definition = symbol === declared;
      const key = symbol + "/" + definition;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ file, start: index + 1, end: index + 1, symbol, revision: input.revision,
        relationship: definition ? "declaration" : "possible caller", confidence: definition ? 0.9 : 0.5,
        reason: definition ? "Named declaration" : "Call syntax" });
    }
  }
  const result: Reference[] = [];
  for (const match of matches.sort((a, b) => b.confidence - a.confidence || a.file.localeCompare(b.file) || a.start - b.start)) {
    if (result.length >= scope.results || estimateTokens(JSON.stringify([...result, match])) + 64 > scope.tokens) break;
    if (source(root, match.file)?.revision === match.revision) result.push(match);
  }
  return result;
}

export function explorationHint(cwd: string, prompt: string, role: RoleDefinition | undefined, supported: boolean) {
  if (!supported || !role?.exploration) return "";
  const references = explore(cwd, prompt, role.exploration);
  if (!references.length) return "";
  const hint = "\n\n" + wrapUntrustedMessage(JSON.stringify(references), { source: "local search" });
  return estimateTokens(hint) <= role.exploration.tokens ? hint : "";
}
