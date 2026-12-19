import { isGatewayShuttingDown } from "../gateway/shutdown-state.js";

/** Recheck at spawn, after any async preparation such as PTY proxy setup. */
export function assertEngineLaunchAllowed(): void {
  if (isGatewayShuttingDown()) throw new Error("Cannot start engine while the gateway is shutting down");
}

/** Linux commonly limits each exec argument, including its NUL, to 32 4-KiB pages. */
export function checkArgumentSize(args: readonly string[]): void {
  if (process.platform === "linux" && args.some(arg => Buffer.byteLength(arg) >= 128 * 1024)) {
    throw new Error("Engine argument exceeds the Linux 128 KiB limit. Shorten the prompt or reduce the supplied context.");
  }
}

type SpawnObserver = (pid: number, terminal: boolean, onExit: (remove: () => void) => void) => void;

// The gateway installs this observer for the lifetime of its process registry.
// CLI probes outside the daemon don't own or write a gateway info file.
let observer: SpawnObserver | undefined;

export function observeEngineLaunches(next: SpawnObserver): () => void {
  observer = next;
  return () => { if (observer === next) observer = undefined; };
}

export function noteEngineLaunch(...args: Parameters<SpawnObserver>): void {
  observer?.(...args);
}
