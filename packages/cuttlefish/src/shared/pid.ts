import { execFileSync } from "node:child_process";
import fs from "node:fs";

/**
 * Process-liveness probing for destructive CLI operations.
 *
 * `process.kill(pid, 0)` does not send a signal; it only checks whether the
 * caller could signal the process. The error it throws is meaningful and must
 * not be swallowed indiscriminately:
 *
 *   - ESRCH  no such process — definitively gone.
 *   - EPERM  the process exists but we are not permitted to signal it (e.g. a
 *            recycled PID now owned by another user). It is NOT dead.
 *
 * Treating EPERM (or a non-numeric PID) as "not running" is dangerous for
 * destructive paths: it lets `remove`/`nuke` delete an instance home out from
 * under a live gateway. Only `ESRCH` proves the process is gone.
 */
export type Liveness = "running" | "not-running" | "indeterminate";

/**
 * Probe whether `pid` refers to a live process.
 *   - "running"        the process exists (signalable, or EPERM = exists but unowned)
 *   - "not-running"    ESRCH — no such process
 *   - "indeterminate"  invalid PID or an unexpected error — we cannot prove it is dead
 *
 * Callers in destructive paths must treat anything other than "not-running" as
 * "do not delete".
 */
export function probeProcess(pid: number): Liveness {
  if (!Number.isInteger(pid) || pid <= 0) return "indeterminate";
  try {
    process.kill(pid, 0);
    return "running";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "not-running";
    if (code === "EPERM") return "running";
    return "indeterminate";
  }
}

/** Parse the POSIX `ps -o etime=` format, `[[dd-]hh:]mm:ss`, into seconds. */
export function parseElapsedSeconds(raw: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return ((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!;
}

/** `ps` reports whole seconds, and a PID is recorded just after its process starts. */
const PID_RECORD_TOLERANCE_MS = 10_000;

/**
 * True when `pid` belongs to a different process than the one `file` recorded:
 * the process now holding it started after the file was last written, and its
 * command line has nothing to do with Cuttlefish.
 *
 * PID and lock files survive a crash or reboot, and the operating system then
 * gives the same number to an unrelated program. Check this before signalling a
 * recorded PID or treating it as a live owner.
 *
 * The command check matters on Linux, where `ps` derives start times from uptime:
 * a clock corrected after boot would otherwise make a live gateway look newer
 * than its own PID file. Returns false whenever the answer is uncertain (no such
 * process, no `ps`, Windows), which keeps liveness-only behaviour there.
 */
export function pidReusedSince(pid: number, file: string): boolean {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const recordedAt = fs.statSync(file).mtimeMs;
    const row = execFileSync("ps", ["-o", "etime=", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const [elapsedText = "", ...command] = row.split(/\s+/);
    const elapsed = parseElapsedSeconds(elapsedText);
    if (elapsed === null || command.length === 0 || /cuttlefish/i.test(command.join(" "))) return false;
    return Date.now() - elapsed * 1000 > recordedAt + PID_RECORD_TOLERANCE_MS;
  } catch {
    return false;
  }
}
