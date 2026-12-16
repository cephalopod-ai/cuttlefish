import { describe, expect, it } from "vitest";
import { buildInteractiveArgs } from "../claude-interactive-args.js";
import { CodexEngine } from "../codex.js";
import { CodexInteractiveEngine } from "../codex-interactive.js";
import { buildGrokHeadlessArgs } from "../grok.js";
import { KiroEngine } from "../kiro.js";
import type { EngineRunOpts } from "../../shared/types.js";

// Every CLI here parses an argument that starts with "-" as an option, so a
// Markdown bullet list as the message used to fail the turn before it started.
const BULLETS = "- fix the login bug\n- add a test";
const opts = (over: Partial<EngineRunOpts> = {}) => ({ prompt: BULLETS, cwd: "/tmp", ...over }) as EngineRunOpts;

function promptArg(args: string[]): string {
  const found = args.find((arg) => arg.includes("fix the login bug"));
  expect(found).toBeDefined();
  return found!;
}

describe("a prompt that starts with a dash", () => {
  it("is not an option on the Claude command line", () => {
    expect(promptArg(buildInteractiveArgs({ prompt: BULLETS, settingsPath: "/tmp/s.json" }))).toBe(` ${BULLETS}`);
  });

  it("is not an option on a resumed or fresh Codex command line", () => {
    const engine = new CodexEngine() as unknown as {
      buildResumeArgs(o: EngineRunOpts, p: string): string[];
      buildFreshArgs(o: EngineRunOpts, p: string): string[];
    };
    expect(promptArg(engine.buildResumeArgs(opts({ resumeSessionId: "t1" }), BULLETS))).toBe(` ${BULLETS}`);
    expect(promptArg(engine.buildFreshArgs(opts(), BULLETS))).toBe(` ${BULLETS}`);
  });

  it("is not an option on the Codex terminal command line", () => {
    const build = (CodexInteractiveEngine.prototype as unknown as {
      buildArgs(o: EngineRunOpts, p?: string, r?: string): string[];
    }).buildArgs;
    expect(promptArg(build.call({}, opts(), BULLETS))).toBe(` ${BULLETS}`);
  });

  it("is not an option on the Grok or Kiro command line", () => {
    expect(promptArg(buildGrokHeadlessArgs(opts(), BULLETS, "g1"))).toBe(` ${BULLETS}`);
    const kiro = new KiroEngine() as unknown as { buildArgs(o: EngineRunOpts, p: string): string[] };
    expect(promptArg(kiro.buildArgs(opts(), BULLETS))).toBe(` ${BULLETS}`);
  });

  it("leaves every other prompt byte-for-byte unchanged", () => {
    for (const prompt of ["hello", "/compact", " - already spaced", "a - b"]) {
      expect(buildInteractiveArgs({ prompt, settingsPath: "/tmp/s.json" })).toContain(prompt);
    }
  });
});
