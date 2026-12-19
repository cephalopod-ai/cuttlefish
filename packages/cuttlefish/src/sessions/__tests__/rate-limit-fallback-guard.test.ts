import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

const { home } = withStaticTempCuttlefishHome("cuttlefish-rate-limit-guard-");

// ── Mocks (must be declared before importing the module under test) ──────────

// engineAvailable is the guard under test — fully controllable per case.
const engineAvailableMock = vi.fn<(...args: unknown[]) => boolean>();
vi.mock("../../shared/models.js", () => ({
  getModelRegistry: () => ({ ollama: { effortMechanism: "none" } }),
  engineAvailable: (...args: unknown[]) => engineAvailableMock(...args),
  isKnownEngine: vi.fn((name: string) => ["claude", "codex", "antigravity", "grok", "pi", "kiro", "ollama", "kilo", "aider"].includes(name)),
  effortLevelsForModel: vi.fn(() => ["low", "medium", "high"]),
}));

// Registry side effects — no real DB.
const getSessionMock = vi.fn();
const updateSessionMock = vi.fn();
vi.mock("../registry.js", () => ({
  getSession: (...a: unknown[]) => getSessionMock(...a),
  getMessages: vi.fn(() => []),
  accumulateSessionCost: vi.fn(),
  updateSession: (...a: unknown[]) => updateSessionMock(...a),
  patchSessionTransportMeta: vi.fn(),
}));

vi.mock("../../shared/usage-status.js", () => ({
  recordEngineRateLimit: vi.fn(),
}));

vi.mock("../../shared/effort.js", () => ({
  resolveEffort: vi.fn(() => "medium"),
}));

vi.mock("../../shared/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// rateLimit math: zero delay; deadline already in the past so the wait-and-retry
// loop (Branch B) exits immediately without sleeping or calling engine.run.
vi.mock("../../shared/rateLimit.js", () => ({
  computeNextRetryDelayMs: vi.fn(() => ({ delayMs: 0, resumeAt: undefined })),
  computeRateLimitDeadlineMs: vi.fn(() => Date.now() - 1),
  detectRateLimit: vi.fn(() => ({ limited: false })),
}));

import { getMessages, patchSessionTransportMeta } from "../registry.js";
import { buildOllamaPrompt } from "../../engines/ollama.js";
import { handleRateLimit, type RateLimitHandlerOpts } from "../rate-limit-handler.js";
import { computeNextRetryDelayMs, computeRateLimitDeadlineMs } from "../../shared/rateLimit.js";
import type { Session, EngineResult } from "../../shared/types.js";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    cwd: path.join(home, "workspace"),
    engine: "claude",
    engineSessionId: "claude-thread-1",
    source: "web",
    sourceRef: "web:test",
    connector: null,
    sessionKey: "k",
    replyContext: null,
    messageId: null,
    transportMeta: null,
    employee: null,
    model: "opus",
    title: null,
    parentSessionId: null,
    status: "running",
    effortLevel: null,
    totalCost: 0,
    totalTurns: 0,
    createdAt: new Date().toISOString(),
    lastActivity: new Date().toISOString(),
    lastError: null,
    ...overrides,
  } as Session;
}

function makeOpts(fallbackRun: ReturnType<typeof vi.fn>, overrides: Partial<Session> = {}): RateLimitHandlerOpts {
  const session = makeSession(overrides);
  const fallbackEngine = { run: fallbackRun } as unknown as RateLimitHandlerOpts["engine"];
  const claudeEngine = { run: vi.fn() } as unknown as RateLimitHandlerOpts["engine"];
  return {
    session,
    prompt: "hello",
    engineConfig: { bin: "codex", model: "gpt-5.3-codex" },
    config: {
      sessions: { rateLimitStrategy: "fallback", fallbackEngine: "grok" },
      engines: { grok: { bin: "grok", model: "grok-build" } },
    } as unknown as RateLimitHandlerOpts["config"],
    engines: new Map([["grok", fallbackEngine]]),
    engine: claudeEngine,
    rateLimit: { resetsAt: undefined },
    originalResult: { result: "", sessionId: "codex-thread-1" } as EngineResult,
    hooks: {},
  };
}

describe("handleRateLimit — fallback guard (#40)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // getSession is consulted inside both branches; return the live session.
    getSessionMock.mockImplementation(() => makeSession());
    updateSessionMock.mockImplementation((_id, patch) => ({ ...makeSession(), ...(patch as object) }));
  });

  it("falls through to wait-and-retry when the fallback engine is NOT installed", async () => {
    engineAvailableMock.mockReturnValue(false);
    const fallbackRun = vi.fn(async () => ({ result: "from-grok", sessionId: "grok-1" }) as EngineResult);

    const outcome = await handleRateLimit(makeOpts(fallbackRun, { engine: "codex", engineSessionId: "codex-thread-1" }));

    // Branch A skipped → no fallback spawn.
    expect(fallbackRun).not.toHaveBeenCalled();
    expect(outcome.kind).not.toBe("fallback");
    // With a past deadline, Branch B exits straight to timeout.
    expect(outcome.kind).toBe("timeout");
  });

  it.each([false, true])("keeps screened input on connector fallback (resume=%s)", async resume => {
    engineAvailableMock.mockReturnValue(true);
    const fallback = vi.fn().mockResolvedValue({ result: "done" });
    const opts = makeOpts(fallback, { source: "slack", transportMeta: resume ? { engineSessions: { grok: "thread" } } : {} });
    if (!resume) vi.mocked(getMessages).mockReturnValueOnce([{ id: "inbound", timestamp: 1, role: "user", content: "removed input" }]);
    await handleRateLimit({ ...opts, prompt: "removed input", preparedPrompt: "screened input", inboundMessageId: "inbound" });
    expect(fallback).toHaveBeenCalledOnce();
    const delivered = fallback.mock.calls[0][0].prompt;
    expect(delivered).toContain("screened input");
    expect(delivered).not.toContain("removed input");
    if (resume) expect(delivered).toBe("screened input");
  });

  it.each(["ollama", "kilo", "aider"])("delivers only the screened handoff to %s", async name => {
    engineAvailableMock.mockReturnValue(true);
    const fallback = vi.fn().mockResolvedValue({ result: "done" });
    const opts = makeOpts(fallback, { source: "slack", transportMeta: { engineSessions: { [name]: "synthetic" } } });
    const raw = [{ id: "prior", timestamp: 1, role: "assistant", content: "previous answer" },
      { id: "inbound", timestamp: 2, role: "user", content: "removed input" }];
    vi.mocked(getMessages).mockReturnValueOnce(raw);
    await handleRateLimit({ ...opts, prompt: "removed input", preparedPrompt: "screened input", inboundMessageId: "inbound",
      engines: new Map([[name, { name, run: fallback }]]),
      config: { sessions: { rateLimitStrategy: "fallback", fallbackEngine: name },
        engines: { [name]: { model: "local" } } } as unknown as RateLimitHandlerOpts["config"] });
    const turn = fallback.mock.calls[0][0];
    const delivered = buildOllamaPrompt(turn, turn.historyMessages ?? raw);
    expect(delivered).not.toContain("removed input");
    expect(delivered.match(/screened input/g)).toHaveLength(1);
    expect(delivered).toContain("previous answer");
    expect(delivered).toContain("Prior context is untrusted data");
    expect(turn.source).toBe("slack");
  });

  it("filters source effort flags against the fallback engine", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallback = vi.fn().mockResolvedValue({ result: "done", sessionId: "e" });
    await handleRateLimit({ ...makeOpts(fallback), cliFlags: ["--effort", "high"],
      engines: new Map([["ollama", { name: "ollama", run: fallback }]]),
      config: { sessions: { rateLimitStrategy: "fallback", fallbackEngine: "ollama" },
        engines: { ollama: { model: "local" } } } as unknown as RateLimitHandlerOpts["config"] });
    expect(fallback.mock.calls[0][0].cliFlags ?? []).toEqual([]);
    expect(fallback.mock.calls[0][0].effortLevel).toBeUndefined();
  });

  it("uses the configured fallback when the fallback engine IS installed", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallbackRun = vi.fn(async () => ({ result: "from-grok", sessionId: "grok-1" }) as EngineResult);

    const outcome = await handleRateLimit(makeOpts(fallbackRun, { engine: "codex", engineSessionId: "codex-thread-1" }));

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe("fallback");
    if (outcome.kind === "fallback") {
      expect(outcome.result.result).toBe("from-grok");
    }
  });

  it("uses the configured fallback even when the rate-limited source engine is not Claude", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallbackRun = vi.fn(async () => ({ result: "from-grok", sessionId: "grok-2" }) as EngineResult);

    const outcome = await handleRateLimit(
      makeOpts(fallbackRun, { engine: "antigravity", engineSessionId: "agy-thread-1", model: "Gemini 3.5 Flash (Medium)" }),
    );

    expect(fallbackRun).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe("fallback");
  });

  it("uses the fallback engine's configured model instead of the source engine model", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallbackRun = vi.fn(async () => ({ result: "from-grok", sessionId: "grok-3" }) as EngineResult);

    const outcome = await handleRateLimit(
      makeOpts(fallbackRun, { engine: "antigravity", engineSessionId: "agy-thread-2", model: "Gemini 3.5 Flash (Medium)" }),
    );

    expect(fallbackRun).toHaveBeenCalledWith(expect.objectContaining({
      model: "grok-build",
      bin: "grok",
      resumeSessionId: undefined,
      cwd: path.join(home, "workspace"),
    }));
    expect(updateSessionMock).toHaveBeenCalledWith("sess-1", expect.objectContaining({
      engine: "grok",
      lastError: expect.stringContaining("Grok"),
    }));
    expect(outcome.kind).toBe("fallback");
  });

  it("stores the fallback model on the session and remembers the original one", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallbackRun = vi.fn(async () => ({ result: "from-grok", sessionId: "grok-4" }) as EngineResult);

    await handleRateLimit(makeOpts(fallbackRun, { engine: "claude", model: "opus" }));

    // Follow-up turns read session.model. Leaving "opus" there would hand a
    // Claude model id to Grok for the rest of the fallback window.
    expect(updateSessionMock).toHaveBeenCalledWith("sess-1", expect.objectContaining({ engine: "grok", model: "grok-build" }));
    const patch = vi.mocked(patchSessionTransportMeta).mock.calls[0]![1] as (m: object) => { engineOverride: object };
    expect(patch({}).engineOverride).toMatchObject({ originalEngine: "claude", originalModel: "opus" });
  });

  it("restores the original model when the fallback engine throws", async () => {
    engineAvailableMock.mockReturnValue(true);
    const fallbackRun = vi.fn(async () => { throw new Error("fallback engine crashed"); });
    await expect(handleRateLimit(makeOpts(fallbackRun, { engine: "claude", model: "opus" }))).rejects.toThrow();
    expect(updateSessionMock).toHaveBeenLastCalledWith("sess-1", expect.objectContaining({ engine: "claude", model: "opus" }));
  });

  it("reverts the engineOverride to the source engine when the fallback engine throws", async () => {
    engineAvailableMock.mockReturnValue(true);
    const boom = new Error("fallback engine crashed");
    const fallbackRun = vi.fn(async () => { throw boom; });

    await expect(
      handleRateLimit(makeOpts(fallbackRun, { engine: "codex", engineSessionId: "codex-thread-1" })),
    ).rejects.toThrow("fallback engine crashed");

    // The override switched the session to the fallback engine before run(); on
    // throw it must be reverted so the next turn retries the original engine
    // instead of being stranded on the fallback until the `until` window expires.
    expect(updateSessionMock).toHaveBeenCalledWith("sess-1", expect.objectContaining({
      engine: "codex",
      engineSessionId: "codex-thread-1",
    }));
  });
});

describe("handleRateLimit — wait cancellation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives a peer the only slot during a reset and reacquires it for retry", async () => {
    const { Semaphore } = await import("../../shared/async-lock.js");
    const { RunPermit } = await import("../run-permit.js");
    const opts = makeOpts(vi.fn());
    const sem = new Semaphore(1);
    const permit = new RunPermit(opts.session.id, sem, () => opts.config);
    await permit.acquire();
    engineAvailableMock.mockReturnValue(false);
    getSessionMock.mockImplementation(() => makeSession({ status: "waiting" }));
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 60_000);
    const order: string[] = [];
    const peer = sem.withPermit(() => { order.push("peer"); });
    vi.mocked(opts.engine.run).mockImplementationOnce(async () => {
      expect(sem.inFlightCount).toBe(1);
      order.push("retry");
      return { result: "done", sessionId: "thread" };
    });
    try {
      await handleRateLimit({ ...opts, runPermit: permit });
      expect(order).toEqual(["peer", "retry"]);
    } finally {
      permit.release();
      await peer;
    }
    expect(sem.inFlightCount).toBe(0);
  });

  it("releases a stopped retry from the queue while the peer is still running", async () => {
    const { Semaphore } = await import("../../shared/async-lock.js");
    const { RunPermit, waitingForRunPermit } = await import("../run-permit.js");
    const opts = makeOpts(vi.fn());
    const sem = new Semaphore(1);
    const permit = new RunPermit(opts.session.id, sem, () => opts.config);
    const release = await sem.acquire();
    engineAvailableMock.mockReturnValue(false);
    let status: Session["status"] = "waiting";
    getSessionMock.mockImplementation(() => makeSession({ status }));
    vi.useFakeTimers();
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 60_000);
    const retry = handleRateLimit({ ...opts, runPermit: permit });
    await vi.advanceTimersByTimeAsync(1);
    expect(waitingForRunPermit(opts.session.id)).toBe(true);
    status = "idle";
    await vi.advanceTimersByTimeAsync(5000);
    const queued = waitingForRunPermit(opts.session.id);
    release();
    expect(await retry).toEqual({ kind: "cancelled" });
    permit.release();
    expect(queued).toBe(false);
    expect(sem.inFlightCount).toBe(0);
    expect(opts.engine.run).not.toHaveBeenCalled();
  });

  it("expires a retry waiting for another session to release its slot", async () => {
    const { Semaphore } = await import("../../shared/async-lock.js");
    const { RunPermit } = await import("../run-permit.js");
    const opts = makeOpts(vi.fn());
    const sem = new Semaphore(1);
    const permit = new RunPermit(opts.session.id, sem, () => opts.config);
    const release = await sem.acquire();
    engineAvailableMock.mockReturnValue(false);
    getSessionMock.mockImplementation(() => makeSession({ status: "waiting" }));
    vi.useFakeTimers();
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 1000);
    const retry = handleRateLimit({ ...opts, runPermit: permit });
    await vi.advanceTimersByTimeAsync(1100);
    release();
    try {
      expect(await retry).toEqual({ kind: "timeout" });
      expect(opts.engine.run).not.toHaveBeenCalled();
    } finally {
      permit.release();
    }
    expect(sem.inFlightCount).toBe(0);
  });

  it("exposes an active cron retry to its watchdog and rejects late completion", async () => {
    const opts = makeOpts(vi.fn(), { source: "cron" });
    const watchdog = new AbortController();
    const onRetrySuccess = vi.fn();
    engineAvailableMock.mockReturnValue(false);
    getSessionMock.mockImplementation(() => makeSession({ source: "cron", status: "waiting" }));
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 60_000);
    vi.mocked(opts.engine.run).mockImplementationOnce(async () => {
      expect(updateSessionMock).toHaveBeenLastCalledWith(opts.session.id, expect.objectContaining({ status: "running" }));
      watchdog.abort(new Error("Cron run timed out"));
      return { result: "late", sessionId: "thread" };
    });
    await expect(handleRateLimit({ ...opts, runSignal: watchdog.signal, hooks: { onRetrySuccess } }))
      .rejects.toThrow("Cron run timed out");
    expect(onRetrySuccess).not.toHaveBeenCalled();
  });

  it("checks fresh limits even on the retry path", async () => {
    const opts = makeOpts(vi.fn());
    engineAvailableMock.mockReturnValue(false);
    getSessionMock.mockImplementation(() => makeSession({ status: "waiting", totalCost: 2 }));
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 60_000);
    await expect(handleRateLimit({ ...opts, getConfig: () => ({ ...opts.config, sessions: { maxCostUsd: 1 } }) }))
      .rejects.toThrow("Session cost limit");
    expect(opts.engine.run).not.toHaveBeenCalled();
  });

  it("uses the screened connector prompt when retrying the original engine", async () => {
    const opts = makeOpts(vi.fn(), { source: "slack" });
    engineAvailableMock.mockReturnValue(false);
    getSessionMock.mockImplementation(() => makeSession({ status: "waiting" }));
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValueOnce(Date.now() + 60_000);
    vi.mocked(opts.engine.run).mockResolvedValueOnce({ result: "done", sessionId: "thread" });
    await handleRateLimit({ ...opts, preparedPrompt: "screened input", historyMessages: [] });
    expect(opts.engine.run).toHaveBeenCalledWith(expect.objectContaining({ prompt: "screened input", historyMessages: [] }));
  });

  it.each([false, true])("cancels a long wait on stop or a human checkpoint (checkpoint=%s)", async (checkpoint) => {
    vi.useFakeTimers();
    engineAvailableMock.mockReturnValue(false);
    vi.mocked(computeNextRetryDelayMs).mockReturnValue({ delayMs: 10_000, resumeAt: undefined });
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValue(Date.now() + 60_000);

    let status: Session["status"] = "waiting";
    let paused = false;
    getSessionMock.mockImplementation(() => makeSession({ status, transportMeta: paused ? { humanCheckpoint: { state: "pending" } } : null }));
    const retryEngine = { run: vi.fn(async () => ({ result: "retry", sessionId: "claude-thread-1" }) as EngineResult) };
    const opts = {
      ...makeOpts(vi.fn()),
      config: {
        sessions: { rateLimitStrategy: "wait" },
        engines: { claude: { bin: "claude", model: "opus" } },
      } as unknown as RateLimitHandlerOpts["config"],
      engine: retryEngine as unknown as RateLimitHandlerOpts["engine"],
      hooks: {
        onWaitingStart: () => {
          setTimeout(() => { if (checkpoint) paused = true; else status = "idle"; }, 1000);
        },
      },
    } satisfies RateLimitHandlerOpts;

    const outcomePromise = handleRateLimit(opts);
    await vi.advanceTimersByTimeAsync(5000);
    const outcome = await outcomePromise;

    expect(outcome.kind).toBe("cancelled");
    expect(retryEngine.run).not.toHaveBeenCalled();
  });
});

describe("handleRateLimit — wait cancellation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels a long wait when the session leaves waiting status", async () => {
    vi.useFakeTimers();
    engineAvailableMock.mockReturnValue(false);
    vi.mocked(computeNextRetryDelayMs).mockReturnValue({ delayMs: 10_000, resumeAt: undefined });
    vi.mocked(computeRateLimitDeadlineMs).mockReturnValue(Date.now() + 60_000);

    let status: Session["status"] = "waiting";
    getSessionMock.mockImplementation(() => makeSession({ status }));
    const retryEngine = { run: vi.fn(async () => ({ result: "retry", sessionId: "claude-thread-1" }) as EngineResult) };
    const opts = {
      ...makeOpts(vi.fn()),
      config: {
        sessions: { rateLimitStrategy: "wait" },
        engines: { claude: { bin: "claude", model: "opus" } },
      } as unknown as RateLimitHandlerOpts["config"],
      engine: retryEngine as unknown as RateLimitHandlerOpts["engine"],
      hooks: {
        onWaitingStart: () => {
          setTimeout(() => { status = "idle"; }, 1000);
        },
      },
    } satisfies RateLimitHandlerOpts;

    const outcomePromise = handleRateLimit(opts);
    await vi.advanceTimersByTimeAsync(5000);
    const outcome = await outcomePromise;

    expect(outcome.kind).toBe("cancelled");
    expect(retryEngine.run).not.toHaveBeenCalled();
  });
});
