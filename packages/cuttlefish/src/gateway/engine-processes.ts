import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { observeEngineLaunches } from "../shared/engine-launch.js";
import { logger } from "../shared/logger.js";
import { probeProcess } from "../shared/pid.js";
import { killProcessTree } from "../shared/windows-exec.js";
import { type EngineProcessRecord, updateGatewayEngineProcesses } from "./gateway-info.js";

/** Do not persist command lines. They may contain prompts or credentials. */
function processIdentity(pid: number): string | null {
  try {
    const options = { timeout: 1000, encoding: "utf8", stdio: "pipe" } as const;
    const identity = process.platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`], options)
      : execFileSync("/bin/ps", ["-p", String(pid), "-o", "uid=,pgid=,lstart="], { ...options, env: { LC_ALL: "C" } });
    return identity.trim() || null;
  } catch {
    return null;
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    killProcessTree(pid, sig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") logger.warn(`Engine ${pid} ${sig} failed: ${String(err)}`);
  }
}

async function waitUntilGone(live: () => number[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (live().length && Date.now() < deadline) await delay(25);
}

/** A persisted PID alone cannot authorize escalation after a crash. */
export async function reapEngineProcesses(records: EngineProcessRecord[], graceMs = 2000): Promise<void> {
  const owned = records.filter(record => record && Number.isSafeInteger(record.pid) && record.pid > 1
    && record.pid !== process.pid && !!record.identity && processIdentity(record.pid) === record.identity);
  const live = () => owned.map(record => record.pid).filter(pid => probeProcess(pid) === "running");
  for (const record of owned) signal(record.pid, "SIGTERM");
  await waitUntilGone(live, graceMs);
  for (const record of owned) {
    if (processIdentity(record.pid) === record.identity) signal(record.pid, "SIGKILL");
  }
  await waitUntilGone(live, 500);
}

/** Keep ownership until actual exit, even after an engine drops its session handle. */
export function monitorEngineProcesses(file: string) {
  const children = new Map<number, EngineProcessRecord>();
  const persist = () => {
    try {
      updateGatewayEngineProcesses(file, [...children.values()]);
    } catch (err) {
      logger.warn(`Could not persist engine ownership: ${String(err)}`);
    }
  };
  const dispose = observeEngineLaunches((pid, terminal, onExit) => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
    const record = { pid, terminal, identity: processIdentity(pid) };
    children.set(pid, record);
    onExit(() => {
      if (children.get(pid) !== record) return;
      children.delete(pid);
      persist();
    });
    persist();
  });
  return {
    dispose,
    async drain(graceMs = 2000) {
      const live = () => [...children.keys()];
      await waitUntilGone(live, graceMs);
      for (const pid of live()) signal(pid, "SIGKILL");
      await waitUntilGone(live, 500);
      if (children.size) logger.warn(`Engine exits still pending: ${live().join(", ")}`);
      dispose();
    },
  };
}
