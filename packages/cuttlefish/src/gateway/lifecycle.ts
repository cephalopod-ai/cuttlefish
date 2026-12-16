import { execSync, spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeWriteFile } from "../shared/safe-write.js";
import { PID_FILE, CUTTLEFISH_HOME, LOGS_DIR } from "../shared/paths.js";
import { logger } from "../shared/logger.js";
import type { CuttlefishConfig } from "../shared/types.js";
import { startGateway } from "./server.js";
import { loadConfig } from "../shared/config.js";
import { installProcessErrorHandlers } from "./process-guards.js";
import { pidReusedSince } from "../shared/pid.js";
import { parseGatewayPid } from "./lifecycle-pid.js";

const MIN_NODE_MAJOR = 24;
const DAEMON_LOCK_FILE = path.join(CUTTLEFISH_HOME, "daemon.lock");
export const RESTART_LOCK_FILE = path.join(CUTTLEFISH_HOME, "restart.lock");

/**
 * Return a Node.js executable that satisfies the minimum required major version.
 * Falls back to process.execPath (and logs a warning) if none can be found.
 *
 * Search order: current execPath → PATH → hermit → nvm/fnm → ~/.local/bin
 */
function resolveNodeExecutable(): string {
  const current = process.execPath;
  if (nodeMajor(current) >= MIN_NODE_MAJOR) return current;

  // Candidates from common version managers and install locations.
  const home = os.homedir();
  const candidates: string[] = [
    // hermit (project-local or user-level)
    path.join(home, ".cache", "hermit", "pkg", `node-${MIN_NODE_MAJOR}.x.x`, "bin", "node"),
    // try any hermit node-24.* directory
    ...hermitNodeCandidates(home),
    // nvm
    ...nvmCandidates(home),
    // fnm
    ...fnmCandidates(home),
    // asdf
    path.join(home, ".asdf", "shims", "node"),
    // system / user local
    "/usr/local/bin/node",
    "/usr/bin/node",
    path.join(home, ".local", "bin", "node"),
  ];

  for (const bin of candidates) {
    if (fs.existsSync(bin) && nodeMajor(bin) >= MIN_NODE_MAJOR) {
      logger.info(`Daemon will use Node.js at ${bin} (current execPath is Node ${nodeMajor(current)})`);
      return bin;
    }
  }

  // REL-002: refuse to spawn a daemon that is expected to crash. This used to
  // log and fall back to `current` anyway; because the daemon is spawned
  // detached with stdio ignored, that crash was then completely invisible to
  // the operator (compounding REL-001). Throwing here means startDaemon()
  // never spawns the child, and the CLI can report the real cause instead of
  // a false "started in background".
  throw new Error(
    `Could not find Node.js >= ${MIN_NODE_MAJOR} (current execPath is Node ${nodeMajor(current)}). ` +
    `Install Node.js 24+ from https://nodejs.org or set CUTTLEFISH_NODE_PATH.`,
  );
}

/** Where startDaemon() redirects the detached child's stdout/stderr, since
 *  the daemon's own file logger (configureLogger, in server.ts) isn't wired
 *  up until well into startup — anything that goes wrong before that point
 *  (lock acquisition, config load, PTY module load) would otherwise vanish
 *  into the ignored stdio of a detached process. Overwritten (not appended)
 *  on every start so it only ever holds the most recent attempt — see REL-001.
 */
const DAEMON_STARTUP_LOG_FILE = path.join(LOGS_DIR, "daemon-startup.log");

/** Best-effort tail of the last daemon startup attempt's captured output, for
 *  the CLI to show the operator when startDaemon() spawned successfully but
 *  the gateway never came up (see REL-001). Returns null if nothing was
 *  captured. */
export function readDaemonStartupLogTail(maxBytes = 4000): string | null {
  try {
    const buf = fs.readFileSync(DAEMON_STARTUP_LOG_FILE);
    if (buf.length === 0) return null;
    const tail = buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf;
    return tail.toString("utf8").trim() || null;
  } catch {
    return null;
  }
}

/** True while the process that `file` recorded is alive, not merely its PID number. */
function recordedProcessIsAlive(pid: number, file: string): boolean {
  return pidIsAlive(pid) && !pidReusedSince(pid, file);
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * SEC-CFDB-001: CUTTLEFISH_HOME holds the sessions/run-ledger/orchestration/
 * artifact-lineage SQLite DBs, config, and other sensitive runtime state, so
 * it must be owner-only. `mode` on mkdirSync only applies to a directory this
 * call creates; an existing install (pre-dating this hardening) keeps
 * whatever perms it had, so chmod it explicitly too, defensively, on every
 * daemon start.
 */
export function ensureSecureCuttlefishHome(home: string = CUTTLEFISH_HOME): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(home, 0o700);
    } catch {
      // best-effort; e.g. permission denied on a shared/read-only mount
    }
  }
}

function acquireDaemonLock(): () => void {
  ensureSecureCuttlefishHome();
  const writeLock = (pid: number) => {
    const fd = fs.openSync(DAEMON_LOCK_FILE, "wx");
    fs.writeFileSync(fd, `${pid}\n`, "utf8");
    fs.closeSync(fd);
  };

  try {
    writeLock(process.pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const stalePid = parseGatewayPid(fs.readFileSync(DAEMON_LOCK_FILE, "utf8"));
    if (stalePid !== null && recordedProcessIsAlive(stalePid, DAEMON_LOCK_FILE)) {
      throw new Error(`Another cuttlefish daemon is already running (pid ${stalePid}). Stop it before starting a second instance.`);
    }
    fs.rmSync(DAEMON_LOCK_FILE, { force: true });
    writeLock(process.pid);
  }

  const release = () => {
    try {
      const recordedPid = parseGatewayPid(fs.readFileSync(DAEMON_LOCK_FILE, "utf8"));
      if (recordedPid === null || recordedPid === process.pid) {
        fs.rmSync(DAEMON_LOCK_FILE, { force: true });
      }
    } catch {
      fs.rmSync(DAEMON_LOCK_FILE, { force: true });
    }
  };

  process.once("exit", release);
  return release;
}

/** Record the live gateway process so every lifecycle mode is manageable by the CLI. */
export function writeGatewayPid(pid = process.pid): void {
  if (parseGatewayPid(String(pid)) !== pid) throw new RangeError("Gateway PID must be a positive process identity");
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  safeWriteFile(PID_FILE, String(pid), { fsync: false });
}

/** Remove the PID file only when it still belongs to this gateway process. */
export function clearGatewayPid(pid = process.pid): void {
  try {
    const recordedPid = parseGatewayPid(fs.readFileSync(PID_FILE, "utf8"));
    if (recordedPid === pid) fs.unlinkSync(PID_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn(`Failed to clear gateway PID file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function nodeMajor(bin: string): number {
  try {
    const v = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 }).trim();
    const m = v.match(/^v?(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  } catch {
    return 0;
  }
}

function hermitNodeCandidates(home: string): string[] {
  const dir = path.join(home, ".cache", "hermit", "pkg");
  try {
    return fs.readdirSync(dir)
      .filter((n) => n.startsWith(`node-${MIN_NODE_MAJOR}.`))
      .map((n) => path.join(dir, n, "bin", "node"));
  } catch {
    return [];
  }
}

function nvmCandidates(home: string): string[] {
  const base = process.env.NVM_DIR ?? path.join(home, ".nvm", "versions", "node");
  try {
    return fs.readdirSync(base)
      .filter((n) => n.startsWith(`v${MIN_NODE_MAJOR}.`))
      .map((n) => path.join(base, n, "bin", "node"));
  } catch {
    return [];
  }
}

function fnmCandidates(home: string): string[] {
  const base = path.join(home, ".local", "share", "fnm", "node-versions");
  try {
    return fs.readdirSync(base)
      .filter((n) => n.startsWith(`v${MIN_NODE_MAJOR}.`) || n.startsWith(`${MIN_NODE_MAJOR}.`))
      .map((n) => path.join(base, n, "installation", "bin", "node"));
  } catch {
    return [];
  }
}

export async function startForeground(config: CuttlefishConfig): Promise<void> {
  installProcessErrorHandlers();
  const releaseDaemonLock = acquireDaemonLock();
  const cleanup = await startGateway(config);
  // Foreground startup used to omit gateway.pid, so status/stop treated its
  // healthy listener as an unowned process. Both foreground and detached
  // gateways are now represented by the same ownership record.
  writeGatewayPid();
  process.once("exit", () => clearGatewayPid());

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      logger.info("Forced exit");
      process.exit(1);
    }
    shuttingDown = true;
    logger.info("Shutting down gateway...");

    // Force exit if graceful shutdown takes too long
    const forceTimer = setTimeout(() => {
      logger.warn("Graceful shutdown timed out, forcing exit");
      process.exit(1);
    }, 5000);
    forceTimer.unref();

    await cleanup();
    releaseDaemonLock();
    clearGatewayPid();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export function startDaemon(config: CuttlefishConfig): void {
  const __filename = fileURLToPath(import.meta.url);
  const candidateEntryScripts = [
    // When running from a built bundle, __filename is dist/src/gateway/lifecycle.js
    path.resolve(path.dirname(__filename), "daemon-entry.js"),
    // Fallback for unusual layouts
    path.resolve(path.dirname(__filename), "..", "..", "dist", "src", "gateway", "daemon-entry.js"),
  ];
  const entryScript = candidateEntryScripts.find((p) => fs.existsSync(p)) ?? candidateEntryScripts[0];

  const nodeExecutable = resolveNodeExecutable();
  fs.mkdirSync(path.dirname(DAEMON_STARTUP_LOG_FILE), { recursive: true });
  const startupLogFd = fs.openSync(DAEMON_STARTUP_LOG_FILE, "w");
  let child;
  try {
    child = spawn(nodeExecutable, [entryScript], {
      detached: true,
      stdio: ["ignore", startupLogFd, startupLogFd],
      env: buildDaemonEnvironment(config),
    });
  } finally {
    // spawn() dup's the fd for the child; the parent's copy must be closed
    // either way or it leaks for the life of this (possibly long-lived,
    // foreground-invoking) process.
    fs.closeSync(startupLogFd);
  }

  if (child.pid) {
    writeGatewayPid(child.pid);
    logger.info(`Gateway daemon started with PID ${child.pid}`);
  }

  child.unref();
}

export function buildDaemonEnvironment(
  config: CuttlefishConfig,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    CUTTLEFISH_HOME,
    CUTTLEFISH_GATEWAY_PORT: String(config.gateway.port),
  };
}

/**
 * Restart the gateway from a DETACHED, reparented helper process.
 *
 * The whole point: a `cuttlefish stop && cuttlefish start` run from *inside* a gateway
 * session fails because `stop` kills the gateway, whose shutdown kills all PTYs
 * — including the very session running the command — so `start` never executes.
 * This spawns a helper (restart-entry.js) detached + unref'd with no IPC, so it
 * is reparented to launchd/init and SURVIVES the gateway's killAll(). The
 * helper does stop → waitForPortFree → startDaemon out of band. The returning
 * gateway then resumes the interrupted session.
 */
/** Reserve the detached restart handoff so duplicate requests are coalesced. */
export function acquireRestartLock(lockPath = RESTART_LOCK_FILE): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, "wx");
    fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const ownerPid = parseGatewayPid(fs.readFileSync(lockPath, "utf8"));
    if (ownerPid !== null && recordedProcessIsAlive(ownerPid, lockPath)) return false;
    fs.rmSync(lockPath, { force: true });
    return acquireRestartLock(lockPath);
  }
}

export function releaseRestartLock(ownerPid = process.pid, lockPath = RESTART_LOCK_FILE): void {
  try {
    const recordedPid = parseGatewayPid(fs.readFileSync(lockPath, "utf8"));
    if (recordedPid === null || recordedPid === ownerPid) fs.rmSync(lockPath, { force: true });
  } catch {
    // The lock may already have been removed after a failed handoff.
  }
}

export function restartDetached(): boolean {
  if (!acquireRestartLock()) {
    logger.info("Gateway restart already in progress; coalescing duplicate request");
    return false;
  }
  const __filename = fileURLToPath(import.meta.url);
  const candidateEntryScripts = [
    path.resolve(path.dirname(__filename), "restart-entry.js"),
    path.resolve(path.dirname(__filename), "..", "..", "dist", "src", "gateway", "restart-entry.js"),
  ];
  const entryScript = candidateEntryScripts.find((p) => fs.existsSync(p)) ?? candidateEntryScripts[0];

  let child;
  try {
    child = spawn(resolveNodeExecutable(), [entryScript], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CUTTLEFISH_HOME },
    });
  } catch (err) {
    releaseRestartLock();
    throw err;
  }

  if (child.pid) {
    // Replace the caller PID while it is still alive, so a concurrent command
    // recognizes the reparented helper rather than reclaiming its lock.
    fs.writeFileSync(RESTART_LOCK_FILE, `${child.pid}\n`, "utf8");
    logger.info(`Gateway restart helper started with PID ${child.pid}`);
  } else {
    releaseRestartLock();
    throw new Error("Failed to start the gateway restart helper.");
  }

  child.unref();
  return true;
}

/**
 * Send SIGTERM to the running gateway. Returns the PID that was signaled (or
 * was found already gone), or null if nothing was running.
 *
 * Deliberately does NOT delete the PID file after a successful SIGTERM: the
 * gateway keeps shutting down (gracefully, up to ~5s) after the signal, and
 * unlinking early opens a race window where the gateway is still running and
 * holding the port but a concurrent start/status sees "not running". The file
 * self-heals once the process exits: getStatus() and stop() both verify
 * liveness with kill(pid, 0) and treat a dead PID as stale, and startDaemon()
 * overwrites the file. stopAndWait() removes it once the process has exited.
 */
function signalGateway(port?: number): number | null {
  // Try PID file first
  if (fs.existsSync(PID_FILE)) {
    const pid = parseGatewayPid(fs.readFileSync(PID_FILE, "utf-8"));
    if (pid === null) {
      logger.warn(`Invalid gateway PID file ${PID_FILE}; refusing to signal a process. Preserve and inspect its contents before retrying.`);
      return null;
    }

    try {
      if (pidReusedSince(pid, PID_FILE)) {
        throw Object.assign(new Error(`PID ${pid} now belongs to another process`), { code: "ESRCH" });
      }
      process.kill(pid, "SIGTERM");
      logger.info(`Sent SIGTERM to gateway process ${pid}`);
      return pid;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        logger.warn(`Process ${pid} not found. Cleaning up stale PID file.`);
        fs.unlinkSync(PID_FILE);
      } else {
        throw err;
      }
    }
    // PID file existed but was stale; fall through to kill by port.
  }

  // No PID file means we cannot prove ownership. Do not kill an arbitrary
  // process just because it is listening on the configured port.
  const targetPort = port ?? resolvePort();
  const pid = findPidOnPort(targetPort);
  if (pid) {
    logger.warn(`Port ${targetPort} is occupied by PID ${pid}, but no Cuttlefish PID file exists; refusing to kill an unowned process.`);
    return null;
  }

  logger.warn(`No PID file found and nothing listening on port ${targetPort}.`);
  return null;
}

export function stop(port?: number): boolean {
  return signalGateway(port) !== null;
}

/**
 * Stop the gateway and wait until the process has actually exited (bounded by
 * `timeoutMs`), then remove the PID file. This is the race-free variant used
 * by the restart path: the PID file stays on disk for the whole shutdown so a
 * concurrent start/status keeps seeing "running" until the port is truly
 * released. Returns true if something was signaled, false if nothing was
 * running.
 */
export async function stopAndWait(port?: number, timeoutMs = 10_000): Promise<boolean> {
  const pid = signalGateway(port);
  if (pid === null) return false;

  const exited = await waitForPidExit(pid, timeoutMs);
  if (!exited) {
    logger.warn(`Process ${pid} still alive after ${timeoutMs}ms — leaving PID file in place`);
    return true;
  }

  // Only remove the PID file if it still refers to the process we stopped —
  // a fresh daemon may have overwritten it already.
  try {
    if (
      fs.existsSync(PID_FILE) &&
      parseGatewayPid(fs.readFileSync(PID_FILE, "utf-8")) === pid
    ) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {
    // best-effort cleanup; a leftover stale file self-heals (see signalGateway)
  }
  return true;
}

/** Poll kill(pid, 0) until the process is gone, or `timeoutMs` elapses. */
async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true; // ESRCH (or EPERM on a recycled PID) — treat as exited
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function resolvePort(portOverride?: number): number {
  if (typeof portOverride === "number" && Number.isFinite(portOverride) && portOverride > 0) {
    return portOverride;
  }
  const config = loadConfig();
  return config.gateway?.port || 8888;
}

function findPidOnPort(port: number): number | null {
  try {
    if (process.platform === "win32") {
      const output = execSync(`netstat -ano | findstr :${port} | findstr LISTENING`, { encoding: "utf-8" }).trim();
      if (!output) return null;
      // netstat output: proto  local_addr  foreign_addr  state  PID
      const parts = output.split("\n")[0].trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1], 10);
      return isNaN(pid) ? null : pid;
    } else {
      const output = execSync(
        process.platform === "darwin"
          ? `/usr/sbin/lsof -nP -tiTCP:${port} -sTCP:LISTEN`
          : `lsof -nP -tiTCP:${port} -sTCP:LISTEN`,
        { encoding: "utf-8" },
      ).trim();
      if (!output) return null;
      const pid = parseInt(output.split("\n")[0], 10);
      return isNaN(pid) ? null : pid;
    }
  } catch {
    return null;
  }
}

/**
 * Poll until nothing is listening on `port`, or `timeoutMs` elapses.
 * Returns true if the port became free, false on timeout (caller should start
 * anyway — startGateway will surface EADDRINUSE if it's still bound). This is
 * the race-killer: it prevents a fresh daemon from racing the old one's
 * graceful shutdown (up to 5s) into an EADDRINUSE crash.
 */
export async function waitForPortFree(port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (findPidOnPort(port) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

export async function waitForPortListening(port: number, host = "127.0.0.1", timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ port, host });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
      socket.setTimeout(500, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

export interface GatewayStatus {
  running: boolean;
  pid: number | null;
  error?: string;
}

export function getStatus(portOverride?: number): GatewayStatus {
  let targetPort: number;
  try {
    targetPort = resolvePort(portOverride);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { running: false, pid: null, error: message };
  }

  if (fs.existsSync(PID_FILE)) {
    const pid = parseGatewayPid(fs.readFileSync(PID_FILE, "utf-8"));
    if (pid === null) {
      return { running: false, pid: null, error: `Invalid gateway PID file ${PID_FILE}; preserve and inspect its contents before retrying.` };
    }
    try {
      process.kill(pid, 0);
      if (pidReusedSince(pid, PID_FILE)) throw new Error("PID file is stale");
      return { running: true, pid };
    } catch {
      // Process not alive, stale PID file — fall back to port check.
      const portPid = findPidOnPort(targetPort);
      if (portPid) {
        return {
          running: false,
          pid: null,
          error: `Port ${targetPort} is occupied by PID ${portPid}, but the Cuttlefish PID file is stale. Refusing to treat an unowned process as Cuttlefish.`,
        };
      }
      return { running: false, pid };
    }
  }

  const portPid = findPidOnPort(targetPort);
  if (portPid) {
    return {
      running: false,
      pid: null,
      error: `Port ${targetPort} is occupied by PID ${portPid}, but no Cuttlefish PID file exists.`,
    };
  }
  return { running: false, pid: null };
}
