import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runContractV1Schema, type ValidationStepV1 } from "../schema.js";
import { canonicalizeRunContract } from "../canonicalize.js";
import { parseAdmission } from "../admission.js";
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

  it("reports persistent, introduced and resolved failures on the same frozen test set", async () => {
    const tests = [3, -1, 0].map((expected, i) => ({ ...sample.tests[0], id: "test" + i, expected }));
    const check = step({ baseline: true, tests });
    const result = await evaluate(check, candidate("export function add(a:number,b:number){return a+b;}\n"));
    expect(result).toMatchObject({ status: "failed", comparison: "inconclusive",
      testChanges: { introduced: ["test1"], persistent: ["test2"], resolved: ["test0"] } });
    expect(checkMatches(check, { ...result, testChanges: { introduced: [], persistent: [], resolved: [] } }, result.patch)).toBe(false);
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

const image = process.env.CUTTLEFISH_VITEST_IMAGE;
function suite(source: string, testIds = ["addition", "subtraction", "persistent"]) {
  fs.writeFileSync(path.join(dir, "math.test.ts"), source);
  git("add", "math.test.ts");
  git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "trusted tests");
  return step({ files: ["math.ts", "entry.ts", "math.test.ts"], image: image ?? "sha256:" + "0".repeat(64),
    tests: undefined, testIds, protectedFiles: [{ path: "math.test.ts", sha256: createHash("sha256").update(source).digest("hex") }] }, "vitest");
}
const trusted = `import { test, expect } from "vitest";
import { sum } from "./entry";
test("addition", () => expect(sum(2, 1)).toBe(3));
test("subtraction", () => expect(sum(2, 1)).toBe(1));
test("persistent", () => expect(sum(2, 1)).toBe(0));
`;

it("requires a protected suite and refuses unavailable isolation", async () => {
  const check = suite(trusted);
  vi.stubEnv("CUTTLEFISH_VITEST_IMAGE", "");
  expect(await evaluate(check)).toMatchObject({ disposition: "unsupported", status: "incomplete" });
  const bad = JSON.parse(check.argv[2]);
  bad.protectedFiles = [];
  expect(() => assertSupportedCheck({ ...check, argv: ["profile-v1", "vitest", JSON.stringify(bad)] })).toThrow();
  fs.writeFileSync(path.join(dir, "math.test.ts"), "throw 0");
  expect(await evaluate(check, git("diff", "HEAD"))).toMatchObject({ disposition: "blocked", file: "math.test.ts" });
});

const fullName = "math: add(2, 1) calculates a + b";
const nested = `import { describe, test, expect } from "vitest";
import { sum } from "./entry";
describe("math: add(2, 1)", () => test("calculates a + b", () => expect(sum(2, 1)).toBe(3)));
`;

it("admits exact Vitest names with punctuation and rejects controls, duplicates and oversized names", () => {
  const check = suite(nested, [fullName]);
  const contract = runContractV1Schema.parse({
    schemaVersion: "1", taskId: "test", coordinatorId: "c", prompt: "Fix addition", mode: "single_worker", cwd: dir,
    sourceDriftPolicy: "block", completionPolicy: "evidence_required", routing: { requiredRoles: ["implementer"] },
    validation: { steps: [check] },
    successCriteria: [{ id: "pass", statement: "Pass", evidence: [{ kind: "validation_step", stepId: check.id }] }],
  });
  vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(contract));
  const admission = parseAdmission(contract, undefined, {
    roles: [{ id: "implementer", requiredCapabilities: ["coding"], requiredTools: [] }],
    workers: [{ id: "a", provider: "mock", family: "test", tier: "test", costClass: "low", capabilities: ["coding"],
      tools: [], workspacePolicy: "isolated_worktree", maxConcurrentTasks: 1 }],
    coordinatorTemplates: [], quotas: { providers: {}, families: {} },
  });
  expect(admission?.contract.validation?.steps).toEqual([check]);
  for (const testIds of [[fullName, fullName], ["a\nb"], ["x\u001b"], ["x".repeat(129)], [""]]) {
    const profile = { ...JSON.parse(check.argv[2]), testIds };
    expect(() => assertSupportedCheck({ ...check, argv: ["profile-v1", "vitest", JSON.stringify(profile)] })).toThrow();
  }
});

describe.runIf(image)("operator-pinned Vitest image", () => {
  it("preserves exact nested names through Vitest, baseline comparison and replay", async () => {
    const check = suite(nested, [fullName]);
    check.argv[2] = JSON.stringify({ ...JSON.parse(check.argv[2]), baseline: true });
    const result = await evaluate(check, candidate("export function add(a:number,b:number){return a+b;}\n"));
    expect(result).toMatchObject({ status: "passed", baseline: { failedTests: [fullName] },
      testChanges: { introduced: [], persistent: [], resolved: [fullName] } });
    expect(checkMatches(check, result, result.patch)).toBe(true);
  }, 25000);

  it("executes frozen modules against the protected suite and classifies simultaneous changes", async () => {
    const check = suite(trusted);
    check.argv[2] = JSON.stringify({ ...JSON.parse(check.argv[2]), baseline: true });
    const patch = candidate("export function add(a:number,b:number){return a+b;}\n");
    candidate("throw 0;");
    const result = await evaluate(check, patch);
    expect(result).toMatchObject({ status: "failed", baseline: { status: "failed" },
      testChanges: { introduced: ["subtraction"], persistent: ["persistent"], resolved: ["addition"] } });
    expect(checkMatches(check, result, result.patch)).toBe(true);
  }, 25000);

  it("requires a complete successful run", async () => {
    const check = suite(trusted.split('test("subtraction"')[0], ["addition"]);
    const result = await evaluate(check, candidate("export function add(a:number,b:number){return a+b;}\n"));
    expect(result).toMatchObject({ status: "passed", tests: { executed: 1, failed: 0 } });
    expect(checkMatches(check, result, result.patch)).toBe(true);
  }, 15000);

  it("never approves zero tests", async () => {
    expect(await evaluate(suite("export {};"))).toMatchObject({ status: "incomplete" });
  }, 15000);

  it("withholds test comparisons for a failed hook even with a known assertion failure", async () => {
    const check = suite(trusted + 'import { afterAll } from "vitest"; afterAll(() => { throw Error("hook"); });');
    expect(await evaluate(check)).toMatchObject({ status: "incomplete" });
  }, 15000);

  it("cancels a running suite", async () => {
    const control = new AbortController();
    const check = suite('import { test } from "vitest"; test("pending", () => new Promise(() => {}));', ["pending"]);
    const result = checkPatch(dir, "HEAD", Buffer.alloc(0), [check], control.signal);
    setTimeout(() => control.abort(), 1000);
    expect(await result).toMatchObject([{ disposition: "cancelled", status: "incomplete" }]);
  }, 15000);
});
