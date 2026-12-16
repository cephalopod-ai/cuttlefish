import { beforeEach, describe, expect, it, vi } from "vitest";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import type { CuttlefishConfig, Engine, EngineResult } from "../../shared/types.js";

vi.mock("../../shared/resolve-bin.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/resolve-bin.js")>(),
  isInstalled: () => true,
}));

withStaticTempCuttlefishHome("cuttlefish-graceful-shutdown-");

const SHUTDOWN = "Interrupted: gateway shutting down";

async function setup() {
  const reg = await import("../../sessions/registry.js");
  const { SessionQueue } = await import("../../sessions/queue.js");
  const dispatch = await import("../api/session-dispatch.js");
  const shutdown = await import("../shutdown-state.js");
  reg.initDb();
  const started: string[] = [];
  let settle: ((result: EngineResult) => void) | undefined;
  const engine = {
    name: "claude",
    run: (opts: { prompt: string }) => {
      started.push(opts.prompt);
      return new Promise<EngineResult>((resolve) => { settle = resolve; });
    },
    kill: (_id: string, reason: string) => settle?.({ sessionId: "engine-1", result: "", error: reason }),
    isAlive: () => true, killAll: () => {}, killIdle: () => {},
  } as unknown as Engine & { kill(id: string, reason: string): void };
  const queue = new SessionQueue();
  const config = { gateway: {}, engines: { default: "claude", claude: { model: "opus" } } } as unknown as CuttlefishConfig;
  const context = {
    getConfig: () => config, connectors: new Map(), emit: vi.fn(),
    sessionManager: { getEngine: () => engine, getEngines: () => new Map([["claude", engine]]), getQueue: () => queue },
  } as never;
  const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:s", sessionKey: "web:s", prompt: "one" });
  reg.updateSession(session.id, { engineSessionId: "engine-1", status: "running" });
  const enqueue = (prompt: string) => reg.enqueueQueueItem(session.id, "web:s", prompt);
  const run = (prompt: string, queueItemId: string) =>
    dispatch.dispatchWebSessionRun(reg.getSession(session.id)!, prompt, engine, config, context, { queueItemId });
  return { reg, shutdown, engine, session, started, enqueue, run };
}

describe("a turn interrupted by graceful shutdown", () => {
  beforeEach(() => { vi.resetModules(); });

  it("stays offered for resume instead of being settled as idle", async () => {
    const { reg, shutdown, engine, session, started, enqueue, run } = await setup();
    const turn = run("one", enqueue("one"));
    await vi.waitFor(() => expect(started).toHaveLength(1));

    shutdown.beginGatewayShutdown();
    reg.updateSession(session.id, { status: "interrupted", lastError: "Interrupted: gateway shutting down gracefully" });
    engine.kill(session.id, SHUTDOWN);
    await turn;

    expect(reg.getSession(session.id)).toMatchObject({ status: "interrupted", engineSessionId: "engine-1" });
    expect(reg.getInterruptedSessions().map((row) => row.id)).toEqual([session.id]);
  });

  it("leaves the next queued message pending instead of starting a new engine", async () => {
    const { reg, shutdown, engine, session, started, enqueue, run } = await setup();
    const first = enqueue("one");
    const second = enqueue("two");
    const turn = run("one", first);
    await vi.waitFor(() => expect(started).toHaveLength(1));

    shutdown.beginGatewayShutdown();
    engine.kill(session.id, SHUTDOWN);
    await turn;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(started).toHaveLength(1);
    expect(reg.getQueueItem(second)?.status).toBe("pending");
  });

  it("drains the queue normally when the gateway is not shutting down", async () => {
    const { engine, session, started, enqueue, run } = await setup();
    const first = enqueue("one");
    enqueue("two");
    void run("one", first);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    engine.kill(session.id, "Interrupted by user");
    await vi.waitFor(() => expect(started).toHaveLength(2));
    engine.kill(session.id, "Interrupted by user");
  });

  it("declines a queued connector message instead of starting an engine", async () => {
    const reg = await import("../../sessions/registry.js");
    const { SessionManager } = await import("../../sessions/manager.js");
    const shutdown = await import("../shutdown-state.js");
    reg.initDb();
    const run = vi.fn();
    const config = { gateway: {}, engines: { default: "claude", claude: { model: "opus" } } } as unknown as CuttlefishConfig;
    const manager = new SessionManager(config, new Map([["claude", { name: "claude", run } as unknown as Engine]]));
    const replyMessage = vi.fn().mockResolvedValue("1");
    const connector = {
      name: "slack", replyMessage, getCapabilities: () => ({ reactions: false }),
      reconstructTarget: () => ({ channel: "C1" }),
    } as never;

    shutdown.beginGatewayShutdown();
    await manager.route({
      connector: "slack", source: "slack", sessionKey: "slack:late", replyContext: { channel: "C1" }, channel: "C1",
      user: "U1", userId: "U1", text: "hello", attachments: [], raw: {}, transportMeta: {},
    } as never, connector);

    expect(run).not.toHaveBeenCalled();
    expect(replyMessage).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("not accepted"));
  });

  it("records a scheduled run that could not start as an error, not a success", async () => {
    const reg = await import("../../sessions/registry.js");
    const { SessionManager } = await import("../../sessions/manager.js");
    const { runCronJob } = await import("../../cron/runner.js");
    const shutdown = await import("../shutdown-state.js");
    reg.initDb();
    const run = vi.fn();
    const config = { gateway: {}, engines: { default: "claude", claude: { model: "opus" } } } as unknown as CuttlefishConfig;
    const manager = new SessionManager(config, new Map([["claude", { name: "claude", run } as unknown as Engine]]));

    shutdown.beginGatewayShutdown();
    const entry = await runCronJob(
      { id: "nightly", name: "Nightly", enabled: true, schedule: "0 * * * *", prompt: "go" }, manager, config, new Map());

    expect(run).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ status: "error", error: expect.stringContaining("shutting down") });
  });
});
