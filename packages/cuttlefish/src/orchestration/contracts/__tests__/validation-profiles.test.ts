import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ValidationStepV1 } from "../schema.js";
import { assertSupportedCheck, checkMatches, checkPatch } from "../checks.js";

const sample = { files: ["math.ts"], category: "unit", tests: [{ id: "increment", symbol: "add", args: [1, 2], expected: 3 }] };
const step = (opts: Record<string, unknown> = {}, provider = "typescript"): ValidationStepV1 => ({
  id: "math", argv: ["profile-v1", provider, JSON.stringify({ ...sample, ...opts })],
  timeoutMs: 10_000, environment: "minimal", network: "require_denied",
});
let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
const evaluate = async (check: ValidationStepV1, patch = Buffer.alloc(0) as Buffer) =>
  (await checkPatch(dir, "HEAD", patch, [check], new AbortController().signal))[0];

function candidate(source: string) {
  fs.writeFileSync(path.join(dir, "math.ts"), source);
  return git("diff", "--binary", "HEAD");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-check-project-"));
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "math.ts"), "export function add(a: number, b: number) { return a - b; }\n");
  fs.writeFileSync(path.join(dir, "entry.ts"), 'import { add } from "./math"; export function sum(a:number, b:number) { return add(a, b); }\n');
  fs.writeFileSync(path.join(dir, "package.json"), '{"scripts":{"test":"exit 0"}}');
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { force: true, recursive: true });
});

describe("approved project validation", () => {
  it("checks an actual frozen TypeScript patch and compares it with the pinned base", async () => {
    const patch = candidate("export function add(a:number, b:number) { return a + b; }\n");
    fs.writeFileSync(path.join(dir, "math.ts"), "throw 0;");
    const check = step({ baseline: true });
    const result = await evaluate(check, patch);
    expect(result).toMatchObject({ profile: "typescript", status: "passed", comparison: "resolved",
      patch: createHash("sha256").update(patch).digest("hex"),
      tests: { discovered: 1, executed: 1, passed: 1, failed: 0, skipped: 0, incomplete: 0 },
      baseline: { status: "failed", testId: "increment", file: "math.ts", line: 1 } });
    const head = git("rev-parse", "HEAD").toString().trim();
    expect(checkMatches(check, result, result.patch, head)).toBe(true);
    for (const changes of [{ profileRevision: "retired" }, { command: [] }, { environment: "other" },
      { head: "another" }, { patch: "changed" }, { baseline: undefined }, { tests: undefined }]) {
      expect(checkMatches(check, { ...result, ...changes }, result.patch, head)).toBe(false);
    }
  }, 25000);

  it("retains an existing failure and does not waive it", async () => {
    expect(await evaluate(step({ baseline: true }))).toMatchObject({ status: "failed", comparison: "unchanged",
      tests: { executed: 1, failed: 1 }, testId: "increment", failedTests: ["increment"],
      fileHash: createHash("sha256").update(fs.readFileSync(path.join(dir, "math.ts"))).digest("hex") });
  }, 25000);

  it("detects regression across two typed modules", async () => {
    const tests = [{ id: "sum", symbol: "sum", args: [2, 1], expected: 1 }];
    const result = await evaluate(step({ category: "integration", baseline: true, files: ["entry.ts", "math.ts"], tests }),
      candidate("export function add(a:number, b:number) { return a + b; }\n"));
    expect(result).toMatchObject({ status: "failed", comparison: "introduced", testId: "sum", baseline: { status: "passed" } });
  }, 25000);

  it("blocks zero discovered tests even on a successful harness exit", async () => {
    expect(await evaluate(step({ tests: [] }))).toMatchObject({ status: "incomplete", exit: 0,
      disposition: "blocked", tests: { discovered: 0, executed: 0 } });
  }, 15000);

  it("ignores project scripts and rejects changed protected inputs", async () => {
    const file = path.join(dir, "package.json");
    const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    fs.writeFileSync(file, '{"scripts":{"test":"echo changed"}}');
    const result = await evaluate(step({ protectedFiles: [{ path: "package.json", sha256 }] }), git("diff", "HEAD"));
    expect(result).toMatchObject({ status: "incomplete", disposition: "blocked", file: "package.json" });
  });

  it("withholds a pass on unavailable enforcement, compiler or runtime", async () => {
    vi.stubEnv("CUTTLEFISH_VALIDATION_TYPESCRIPT", path.join(dir, "math.ts"));
    expect(await evaluate(step())).toMatchObject({ status: "incomplete", disposition: "unsupported" });
    const fixtures = {
      pytest: ["src/sum.py", "tests/test_sum.py"], cargo: ["Cargo.toml", "src/lib.rs"],
      swiftpm: ["Package.swift", "Tests/MathTests.swift"], xcode: ["Math.xcodeproj/project.pbxproj", "MathTests/Sum.swift"],
    };
    for (const [provider, files] of Object.entries(fixtures)) {
      expect(await evaluate(step({ files, category: "unit", tests: undefined }, provider))).toMatchObject({
        status: "incomplete", disposition: "unsupported",
      });
    }
  });

  it.each(["typecheck", "compile", "lint", "format"])("runs the %s profile independently", async category => {
    const check = step({ category, tests: undefined });
    expect(await evaluate(check)).toMatchObject({ status: "passed", diagnostic: "ok" });
    const patch = candidate(category === "format" ? "export const x = 42;  \n" : "export const x: number = 'private-secret';\n");
    const failed = await evaluate(check, patch);
    expect(failed).toMatchObject({ status: "failed", file: "math.ts", line: 1 });
    expect(JSON.stringify(failed)).not.toContain("private-secret");
  }, 25000);

  it("never executes a module initializer or candidate plugins", async () => {
    const patch = candidate('throw new Error("private-secret"); export function add(a:number,b:number){return a+b;}\n');
    const result = await evaluate(step(), patch);
    expect(result).toMatchObject({ disposition: "unsupported", status: "incomplete" });
    expect(result.diagnostic).not.toContain("private-secret");
  }, 15000);

  it("refuses compiler suppression and does not activate Git hooks during validation", async () => {
    const hooks = path.join(dir, "hooks");
    fs.mkdirSync(hooks);
    const patch = candidate("// @ts-nocheck\nexport function add(a,b){return a+b;}\n");
    fs.writeFileSync(path.join(hooks, "post-index-change"), "#!/bin/sh\ntouch hook-activated\n", { mode: 0o700 });
    git("config", "core.hooksPath", hooks);
    expect(await evaluate(step(), patch)).toMatchObject({ disposition: "blocked", status: "incomplete" });
    expect(fs.existsSync(path.join(dir, "hook-activated"))).toBe(false);
  }, 15000);

  it("rejects unknown providers, extra capabilities, and escaping paths before dispatch", () => {
    for (const check of [step({}, "shell"), step({ command: "test" }), step({ files: ["../secret"] }),
      { ...step(), network: "inherit" as const }, step({ tests: [sample.tests[0], sample.tests[0]] })]) {
      expect(() => assertSupportedCheck(check)).toThrow();
    }
  });
});
