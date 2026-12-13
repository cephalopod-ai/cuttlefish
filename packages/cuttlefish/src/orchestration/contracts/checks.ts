import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { ValidationStepV1 } from "./schema.js";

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
  const valid = op === "sha256" ? step.argv.length === 3 && /^[a-f0-9]{64}$/.test(symbol)
    : op === "wasm-i32" && step.argv.length === 4 && /^[a-zA-Z_]\w{0,80}$/.test(symbol)
      && /^-?\d{1,10}$/.test(expected) && Number(expected) === (Number(expected) | 0);
  if (!valid || !file || !file.split("/").every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part))
    || (step.cwdRelative && step.cwdRelative !== ".") || step.environment !== "minimal"
    || (step.expectedExitCodes && step.expectedExitCodes.join() !== "0")) {
    throw new Error("Unsupported check definition or isolation policy");
  }
}

export type CheckObservation = {
  id: string; spec: string; exit: number | null; signal: string | null; startedAt: string;
  durationMs: number; status: "passed" | "failed" | "incomplete"; diagnostic: string; signature: string;
};

// Reconstruct the patch in a private Git index. Read regular blobs only,
// avoiding checkout filters, symlinks and even temporary execution of test code.
export async function checkPatch(cwd: string, head: string, patch: Buffer, steps: ValidationStepV1[], signal: AbortSignal) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-validation-"));
  const git = (args: string[], input?: Buffer) => execFileSync("git", args, {
    cwd, env: { PATH: process.env.PATH, GIT_INDEX_FILE: path.join(dir, "index"), GIT_NO_REPLACE_OBJECTS: "1",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_NO_LAZY_FETCH: "1" },
    timeout: 10000, maxBuffer: 4 << 20, input, stdio: ["pipe", "pipe", "pipe"],
  });
  const results: CheckObservation[] = [];
  try {
    if (signal.aborted) return results;
    git(["read-tree", head]);
    if (patch.length) git(["apply", "--cached", "--whitespace=nowarn", "-"], patch);
    for (const step of steps) {
      assertSupportedCheck(step);
      const start = Date.now();
      let exit: number | null = null;
      let termination: string | null = null;
      let diagnostic = "Validation unavailable";
      try {
        const file = step.argv[1];
        const entry = git(["ls-files", "--stage", "--", file]).toString();
        if (!/^100(644|755) [a-f0-9]+ 0\t/.test(entry)) throw Error();
        const bytes = git(["cat-file", "blob", ":" + file]);
        const observed = await observe(dir, step, bytes, signal);
        exit = observed.exit;
        termination = observed.signal;
        diagnostic = observed.diagnostic;
      } catch { diagnostic = "Regular check input missing, unreadable or over 4 MiB"; }
      results.push({ id: step.id, spec: canonicalSha256(step), exit, signal: termination,
        startedAt: new Date(start).toISOString(), durationMs: Date.now() - start,
        status: exit === 0 && diagnostic === "ok" ? "passed" : exit === 1 && diagnostic !== "Validation unavailable" ? "failed" : "incomplete",
        diagnostic, signature: canonicalSha256({ id: step.id, diagnostic }) });
      if (signal.aborted) break;
    }
    return results;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function observe(cwd: string, step: ValidationStepV1, bytes: Buffer, signal: AbortSignal) {
  return new Promise<{ exit: number | null; signal: string | null; diagnostic: string }>(resolve => {
    const unavailable = { exit: null, signal: null, diagnostic: "Validation unavailable" };
    if (signal.aborted || process.versions.node.split(".")[0] !== "24") return resolve(unavailable);
    const child = spawn(process.execPath, [...flags, "-e", checker],
      { cwd, env: {}, stdio: ["pipe", "pipe", "ignore"], shell: false });
    let out = "";
    let reason = "";
    const stop = (why: string) => { reason ||= why; child.kill("SIGKILL"); };
    const abort = () => stop("Cancelled or claim lost");
    const timer = setTimeout(() => stop("Timeout"), step.timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => { if (out.length < 256) out += String(chunk).slice(0, 256); });
    child.on("error", () => { reason ||= unavailable.diagnostic; });
    child.stdin.on("error", () => { reason ||= unavailable.diagnostic; });
    child.on("close", (exit, sig) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve({ exit, signal: sig, diagnostic: reason || out.trim().slice(0, 256) || unavailable.diagnostic });
    });
    child.stdin.end(JSON.stringify({ argv: step.argv, data: bytes.toString("base64") }));
  });
}
