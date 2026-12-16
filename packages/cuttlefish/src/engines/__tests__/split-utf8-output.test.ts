import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EngineRunOpts, InterruptibleEngine } from "../../shared/types.js";

vi.mock("../../sessions/registry.js", () => ({ getMessages: () => [] }));

import { CodexEngine } from "../codex.js";
import { GrokEngine } from "../grok.js";
import { KiloEngine } from "../kilo.js";
import { KiroEngine } from "../kiro.js";
import { OllamaEngine } from "../ollama.js";

const TEXT = "Grüße 🐙 完了";
let dir = "";

/** A real child process that writes `output` one byte at a time. */
function slowCli(name: string, output: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}
const bytes = Buffer.from(${JSON.stringify(output)});
let i = 0;
(function next() {
  if (i >= bytes.length) return;
  process.stdout.write(bytes.subarray(i, ++i), () => setTimeout(next, 1));
})();
`, { mode: 0o755 });
  return file;
}

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-utf8-")); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("engine output split inside a multi-byte character", () => {
  const cases: Array<[string, () => InterruptibleEngine, string]> = [
    ["codex", () => new CodexEngine({ codexSessionsDir: path.join(dir, "none") }),
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: TEXT } })}\n${JSON.stringify({ type: "turn.completed", usage: {} })}\n`],
    ["grok", () => new GrokEngine(),
      `${JSON.stringify({ type: "text", data: TEXT })}\n${JSON.stringify({ type: "end", stopReason: "EndTurn" })}\n`],
    ["kiro", () => new KiroEngine({ authProbe: async () => ({ ok: true }), listSessions: async () => "k1" }), `${TEXT}\n`],
    ["ollama", () => new OllamaEngine(), `${TEXT}\n`],
    ["kilo", () => new KiloEngine(), `${TEXT}\n`],
  ];

  it.each(cases)("%s returns the text intact", async (name, create, output) => {
    const result = await create().run({ prompt: "hi", cwd: dir, sessionId: `s-${name}`, bin: slowCli(name, output) } as EngineRunOpts);
    expect(result.result).toContain(TEXT);
    expect(result.result).not.toContain("�");
  });
});
