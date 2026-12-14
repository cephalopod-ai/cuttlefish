import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { ValidationStepV1 } from "./schema.js";
import { patchDigest } from "../lane-selection.js";
import { runIsolatedVitest } from "./isolated-vitest.js";
import { decodeProfileOutput, parseProfile, profilePassed, type PreparedProvider, type ValidationResult } from "./validation-profiles.js";

// Only a fixed program receives bytes on stdin. No imports, WASI, shell,
// repository scripts, runtime flags or environment come from the candidate.
const checker = String.raw`
const chunks = [];
process.stdin.on('data', b => chunks.push(b)).on('end', () => {
  try {
    const { argv, data } = JSON.parse(Buffer.concat(chunks));
    const bytes = Buffer.from(data, 'base64');
    if (argv[0] === 'sha256') {
      if (require('node:crypto').createHash('sha256').update(bytes).digest('hex') !== argv[2]) {
        console.log("file digest mismatch"); process.exitCode = 1;
      } else console.log("ok");
      return;
    }
    const module = new WebAssembly.Module(bytes);
    if (WebAssembly.Module.imports(module).length) throw Error();
    const fn = new WebAssembly.Instance(module, {}).exports[argv[2]];
    if (typeof fn !== 'function' || fn.length !== 0) throw Error();
    // JS converts i32, f32 and f64 results to Number. Link the export
    // against (module (import "m" "f" (func (result i32)))) to require
    // the exact Wasm signature before comparing the returned value.
    const signature = new WebAssembly.Module(Buffer.from("0061736d010000000105016000017f020701016d01660000", "hex"));
    new WebAssembly.Instance(signature, { m: { f: fn } });
    const actual = fn();
    if (!Number.isInteger(actual) || actual !== Number(argv[3])) {
      console.log("expected " + argv[3] + ", got " + (Number.isInteger(actual) ? actual : "non-integer"));
      process.exitCode = 1;
    } else console.log("ok");
  } catch { console.log("invalid or unsupported module/export"); process.exitCode = 1; }
});
`;
const flags = ["--permission", "--no-addons", "--max-old-space-size=64", "--wasm-max-mem-pages=256", "--wasm-max-table-size=65536"];
export const policy = { flags, origin: "operator", isolation: "node-permission", network: "no host imports",
  program: canonicalSha256(checker), runtime: process.version };

export function assertSupportedCheck(step: ValidationStepV1) {
  const [op, file, symbol, expected] = step.argv;
  if (step.environment !== "minimal" || (step.cwdRelative && step.cwdRelative !== ".")
    || (step.expectedExitCodes && step.expectedExitCodes.join() !== "0")) throw Error("Unsupported isolation policy");
  if (op === "profile-v1") {
    parseProfile(step);
    return;
  }
  const valid = op === "sha256" ? step.argv.length === 3 && /^[a-f0-9]{64}$/.test(symbol)
    : op === "wasm-i32" && step.argv.length === 4 && /^[a-zA-Z_]\w{0,80}$/.test(symbol)
      && /^-?\d{1,10}$/.test(expected) && Number(expected) === (Number(expected) | 0);
  if (!valid || !file || !file.split("/").every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part))) {
    throw new Error("Unsupported check definition or isolation policy");
  }
}

type Observation = ValidationResult & {
  status: "passed" | "failed" | "incomplete";
  signature: string;
  startedAt: string; completedAt: string; durationMs: number;
};

export type CheckObservation = Observation & {
  id: string; spec: string; head: string; patch: string;
  profile: string; profileRevision: string; environment: string; command: string[];
  baseline?: Observation;
  testChanges?: { introduced: string[]; persistent: string[]; resolved: string[] };
  comparison?: "resolved" | "introduced" | "unchanged" | "inconclusive" | "missing" | "clean";
};

// Only a complete run of the exact same operator-defined cases can prove
// that a formerly failing test has actually recovered.
function compareTests(ids: string[] | undefined, before: Observation, after: Observation) {
  if (!ids?.length) return;
  const complete = (o: Observation) => o.status !== "incomplete" && o.tests?.discovered === ids.length
    && o.tests.executed === ids.length && o.tests.skipped === 0 && o.tests.incomplete === 0
    && o.tests.passed + o.tests.failed === ids.length && o.failedTests?.length === o.tests.failed
    && o.tests.failed === new Set(o.failedTests).size && o.failedTests.every(id => ids.includes(id))
    && (o.status === "passed") === (o.tests.failed === 0);
  if (!complete(before) || !complete(after)) return;
  const a = new Set(before.failedTests), b = new Set(after.failedTests);
  return { introduced: ids.filter(id => !a.has(id) && b.has(id)), persistent: ids.filter(id => a.has(id) && b.has(id)),
    resolved: ids.filter(id => a.has(id) && !b.has(id)) };
}

function compare(before: Observation, after: Observation): CheckObservation["comparison"] {
  if (before.status === "incomplete") return "missing";
  if (after.status === "incomplete") return "inconclusive";
  if (before.status === "passed") return after.status === "passed" ? "clean" : "introduced";
  if (after.status === "passed") return "resolved";
  return before.signature === after.signature ? "unchanged" : "inconclusive";
}

function signature(id: string, result: Partial<ValidationResult>) {
  return canonicalSha256({ id, diagnostic: result.diagnostic, file: result.file, line: result.line, testId: result.testId,
    failedTests: result.failedTests });
}

/** Bind new evidence to its exact checkout, implementation and provider.
 * Old single-blob receipts retain their previous verification rules. */
export function checkMatches(step: ValidationStepV1, result: CheckObservation, patch: string, head?: string) {
  if (result.id !== step.id || result.spec !== canonicalSha256(step) || result.signature !== signature(step.id, result)) return false;
  if (step.argv[0] !== "profile-v1" && !result.profileRevision && !result.disposition && !result.patch) return true;
  if (result.patch !== patch || !result.head || (head && result.head !== head) || !Array.isArray(result.command)) return false;
  if (step.argv[0] !== "profile-v1") return result.profileRevision === policy.program && result.profile === step.argv[0]
    && result.environment === environment(policy.isolation) && canonicalSha256(result.command) === canonicalSha256(step.argv);
  const { provider, profile, digest } = parseProfile(step);
  const { baseline } = result;
  if (result.testChanges || profile.testIds) {
    const expected = baseline && compareTests(profile.testIds ?? profile.tests?.map(t => t.id), baseline, result);
    if (canonicalSha256(result.testChanges ?? null) !== canonicalSha256(expected ?? null)) return false;
  }
  if (profile.baseline !== !!baseline || (baseline && (baseline.signature !== signature(step.id, baseline)
    || result.comparison !== compare(baseline, result) || (baseline.status === "passed" && !profilePassed(profile, baseline))))) return false;
  return result.profileRevision === provider.revision && result.profile === provider.id
    && result.environment === environment(provider.isolation)
    && canonicalSha256(result.command) === canonicalSha256(["profile-v1", provider.id, digest])
    && (result.status !== "passed" || profilePassed(profile, result));
}

function environment(isolation: string) {
  return canonicalSha256({ isolation, runtime: process.version, platform: process.platform, arch: process.arch });
}

function incomplete(disposition: ValidationResult["disposition"], diagnostic: string, file?: string): ValidationResult {
  return { disposition, diagnostic, file, exit: null, signal: null };
}

type Git = (args: string[], input?: Buffer) => Buffer;

function readBlob(git: Git, file: string, base?: string) {
  const listing = base ? git(["ls-tree", base, "--", file]) : git(["ls-files", "--stage", "--", file]);
  const match = /^100(?:644|755) (?:blob )?([a-f0-9]+)(?: 0)?\t(.+)\n$/.exec(listing.toString());
  if (!match || match[2] !== file) throw Error("Regular blob required");
  return git(["cat-file", "blob", match[1]]);
}

async function observeStep(dir: string, git: Git, step: ValidationStepV1, signal: AbortSignal, timeout: number,
  base?: string, prepared?: PreparedProvider): Promise<ValidationResult> {
  const deadline = Date.now() + timeout;
  if (signal.aborted) return incomplete("cancelled", "Cancelled or claim lost");
  if (process.versions.node.split(".")[0] !== "24") return incomplete("unsupported", "Node 24 required");
  if (step.argv[0] !== "profile-v1") {
    const bytes = readBlob(git, step.argv[1], base);
    const observed = await observe(dir, flags, checker, { argv: step.argv, data: bytes.toString("base64") }, deadline, signal);
    if (observed.reason) return observed.reason;
    const { exit, signal: termination, text } = observed;
    const diagnostic = text.slice(0, 256);
    return { exit, signal: termination, diagnostic, disposition: exit === 0 && diagnostic === "ok" ? "passed"
      : exit === 1 && diagnostic ? "failed" : "incomplete" };
  }
  const { profile } = parseProfile(step);
  if (!prepared && !profile.image) return incomplete("unsupported", "Qualified validation provider or isolation unavailable");
  for (const input of profile.protectedFiles) {
    try {
      if (patchDigest(readBlob(git, input.path, base)) === input.sha256) continue;
    } catch { /* Missing or oversized protected inputs also block execution. */ }
    return incomplete("blocked", "Protected validation input changed or missing", input.path);
  }
  const files = [];
  const fileHashes = new Map<string, string>();
  let total = 0;
  for (const file of profile.files) {
    if (Date.now() >= deadline) return incomplete("timed_out", "Timeout");
    const bytes = readBlob(git, file, base);
    total += bytes.length;
    if (total > 4 << 20) return incomplete("blocked", "Profile input exceeds 4 MiB", file);
    fileHashes.set(file, patchDigest(bytes));
    files.push({ path: file, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: !!profile.image }).decode(bytes) });
  }
  if (profile.image) return runIsolatedVitest(dir, profile, files, deadline, signal);
  if (!prepared) return incomplete("unsupported", "Validation unavailable");
  const child = await observe(dir, prepared.flags, prepared.program, { profile, files, library: prepared.library }, deadline, signal);
  if (child.reason) return child.reason;
  try {
    const result = decodeProfileOutput(child.text, profile, child.exit);
    return { exit: child.exit, signal: child.signal, ...result, fileHash: result.file && fileHashes.get(result.file) };
  } catch { return { ...incomplete("incomplete", "Invalid or incomplete validation response"), exit: child.exit, signal: child.signal }; }
}

// Reconstruct the patch in a private Git index. Read regular blobs only,
// avoiding checkout filters, symlinks and execution of project code on the host.
export async function checkPatch(cwd: string, head: string, patch: Buffer, steps: ValidationStepV1[], signal: AbortSignal) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-validation-"));
  const git: Git = (args, input) => execFileSync("git", ["-c", "core.hooksPath=" + os.devNull,
    "-c", "core.fsmonitor=false", ...args], {
    cwd, env: { PATH: process.env.PATH, GIT_INDEX_FILE: path.join(dir, "index"), GIT_NO_REPLACE_OBJECTS: "1",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_NO_LAZY_FETCH: "1" },
    timeout: 10000, maxBuffer: 4 << 20, input, stdio: ["pipe", "pipe", "pipe"],
  });
  const results: CheckObservation[] = [];
  try {
    const frozen = git(["rev-parse", "--verify", "--end-of-options", head]).toString().trim();
    const hash = patchDigest(patch);
    git(["read-tree", frozen]);
    if (patch.length) git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);
    for (const step of steps) {
      assertSupportedCheck(step);
      const selected = step.argv[0] === "profile-v1" ? parseProfile(step) : undefined;
      const temp = fs.mkdtempSync(path.join(dir, "step-"));
      const start = Date.now();
      let runtime: PreparedProvider | undefined;
      try { if (!signal.aborted) runtime = selected?.provider.prepare?.(temp); }
      catch { /* Missing or modified toolchain always yields unsupported. */ }
      const run = async (base?: string): Promise<Observation> => {
        const started = Date.now();
        let result: ValidationResult;
        try {
          result = await observeStep(temp, git, step, signal, step.timeoutMs - (started - start), base, runtime);
        } catch {
          result = incomplete("incomplete", "Regular check input missing, unreadable or over 4 MiB");
        }
        return { ...result, signature: signature(step.id, result), startedAt: new Date(started).toISOString(),
          durationMs: Date.now() - started, completedAt: new Date().toISOString(),
          status: result.disposition === "passed" || result.disposition === "failed" ? result.disposition : "incomplete" };
      };
      const baseline = selected?.profile.baseline ? await run(frozen) : undefined;
      const candidate = await run();
      const ids = selected?.profile.testIds ?? selected?.profile.tests?.map(t => t.id);
      const testChanges = baseline && compareTests(ids, baseline, candidate);
      results.push({ ...candidate, id: step.id, spec: canonicalSha256(step), patch: hash, head: frozen,
        startedAt: new Date(start).toISOString(), durationMs: Date.now() - start,
        profile: selected?.provider.id ?? step.argv[0], profileRevision: selected?.provider.revision ?? policy.program,
        environment: environment(selected?.provider.isolation ?? policy.isolation),
        command: selected ? ["profile-v1", selected.provider.id, selected.digest] : step.argv,
        ...(baseline ? { baseline, testChanges, comparison: compare(baseline, candidate) } : {}) });
      fs.rmSync(temp, { recursive: true, force: true });
      if (signal.aborted) break;
    }
    return results;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function observe(cwd: string, args: string[], program: string, input: object, deadline: number, signal: AbortSignal) {
  return new Promise<{ exit: number | null; signal: string | null; text: string; reason?: ValidationResult }>(resolve => {
    const remaining = deadline - Date.now();
    const unavailable = incomplete("incomplete", "Validation unavailable");
    if (remaining <= 0 || signal.aborted) return resolve({ exit: null, signal: null, text: "",
      reason: signal.aborted ? incomplete("cancelled", "Cancelled or claim lost") : incomplete("timed_out", "Timeout") });
    const child = spawn(process.execPath, [...args, "-e", program],
      { cwd, env: {}, stdio: ["pipe", "pipe", "ignore"], shell: false });
    let out = "";
    let reason: ValidationResult | undefined;
    const stop = (why: ValidationResult) => { reason ??= why; child.kill("SIGKILL"); };
    const abort = () => stop(incomplete("cancelled", "Cancelled or claim lost"));
    const timer = setTimeout(() => stop(incomplete("timed_out", "Timeout")), remaining);
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => {
      if (out.length + chunk.length > 8192) stop(incomplete("incomplete", "Validation output exceeded limit"));
      else out += chunk.toString();
    });
    child.on("error", () => { reason ??= unavailable; });
    child.stdin.on("error", () => { reason ??= unavailable; });
    child.on("close", (exit, sig) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (!out.trim()) reason ??= unavailable;
      resolve({ exit, signal: sig, text: out.trim(), reason: reason && { ...reason, exit, signal: sig } });
    });
    child.stdin.end(JSON.stringify(input));
  });
}
