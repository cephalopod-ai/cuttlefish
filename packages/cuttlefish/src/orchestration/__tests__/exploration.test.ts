import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { explore, explorationHint, inspectScope, narrowRoleTools, roleRequirement } from "../exploration.js";
import { parseRoles } from "../schemas.js";

it("ranks approved locations, rechecks revisions and never follows a symlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "explore-"));
  try {
    fs.writeFileSync(path.join(root, "call.ts"), "answer();");
    fs.writeFileSync(path.join(root, "def.ts"), "export function answer() { return 42; }");
    fs.symlinkSync(path.join(root, "def.ts"), path.join(root, "link.ts"));
    const scope = { files: ["link.ts", "../other.ts", "call.ts", "def.ts", "call.ts"], results: 8, tokens: 1500 };
    const prompt = "Trace answer across files";
    const refs = explore(root, prompt, scope);
    expect(refs.map(r => r.file)).toEqual(["def.ts", "call.ts"]);
    expect(JSON.stringify(refs)).not.toContain("return 42");
    fs.appendFileSync(path.join(root, "def.ts"), " ");
    expect(explore(root, prompt, scope)[0].revision).not.toBe(refs[0].revision);
    expect(explore(root, prompt, { ...scope, tokens: 0 })).toEqual([]);
    expect(explore(root, "fix answer", scope)).toEqual([]);
    expect(explorationHint(root, prompt, { id: "role", requiredTools: [], requiredCapabilities: [], exploration: scope }, false)).toBe("");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("separates structural evidence from caller guesses, aliases, tests and comments", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "explore-symbol-"));
  try {
    const files = {
      "noise.ts": "/*\n export function answer() {}\n*/\nconst sample = 'answer()';",
      "a.ts": "export function answer() { return 1 }",
      "b.ts": "export function answer() { return 2 }",
      "call.ts": "import {answer as run} from './a';\nrun();",
      "barrel.ts": "export {answer as result} from './b';",
      "a.test.ts": "import { answer } from './a';\nassert(answer());",
      "config.ts": "interface Limits { retries: number }\nconst registry = { answer };\nuse(settings.retries);",
      "fallback.py": "# answer()\ndef answer():\n    return 1",
    };
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
    const scope = { files: Object.keys(files), results: 24, tokens: 3000 };
    const report = inspectScope(root, "Trace answer Limits retries across files", scope);
    const refs = report.references;
    expect(refs.filter(r => r.relationship === "declaration" && r.method === "typescript").map(r => r.file)).toEqual(["a.ts", "b.ts"]);
    expect(refs.some(r => r.file === "noise.ts")).toBe(false);
    expect(refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "call.ts", start: 2, symbol: "answer", relationship: "possible caller" }),
      expect.objectContaining({ file: "barrel.ts", relationship: "re-export" }),
      expect.objectContaining({ file: "a.test.ts", start: 2, relationship: "test" }),
      expect.objectContaining({ file: "config.ts", symbol: "Limits", relationship: "interface" }),
      expect.objectContaining({ file: "config.ts", symbol: "answer", relationship: "registry entry" }),
      expect.objectContaining({ file: "config.ts", symbol: "retries", relationship: "property read" }),
      expect.objectContaining({ file: "fallback.py", start: 2, method: "lexical" }),
    ]));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("accounts for unavailable inputs, truncation and diagnostic freshness without exposing source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "explore-partial-"));
  try {
    fs.writeFileSync(path.join(root, "large.ts"), "x".repeat(128 * 1024 + 1));
    fs.writeFileSync(path.join(root, "base.ts"), "function findAnswer() {}\nfindAnswer();");
    const scope = { files: ["base.ts", "large.ts", "missing.ts"], results: 1, tokens: 1500 };
    const prompt = "Trace findAnswer across files";
    const result = inspectScope(root, prompt, scope);
    expect(result).toMatchObject({ coverage: "partial", inspected: 1, requested: 3 });
    expect(result.limits).toEqual(expect.arrayContaining(["unavailable", "size", "results"]));
    const diagnostic = { file: "base.ts", line: 2, fileHash: result.references[0].revision };
    expect(explore(root, prompt, scope, [diagnostic])[0]).toMatchObject({ start: 2, relationship: "diagnostic" });
    fs.appendFileSync(path.join(root, "base.ts"), "\n// changed");
    const changed = inspectScope(root, prompt, scope, [diagnostic]);
    expect(changed.references[0].relationship).toBe("declaration");
    expect(changed.limits).toContain("stale");
    expect(inspectScope(root, prompt, { ...scope, tokens: 64 }).limits).toContain("tokens");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("can only narrow role exposure and never weakens reviewer or worker restrictions", () => {
  const [role] = parseRoles({ roles: { analyst: { requiredCapabilities: ["analysis"], toolPolicy: "read_only" } } });
  expect(roleRequirement(role, { workspacePolicy: "shared" }, "shared")).toBe("read_only");
  expect(roleRequirement(undefined, { workspacePolicy: "read_only" }, "shared")).toBe("read_only");
  expect(roleRequirement(undefined, { workspacePolicy: "shared" }, "review_bundle")).toBe("read_only");
  expect(roleRequirement(undefined, { workspacePolicy: "shared" }, "implementation_worktree")).toBe("standard");
  expect(() => parseRoles({ roles: { analyst: { requiredCapabilities: ["analysis"], toolPolicy: "full" } } })).toThrow();
  expect(narrowRoleTools(["read", "search"], ["read", "shell"])).toEqual(["read"]);
  expect(narrowRoleTools(["read", "search"], [])).toEqual([]);
  expect(narrowRoleTools(["read", "search"])).toEqual(["read", "search"]);
});

it("keeps later declarations ahead of repeated calls and downgrades malformed syntax", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "explore-rank-"));
  try {
    fs.writeFileSync(path.join(root, "calls.ts"), "target();\n".repeat(24) + "function target() {}\n");
    fs.writeFileSync(path.join(root, "invalid.ts"), "export function target( {}\n");
    const report = inspectScope(root, "Trace target callers", {
      files: ["calls.ts", "invalid.ts"], results: 2, tokens: 1500,
    });
    expect(report.references).toMatchObject([
      { file: "calls.ts", start: 25, method: "typescript", relationship: "declaration" },
      { file: "invalid.ts", method: "lexical" },
    ]);
    expect(report.limits).toContain("lexical");
    expect(report.limits).toContain("results");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
