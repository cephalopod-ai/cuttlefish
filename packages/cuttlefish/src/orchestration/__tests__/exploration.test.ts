import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { explore, explorationHint } from "../exploration.js";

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
