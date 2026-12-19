import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

let releaseGate: (() => void) | undefined;
let gate: Promise<void>;

vi.mock("../run-web-session.js", () => ({
  runWebSession: vi.fn(async () => {
    await gate;
  }),
}));

let tmpHome: string;
const testHome = withTempCuttlefishHome("cuttlefish-session-dispatch-concurrency-");

beforeEach(() => {
  tmpHome = testHome.home();
  vi.resetModules();
  gate = new Promise((resolve) => { releaseGate = resolve; });
});

afterEach(() => {
  vi.clearAllMocks();
});

async function setup() {
  const dispatch = await import("../api/session-dispatch.js");
  const reg = await import("../../sessions/registry.js");
  const { SessionQueue } = await import("../../sessions/queue.js");
  const { Semaphore } = await import("../../shared/async-lock.js");
  reg.initDb();
  return { dispatch, reg, SessionQueue, Semaphore };
}

function makeSession(reg: Awaited<ReturnType<typeof setup>>["reg"], ref: string) {
  return reg.createSession({
    engine: "claude",
    source: "web",
    sourceRef: ref,
    sessionKey: ref,
    prompt: "do work",
  });
}

describe("dispatchWebSessionRun concurrency cap (Ledger-0007 Finding 2)", () => {
  it("never lets more than the configured limit run at once", async () => {
    const { dispatch, reg, SessionQueue, Semaphore } = await setup();
    const runSemaphore = new Semaphore(2);
    const queue = new SessionQueue();
    const ctx = {
      getConfig: () => ({ gateway: {}, engines: { default: "claude" }, sessions: { maxConcurrentRuns: 2 } }),
      connectors: new Map(),
      startTime: Date.now(),
      emit: vi.fn(),
      sessionManager: { getEngine: () => ({} as any), getQueue: () => queue },
      runSemaphore,
    } as any;

    const sessions = [1, 2, 3, 4].map((n) => makeSession(reg, `web:conc-${n}`));
    const runs = sessions.map((s) => dispatch.dispatchWebSessionRun(s, "go", {} as any, ctx.getConfig(), ctx));

    // Give every dispatch a chance to reach (and block on) the mocked runWebSession.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runSemaphore.inFlightCount).toBe(2);

    const queued = sessions[3];
    reg.updateSession(queued.id, { status: "running" });
    const { sweepOnce, sessionHasLiveTurn } = await import("../status-reconciler.js");
    const deps = { engines: new Map(), now: () => Date.now() + 90_000, emit: ctx.emit, pendingStuck: new Set<string>() };
    sweepOnce(deps);
    sweepOnce(deps);
    expect(reg.getSession(queued.id)?.status).toBe("running");
    expect(sessionHasLiveTurn(queued, deps.engines)).toBe(true);
    releaseGate!();
    await Promise.all(runs);
    expect(sessionHasLiveTurn(queued, deps.engines)).toBe(false);
    expect(runSemaphore.inFlightCount).toBe(0);
  });

  it("does not let same-session followers starve an unrelated session", async () => {
    const { dispatch, reg, SessionQueue, Semaphore } = await setup();
    const runModule = await import("../run-web-session.js");
    const started: string[] = [];
    vi.mocked(runModule.runWebSession).mockImplementation(async (current) => {
      started.push(current.id);
      if (current.sessionKey === "web:hot") await gate;
    });
    const runSemaphore = new Semaphore(2);
    const queue = new SessionQueue();
    const ctx = {
      getConfig: () => ({ gateway: {}, engines: { default: "claude" }, sessions: { maxConcurrentRuns: 2 } }),
      connectors: new Map(),
      startTime: Date.now(),
      emit: vi.fn(),
      sessionManager: { getEngine: () => ({} as any), getQueue: () => queue },
      runSemaphore,
    } as any;

    const hotFirst = makeSession(reg, "web:hot");
    const hotFollower = makeSession(reg, "web:hot");
    const unrelated = makeSession(reg, "web:other");
    const runs = [
      dispatch.dispatchWebSessionRun(hotFirst, "first", {} as any, ctx.getConfig(), ctx),
      dispatch.dispatchWebSessionRun(hotFollower, "second", {} as any, ctx.getConfig(), ctx),
      dispatch.dispatchWebSessionRun(unrelated, "other", {} as any, ctx.getConfig(), ctx),
    ];

    await vi.waitFor(() => expect(started).toContain(unrelated.id));
    expect(started).toContain(hotFirst.id);
    expect(started).not.toContain(hotFollower.id);
    releaseGate!();
    await Promise.all(runs);
    expect(runSemaphore.inFlightCount).toBe(0);
  });

  it("is a no-op (unbounded) when no runSemaphore is configured on the context", async () => {
    const { dispatch, reg, SessionQueue } = await setup();
    const queue = new SessionQueue();
    const ctx = {
      getConfig: () => ({ gateway: {}, engines: { default: "claude" }, sessions: {} }),
      connectors: new Map(),
      startTime: Date.now(),
      emit: vi.fn(),
      sessionManager: { getEngine: () => ({} as any), getQueue: () => queue },
    } as any;

    const session = makeSession(reg, "web:no-semaphore");
    releaseGate!();
    await expect(dispatch.dispatchWebSessionRun(session, "go", {} as any, ctx.getConfig(), ctx)).resolves.toBeUndefined();
  });
});

it("holds the parent queue but gives a child the only global permit and isolates provisional delivery", async () => {
  const { dispatch, reg, SessionQueue, Semaphore } = await setup();
  const { runWebSession } = await import("../run-web-session.js");
  const seen: string[] = [];
  vi.mocked(runWebSession).mockImplementation(async (session, prompt, _engine, _config, ctx) => {
    seen.push(prompt);
    reg.updateSession(session.id, { status: "idle" });
    ctx.emit("session:completed", { sessionId: session.id, result: prompt });
  });
  const queue = new SessionQueue();
  const engine = {} as any;
  const ctx = {
    getConfig: () => ({ sessions: { maxConcurrentRuns: 1 } }), emit: vi.fn(), runSemaphore: new Semaphore(1),
    sessionManager: { getEngine: () => engine, getQueue: () => queue },
  } as any;
  const parent = makeSession(reg, "web:parent");
  const child = makeSession(reg, "web:child");
  const hidden = vi.fn();
  await dispatch.dispatchWebSessionRun(parent, "implementation", engine, ctx.getConfig(), ctx, {
    turnContext: { ...ctx, emit: hidden },
    afterTurn: async () => {
      reg.enqueueQueueItem(parent.id, parent.sessionKey, "follower");
      await dispatch.dispatchWebSessionRun(child, "review", engine, ctx.getConfig(), ctx);
    },
  });
  await vi.waitFor(() => expect(seen).toEqual(["implementation", "review", "follower"]));
  expect(hidden).toHaveBeenCalledTimes(1);
  expect(ctx.emit).toHaveBeenCalledWith("session:completed", expect.objectContaining({ result: "follower" }));
});
