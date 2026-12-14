import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { ValidationProfileV1, ValidationResult } from "./validation-profiles.js";

const docker = promisify(execFile);
const limits = [
  "--pull=never", "--network=none", "--read-only", "--user=65534:65534", "--cap-drop=ALL",
  "--security-opt=no-new-privileges", "--memory=512m", "--memory-swap=512m", "--cpus=1", "--pids-limit=64",
  "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=64m", "--log-driver=none", "--workdir=/suite/project",
  "--env=XDG_DATA_HOME=/tmp/data", "--entrypoint=/usr/local/bin/node",
];

// Check the effective Linux restrictions before importing the project.
// The image and Vitest installation are operator-owned. Never load repo
// configuration, run package scripts, or install dependencies at check time.
const bootstrap = String.raw`
const fs = require("node:fs");
const read = file => fs.readFileSync(file, "utf8");
const status = read("/proc/self/status");
const mounts = read("/proc/mounts").split("\n").map(line => line.split(" "));
const readonly = dir => mounts.some(row => row[1] === dir && row[3].split(",").includes("ro"));
const [quota, period] = read("/sys/fs/cgroup/cpu.max").split(" ").map(Number);
if (process.getuid() !== 65534 || !/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status)
  || !readonly("/") || !readonly("/suite/project") || fs.readdirSync("/sys/class/net").some(n => n !== "lo")
  || !(Number(read("/sys/fs/cgroup/memory.max")) <= 536870912) || !(Number(read("/sys/fs/cgroup/pids.max")) <= 64)
  || !(quota > 0 && quota <= period) || process.versions.node.split(".")[0] !== "24") process.exit(125);
const vitest = JSON.parse(read("/suite/node_modules/vitest/package.json"));
const lock = JSON.parse(read("/suite/package-lock.json")).packages;
if (vitest.version !== "5.1.0" || lock["node_modules/vitest"].version !== vitest.version
  || !lock["node_modules/vitest"].integrity) process.exit(125);
const manifest = JSON.parse(process.argv.splice(1, 1)[0]);
for (const [file, hash] of manifest) {
  if (require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== hash) process.exit(125);
}
// A host interruption must not leave a detached suite running indefinitely.
setTimeout(() => process.exit(124), Number(process.argv.splice(1, 1)[0])).unref();
function guard() {
  return {
    onTestRunEnd(modules, errors, reason) {
      const broken = task => task.type === "suite" && (task.result?.errors?.length || task.tasks.some(broken));
      if (reason === "interrupted" || errors.length || modules.some(m => broken(m.task))) process.exit(125);
    },
  };
}
fs.writeFileSync("/tmp/vitest.config.mjs", "export default { cacheDir:'/tmp/cache', test:{ pool:'forks', "
  + "fsModuleCache:false, reporters:[(" + guard.toString() + ")(), ['json',{stdout:true}]] } }");
process.argv = [process.execPath, "/suite/node_modules/vitest/vitest.mjs", "run", "--config=/tmp/vitest.config.mjs",
  "--no-cache", "--no-file-parallelism", "--maxWorkers=1", "--silent=true", ...process.argv.slice(1)];
import("/suite/node_modules/vitest/vitest.mjs");
`;

export const vitestRevision = canonicalSha256({ bootstrap, limits, protocol: 1 });
const unavailable = (disposition: ValidationResult["disposition"], diagnostic: string): ValidationResult =>
  ({ disposition, diagnostic, exit: null, signal: null });

/** No suite failures, unhandled errors, skips or incomplete discoveries can count as a pass. */
function report(text: string, exit: number, files: string[], expected: string[]): ValidationResult {
  const data = JSON.parse(text);
  const suites = data.testResults;
  const expectedFiles = new Set(files.map(file => "/suite/project/" + file));
  const missing = new Set(expected);
  const failedTests: string[] = [];
  if (!Array.isArray(suites) || data.numTotalTests !== expected.length || data.numPendingTests !== 0
    || data.numTodoTests !== 0 || data.numPendingTestSuites !== 0) throw Error("Incomplete suite");
  for (const suite of suites) {
    if (suite.message || !expectedFiles.delete(suite.name) || !suite.assertionResults?.length) throw Error("Unexpected suite");
    const before = failedTests.length;
    for (const test of suite.assertionResults) {
      if (!missing.delete(test.fullName)) throw Error("Unexpected test");
      if (test.status === "failed") failedTests.push(test.fullName);
      else if (test.status !== "passed") throw Error("Skipped test");
    }
    if (suite.status !== (before === failedTests.length ? "passed" : "failed")) throw Error("Suite error");
  }
  const failed = failedTests.length;
  const passed = expected.length - failed;
  if (missing.size || expectedFiles.size || data.numFailedTests !== failed || data.numPassedTests !== passed
    || data.success !== !failed || exit !== (failed ? 1 : 0)) throw Error("Inconsistent suite");
  return { disposition: failed ? "failed" : "passed", exit, signal: null,
    tests: { discovered: expected.length, executed: expected.length, skipped: 0, incomplete: 0, passed, failed },
    failedTests, testId: failedTests[0], diagnostic: failed ? "Vitest assertion failed" : "ok" };
}

export async function runIsolatedVitest(dir: string, profile: ValidationProfileV1,
  files: { path: string; text: string }[], deadline: number, signal: AbortSignal): Promise<ValidationResult> {
  if (!profile.image || !profile.testIds?.length || profile.image !== process.env.CUTTLEFISH_VITEST_IMAGE) {
    return unavailable("unsupported", "Approved Vitest image unavailable");
  }
  // Colima shares the home directory but not the host temporary directory.
  // Mount only the read-only child of a private staging directory.
  const staging = fs.mkdtempSync(path.join(os.homedir(), ".cf-validation-"));
  try {
    return await runSuite(staging, dir, profile.image, profile.testIds, files, deadline, signal);
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

async function runSuite(staging: string, dir: string, image: string, testIds: string[],
  files: { path: string; text: string }[], deadline: number, signal: AbortSignal) {
  const root = fs.mkdtempSync(path.join(staging, "project-"));
  fs.chmodSync(root, 0o755);
  for (const file of files) {
    const dest = path.join(root, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
    fs.writeFileSync(dest, file.text, { flag: "wx", mode: 0o444 });
  }
  const manifest = files.map(f => [f.path, createHash("sha256").update(f.text).digest("hex")]);
  const tests = files.map(f => f.path).filter(file => file.endsWith(".test.ts"));
  const name = "cf-vitest-" + randomUUID();
  const timeout = deadline - Date.now();
  const args = ["run", "--name", name, ...limits, "--mount", "type=bind,readonly,src=" + fs.realpathSync(root)
    + ",dst=/suite/project", image, "-e", bootstrap, JSON.stringify(manifest), String(timeout), ...tests];
  if (signal.aborted) return unavailable("cancelled", "Validation cancelled");
  if (timeout <= 0) return unavailable("timed_out", "Validation timeout");
  let result: ValidationResult;
  try {
    const { stdout } = await docker("docker", args, { cwd: dir, timeout, signal, killSignal: "SIGKILL", maxBuffer: 256 << 10 });
    result = report(stdout, 0, tests, testIds);
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; killed?: boolean };
    if (signal.aborted) result = unavailable("cancelled", "Validation cancelled");
    else if (failure.code === 124 || failure.killed || Date.now() >= deadline) result = unavailable("timed_out", "Validation timeout");
    else if (failure.code === 1 && failure.stdout) {
      try { result = report(failure.stdout, 1, tests, testIds); }
      catch { result = unavailable("incomplete", "Invalid or incomplete Vitest report"); }
    } else result = unavailable("incomplete", "Vitest isolation or report unavailable");
  }
  // Terminating a Docker client alone does not stop a running container.
  try { await docker("docker", ["rm", "--force", name], { cwd: dir, timeout: 5000, maxBuffer: 4096 }); }
  catch {
    return unavailable("incomplete", "Container cleanup unconfirmed");
  }
  if (signal.aborted) return unavailable("cancelled", "Validation cancelled");
  if (Date.now() >= deadline) return unavailable("timed_out", "Validation timeout");
  return result;
}
