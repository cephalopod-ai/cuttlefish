import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { ValidationStepV1 } from "./schema.js";
import { vitestRevision } from "./isolated-vitest.js";
import { projectChecker } from "./typescript-project.js";

export const validationPath = z.string().max(512).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*$/);
const scalar = z.union([z.number().finite(), z.string().max(512), z.boolean(), z.null()]);
const testCase = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  symbol: z.string().regex(/^[a-zA-Z_]\w{0,80}$/),
  args: z.array(scalar).max(16), expected: scalar,
}).strict();

const categories = ["compile", "typecheck", "unit", "integration", "lint", "format", "regression", "acceptance"] as const;
const profileSchema = z.object({
  category: z.enum(categories),
  files: z.array(validationPath).min(1).max(32),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  // Match the reporter's fullName verbatim. These are single-line labels, never command arguments.
  testIds: z.array(z.string().min(1).max(128).regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+$/u)).min(1).max(64).optional(),
  tests: z.array(testCase).max(64).optional(),
  protectedFiles: z.array(z.object({ path: validationPath, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(16).default([]),
  baseline: z.boolean().default(false),
}).strict();

export type ValidationProfileV1 = z.infer<typeof profileSchema>;
export type TestCounts = { discovered: number; executed: number; passed: number; failed: number; skipped: number; incomplete: number };
export type Disposition = "passed" | "failed" | "blocked" | "skipped" | "timed_out" | "cancelled" | "unsupported" |
  "incomplete" | "stale" | "unverified";
export type ValidationResult = {
  disposition: Disposition; diagnostic: string; exit: number | null; signal: string | null;
  tests?: TestCounts; file?: string; fileHash?: string; line?: number; testId?: string; failedTests?: string[];
};

export type PreparedProvider = { flags: string[]; program: string; library: string };

export interface ValidationProviderV1 {
  readonly id: string;
  readonly revision: string;
  readonly isolation: string;
  readonly categories: readonly ValidationProfileV1["category"][];
  prepare?(dir: string): PreparedProvider;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// The application distribution need not contain a compiler. A source install
// can use the pinned dev dependency. Never resolve a package from the task cwd,
// or trust mutable dependency contents simply because a package version matches.
const compiler = {
  version: "6.0.3",
  js: "569177652966bd528c319171c7dd22860dbf72bde116cbc4f644f1d02bb12e39",
  lib: "bcd24271a113971ba9eb71ff8cb01bc6b0f872a85c23fdbe5d93065b375933cd",
};
const flags = ["--permission", "--no-addons", "--disallow-code-generation-from-strings", "--max-old-space-size=160"];
const typescript: ValidationProviderV1 = {
  id: "typescript", revision: canonicalSha256({ compiler, flags, projectChecker, version: 1 }),
  isolation: "frozen-blobs/no-source-execution", categories,
  prepare(dir) {
    const location = process.env.CUTTLEFISH_VALIDATION_TYPESCRIPT ?? createRequire(import.meta.url).resolve("typescript");
    if (!path.isAbsolute(location)) throw Error("Trusted compiler required");
    const pinned = (file: string, expected: string) => {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 12 << 20) throw Error("Compiler unavailable");
      const bytes = fs.readFileSync(file);
      if (digest(bytes) !== expected) throw Error("Compiler revision mismatch");
      return bytes;
    };
    const source = pinned(location, compiler.js);
    const library = pinned(path.join(path.dirname(location), "lib.es5.d.ts"), compiler.lib).toString();
    const file = path.join(dir, "compiler.cjs");
    // Copy verified bytes once. An operator package upgrade while checking
    // cannot change the loaded program between the baseline and candidate.
    fs.writeFileSync(file, source, { mode: 0o400, flag: "wx" });
    return { program: projectChecker, flags: [...flags, "--allow-fs-read=" + fs.realpathSync(file)], library };
  },
};

// Additional runtimes require a qualified isolated host. Keep explicit
// capability requests representable, without delegating to a local shell.
export const validationProviders: readonly ValidationProviderV1[] = [
  typescript,
  { id: "vitest", revision: vitestRevision, isolation: "linux-container-v1", categories: ["unit", "regression", "integration", "acceptance"] },
  ...["pytest", "cargo", "swiftpm", "xcode"].map(id => ({
    id, revision: "unqualified-v1", isolation: "external-sandbox-required", categories,
  })),
];

export function parseProfile(step: ValidationStepV1) {
  const provider = validationProviders.find(p => p.id === step.argv[1]);
  if (!provider || step.argv.length !== 3 || step.network !== "require_denied") throw Error("Unsupported validation profile");
  let profile: ValidationProfileV1;
  try { profile = profileSchema.parse(JSON.parse(step.argv[2])); }
  catch { throw Error("Invalid validation profile"); }
  const ids = profile.testIds ?? profile.tests?.map(t => t.id) ?? [];
  if (provider.id === "vitest") {
    const suites = profile.files.filter(f => f.endsWith(".test.ts"));
    if (!profile.image || !profile.testIds || profile.tests || !suites.length
      || suites.some(f => !profile.protectedFiles.some(p => p.path === f))
      || profile.files.some(f => !f.endsWith(".ts") || f.split("/").includes("node_modules")
        || /(?:^|\/)(?:vite|vitest)\.config\./.test(f))) throw Error("Invalid protected Vitest suite");
  } else if (profile.image || profile.testIds) throw Error("Unsupported profile settings");
  const needsCases = ["unit", "regression", "integration", "acceptance"].includes(profile.category);
  if (new Set(ids).size !== ids.length || new Set(profile.files).size !== profile.files.length
    || new Set(profile.protectedFiles.map(f => f.path)).size !== profile.protectedFiles.length
    || !provider.categories.includes(profile.category)
    || (provider === typescript && (profile.files.some(f => !f.endsWith(".ts") || f.endsWith(".d.ts"))
      || needsCases !== !!profile.tests))) {
    throw Error("Invalid validation profile inputs or test cases");
  }
  return { provider, profile, digest: canonicalSha256({ profile, provider: provider.id, revision: provider.revision }) };
}

export function checksPolicy(steps: ValidationStepV1[], legacy: unknown) {
  const profiles = steps.filter(s => s.argv[0] === "profile-v1").map(s => parseProfile(s).digest);
  return canonicalSha256(profiles.length ? { legacy, profiles } : legacy);
}

const count = z.number().int().min(0).max(64);
const outputSchema = z.object({
  disposition: z.enum(["passed", "failed", "blocked", "unsupported", "incomplete"]),
  diagnostic: z.string().min(1).max(256),
  tests: z.object({ discovered: count, executed: count, passed: count, failed: count, skipped: count, incomplete: count }).strict().optional(),
  file: validationPath.optional(), line: z.number().int().positive().optional(), testId: testCase.shape.id.optional(),
  failedTests: z.array(testCase.shape.id).max(64).optional(),
}).strict();

export function decodeProfileOutput(text: string, profile: ValidationProfileV1, exit: number | null): Omit<ValidationResult, "exit" | "signal"> {
  const result = outputSchema.parse(JSON.parse(text));
  const { tests } = result;
  if (result.file && !profile.files.includes(result.file)) throw Error("Unknown diagnostic source");
  if (result.testId && !profile.tests?.some(t => t.id === result.testId)) throw Error("Unknown test");
  if (result.failedTests && (result.failedTests.length !== tests?.failed || new Set(result.failedTests).size !== tests.failed
    || result.failedTests.some(id => !profile.tests?.some(t => t.id === id)))) throw Error("Unknown failed tests");
  if (result.disposition === "passed" && !profilePassed(profile, { ...result, signal: null, exit })) throw Error("Incomplete validation");
  if (result.disposition === "failed" && exit !== 1) throw Error("Unconfirmed failure");
  if (tests && (tests.executed !== tests.passed + tests.failed || tests.discovered !== tests.executed + tests.skipped + tests.incomplete)) {
    throw Error("Invalid test counts");
  }
  return result;
}

export function profilePassed(profile: ValidationProfileV1, result: Partial<ValidationResult>) {
  const { tests } = result;
  return result.disposition === "passed" && result.exit === 0 && result.signal === null && result.diagnostic === "ok"
    && !result.failedTests?.length && (!profile.tests && !profile.testIds ? !tests : (!!tests && tests.discovered > 0 && tests.discovered === (profile.testIds ?? profile.tests)!.length
      && tests.passed === tests.discovered && tests.executed === tests.discovered
      && tests.skipped === 0 && tests.incomplete === 0 && tests.failed === 0));
}
