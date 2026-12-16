/**
 * Process-wide "the gateway is stopping" flag.
 *
 * Shutdown marks running sessions `interrupted` and then kills their engines.
 * Each killed turn still settles while the remaining cleanup steps await, so
 * turn completion and queue draining consult this flag: a settling turn must not
 * overwrite the resume marker, and no queued turn may start a new engine process
 * that nothing is left to stop.
 */
let shuttingDown = false;

export function beginGatewayShutdown(): void {
  shuttingDown = true;
}

/** Called at startup. One process can host several gateways in turn, as tests do. */
export function resetGatewayShutdown(): void {
  shuttingDown = false;
}

export function isGatewayShuttingDown(): boolean {
  return shuttingDown;
}
