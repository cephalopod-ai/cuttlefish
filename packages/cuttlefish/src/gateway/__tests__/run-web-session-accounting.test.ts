import { beforeEach, describe, expect, it, vi } from "vitest";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import { SessionQueue } from "../../sessions/queue.js";
import type { CuttlefishConfig, Engine } from "../../shared/types.js";
import fs from "node:fs";
import path from "node:path";

// The approval fixtures drive the persisted dispatch intent themselves.
vi.mock("../approval-dispatch.js", () => ({ dispatchApprovedTurn: vi.fn() }));

// Accounting uses fake engines; host CLI probes are outside this fixture.
vi.mock("../../shared/resolve-bin.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/resolve-bin.js")>(),
  isInstalled: () => true,
}));

const { home } = withStaticTempCuttlefishHome("cuttlefish-web-session-accounting-");

function fakeEngine(run: Engine["run"], extra: Partial<Engine> = {}): Engine {
  return { name: "claude", run, ...extra } as Engine;
}

function writeEmployee(name: string, executionYaml: string): void {
  const dir = path.join(home, "org", "engineering");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), [
    `name: ${name}`,
    `displayName: ${name}`,
    "department: engineering",
    "rank: employee",
    "engine: claude",
    "model: opus",
    "persona: Test employee.",
    "cliFlags: [--claude-only]",
    "execution:",
    executionYaml.split("\n").map((line) => `  ${line}`).join("\n"),
    "",
  ].join("\n"));
}

async function setup() {
  const reg = await import("../../sessions/registry.js");
  const { recordSuccessfulWebSessionTurn, runWebSession } = await import("../run-web-session.js");
  reg.initDb();
  return { reg, recordSuccessfulWebSessionTurn, runWebSession };
}

describe("web-session turn accounting (PT-SC-04)", () => {
  beforeEach(async () => {
    fs.rmSync(home, { recursive: true, force: true });
    vi.resetModules();
  });

  it("records a completed direct web turn in the durable session total", async () => {
    const { reg, runWebSession } = await setup();
    const run = vi.fn<Engine["run"]>(async () => ({ result: "completed", sessionId: "engine-session", cost: 0.25, numTurns: 2 }));
    const engine = fakeEngine(run);
    const engines = new Map([["claude", engine]]);
    const config = {
      gateway: { host: "127.0.0.1", port: 8888 },
      engines: { default: "claude", claude: { bin: "node", model: "opus" } },
      portal: { portalName: "Cuttlefish" },
    } as unknown as CuttlefishConfig;
    const context = {
      getConfig: () => config,
      connectors: new Map(),
      emit: vi.fn(),
      sessionManager: {
        getEngine: () => engine,
        getEngines: () => engines,
        getQueue: () => new SessionQueue(),
      },
      startTime: Date.now(),
    } as any;
    const session = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:accounting-direct",
      sessionKey: "web:accounting-direct",
      prompt: "complete this turn",
    });
    reg.insertMessage(session.id, "user", "complete this turn");

    await runWebSession(session, "complete this turn", engine, config, context);

    expect(run).toHaveBeenCalledOnce();
    expect(reg.getSession(session.id)).toMatchObject({ totalCost: 0.25, totalTurns: 2, status: "idle" });
  });

  it.each(["employee", "reviewer", "cost", "duration"])("checks cumulative %s limits on an older session before dispatch", async kind => {
    writeEmployee("limited", "tier: solo");
    const { reg, runWebSession } = await setup();
    const parent = reg.createSession({ engine: "claude", employee: "limited", source: "web", sourceRef: "web:old" });
    const session = kind === "reviewer" ? reg.createSession({
      engine: "claude", source: "web", sourceRef: "mid-pair:review", parentSessionId: parent.id,
      transportMeta: { executionDepth: 1, internalRole: "reviewer" },
    }) : parent;
    reg.initDb().prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2020-01-01T00:00:00Z", session.id);
    const run = vi.fn<Engine["run"]>(async () => ({ result: "done", sessionId: "e", cost: 1 }));
    const engine = fakeEngine(run);
    const config = {
      gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "opus" } },
      ...(kind === "employee" || kind === "reviewer" ? { budgets: { employees: { limited: 1 } } } :
        { sessions: kind === "cost" ? { maxCostUsd: 1 } : { maxDurationMinutes: 1 } }),
    } as unknown as CuttlefishConfig;
    const context = { getConfig: () => config, emit: vi.fn(), connectors: new Map(),
      sessionManager: { getEngine: () => engine, getEngines: () => new Map([["claude", engine]]), getQueue: () => new SessionQueue() },
    } as any;
    if (kind === "duration") reg.accumulateSessionCost(session.id, 1, 1, 60_000);
    else await runWebSession(session, "first", engine, config, context);
    await runWebSession(reg.getSession(session.id)!, "second", engine, config, context);
    expect(run).toHaveBeenCalledTimes(kind === "duration" ? 0 : 1);
    expect(reg.getSession(session.id)).toMatchObject({ status: "error", totalCost: 1, lastError: expect.stringMatching(/budget|limit/i) });
    expect(reg.getEmployeeSpendSince("limited", new Date().toISOString().slice(0, 7) + "-01")).toBe(1);
  });

  it("stops the running heartbeat when turn preparation fails", async () => {
    vi.doMock("../../sessions/context-manager/index.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../../sessions/context-manager/index.js")>(),
      contextManagerMode: () => { throw new Error("context preparation failed"); },
    }));
    try {
      const { reg, runWebSession } = await setup();
      const engine = fakeEngine(vi.fn<Engine["run"]>());
      const config = { gateway: {}, engines: { default: "claude", claude: { model: "opus" } } } as unknown as CuttlefishConfig;
      const context = { getConfig: () => config, emit: vi.fn(), connectors: new Map(),
        sessionManager: { getEngine: () => engine, getEngines: () => new Map(), getQueue: () => new SessionQueue() } } as any;
      const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:heartbeat", prompt: "go" });
      vi.useFakeTimers();
      await runWebSession(session, "go", engine, config, context);
      expect(reg.getSession(session.id)).toMatchObject({ status: "error", lastError: "context preparation failed" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reg.getSession(session.id)?.status).toBe("error");
    } finally {
      vi.useRealTimers();
      vi.doUnmock("../../sessions/context-manager/index.js");
    }
  });

  it.each(["automatic", "approved", "legacy"])("uses the reviewed history for a %s synthetic fallback", async mode => {
    const { reg, runWebSession } = await setup();
    const { buildOllamaPrompt } = await import("../../engines/ollama.js");
    writeEmployee("handoff", "tier: solo");
    const session = reg.createSession({ engine: "claude", employee: "handoff", source: "web", sourceRef: "web:handoff", prompt: "finish" });
    reg.insertMessage(session.id, "assistant", "earlier work API_KEY=private-value");
    reg.insertMessage(session.id, "user", "finish");
    const source = fakeEngine(async () => ({ result: "", sessionId: "source", error: "rate limit", rateLimit: { status: "rejected" } }));
    let delivered = "";
    const target = fakeEngine(async turn => {
      expect(turn.cliFlags ?? []).not.toContain("--claude-only");
      delivered = buildOllamaPrompt(turn, turn.historyMessages ?? reg.getMessages(session.id));
      return { sessionId: "fallback", result: "done" };
    }, { name: "ollama" });
    const engines = new Map([["claude", source], ["ollama", target]]);
    const config = {
      gateway: { host: "127.0.0.1", port: 8888 },
      engines: { default: "claude", claude: { model: "opus" }, ollama: { model: "local" } },
      modelFallback: { globalChain: [{ engine: "ollama", model: "local" }] },
    } as unknown as CuttlefishConfig;
    const context = { getConfig: () => config, emit: vi.fn(), connectors: new Map(),
      sessionManager: { getEngine: (name: string) => engines.get(name), getEngines: () => engines, getQueue: () => new SessionQueue() } } as any;
    if (mode === "automatic") {
      await runWebSession(session, "finish", source, config, context);
      expect(delivered).toContain("Model Fallback Handoff");
    } else {
      const { createApproval } = await import("../approvals.js");
      const { approveOrdinaryApproval } = await import("../approval-decisions.js");
      if (mode === "approved") fs.writeFileSync(path.join(home, "handoff.md"), "earlier work (reviewed)");
      const approval = createApproval({ sessionId: session.id, type: "fallback",
        payload: { to: { engine: "ollama", model: "local" }, handoffPath: "handoff.md" } });
      const approved = approveOrdinaryApproval(approval, { actor: "operator" }, context);
      const item = reg.getQueueItem("fallback:" + approval.id)!;
      await runWebSession(approved.session!, item.prompt, target, config, context, undefined, undefined, { queueItemId: item.id });
      if (mode === "legacy") {
        expect(delivered).toContain("User:\nfinish");
        return;
      }
      expect(delivered).toContain("earlier work (reviewed)");
      expect(delivered).toContain("historical only");
      expect(delivered).toContain("Prior approvals do not transfer");
    }
    expect(delivered).toContain("earlier work");
    expect(delivered).not.toContain("private-value");
  });

  it("keeps the latest reported tool error and objective across repeated provider switches", async () => {
    const { reg, runWebSession } = await setup();
    const { registerHandoff } = await import("../../sessions/handoff.js");
    const prompt = "fix the failing arithmetic test";
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:tool-failure", prompt });
    let patch = "original";
    const release = registerHandoff(session.id, () => ({ patch, source: "repo", expires: Date.now() + 10000, checks: [] }));
    const limited = { result: "", sessionId: "source", error: "rate limit", rateLimit: { status: "rejected" as const } };
    const source = fakeEngine(async turn => {
      turn.onStream?.({ type: "tool_result", content: "first (exit 1): old error" });
      patch = "edited";
      turn.onStream?.({ type: "tool_result", content: "Edited: src/math.ts" });
      turn.onStream?.({ type: "tool_use", toolName: "command_execution", content: "check" });
      turn.onStream?.({ type: "tool_result", content: "check --token sensitive (exit 1): FAIL math.ts:27 API_KEY=hidden" });
      turn.onStream?.({ type: "tool_result", content: "lookup (exit 0): unrelated success" });
      return limited;
    });
    const prompts: string[] = [];
    const second = fakeEngine(async turn => { prompts.push(turn.prompt); return limited; }, { name: "codex" });
    const target = fakeEngine(async turn => { prompts.push(turn.prompt); return { result: "done", sessionId: "target" }; }, { name: "ollama" });
    const engines = new Map([["claude", source], ["codex", second], ["ollama", target]]);
    const config = {
      gateway: { host: "127.0.0.1", port: 8888 },
      engines: { default: "claude", claude: { model: "opus" }, codex: { model: "gpt" }, ollama: { model: "local" } },
      modelFallback: { globalChain: [{ engine: "codex", model: "gpt" }, { engine: "ollama", model: "local" }] },
    } as unknown as CuttlefishConfig;
    const context = { getConfig: () => config, emit: vi.fn(), connectors: new Map(),
      sessionManager: { getEngine: (name: string) => engines.get(name), getEngines: () => engines, getQueue: () => new SessionQueue() } } as any;
    try {
      await runWebSession(session, prompt, source, config, context);
      expect(prompts).toHaveLength(2);
      for (const received of prompts) {
        expect(received.match(/Model Fallback Handoff/g)).toHaveLength(1);
        expect(received).toContain(prompt);
        expect(received).toContain('"patch":"edited"');
        expect(received).toContain('"observed":"unknown"');
        expect(received).toContain("unverified worker tool result");
        expect(received).toContain("FAIL math.ts:27");
        expect(received).toContain("Reproduce the reported command failure");
        expect(received).not.toMatch(/sensitive|hidden|old error|unrelated success/);
      }
    } finally { release(); }
  });

  it("uses the same exactly-once rule for fallback and retry completions", async () => {
    const { reg, recordSuccessfulWebSessionTurn } = await setup();
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:accounting-recovery", prompt: "x" });

    recordSuccessfulWebSessionTurn(session.id, { cost: 0.1, numTurns: 1 });
    recordSuccessfulWebSessionTurn(session.id, {});
    recordSuccessfulWebSessionTurn(session.id, { error: "engine failed", cost: 5, numTurns: 5 });

    expect(reg.getSession(session.id)).toMatchObject({ totalCost: 0.1, totalTurns: 2 });
  });

  it("marks a turn errored when reported cost exceeds the employee execution budget", async () => {
    writeEmployee("budgeted", "tier: solo\nmaxEstimatedCostUsd: 0.01");
    const { reg, runWebSession } = await setup();
    const run = vi.fn<Engine["run"]>(async () => ({ result: "expensive result", sessionId: "engine-session", cost: 0.25, numTurns: 1 }));
    const engine = fakeEngine(run);
    const engines = new Map([["claude", engine]]);
    const config = {
      gateway: { host: "127.0.0.1", port: 8888 },
      engines: { default: "claude", claude: { bin: "node", model: "opus" } },
      portal: { portalName: "Cuttlefish" },
    } as unknown as CuttlefishConfig;
    const context = {
      getConfig: () => config,
      connectors: new Map(),
      emit: vi.fn(),
      sessionManager: {
        getEngine: () => engine,
        getEngines: () => engines,
        getQueue: () => new SessionQueue(),
      },
      startTime: Date.now(),
    } as any;
    const session = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:cost-budget",
      sessionKey: "web:cost-budget",
      employee: "budgeted",
      prompt: "complete this turn",
    });
    reg.insertMessage(session.id, "user", "complete this turn");

    await runWebSession(session, "complete this turn", engine, config, context);

    expect(reg.getSession(session.id)).toMatchObject({
      status: "error",
      lastError: expect.stringContaining("estimated cost $0.2500 is above limit $0.0100"),
    });
  });

  it.each(["tools", "clock", "duration", "stall", "stop", "superseded"])("settles an actual %s interrupt", async (kind) => {
    writeEmployee("limited", "tier: solo\n" + (kind === "clock" ? "maxWallClockMs: 1000" : "maxToolCalls: 1"));
    const { reg, runWebSession } = await setup();
    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent" });
    const session = reg.createSession({
      engine: "claude", source: "web", sourceRef: "web:child", employee: "limited",
      parentSessionId: parent.id, prompt: "go",
    });
    const config = {
      gateway: { turnStallInactivityMs: 1000 },
      sessions: kind === "duration" ? { maxDurationMinutes: 0.1 } : {},
      engines: { default: "claude", claude: { bin: "node", model: "opus" } },
    } as unknown as CuttlefishConfig;
    const sink = { sendSessionNotification: vi.fn(async () => {}), sendConnectorNotification: vi.fn(async () => {}) };
    let interrupt: (reason: string) => void;
    const run = vi.fn<Engine["run"]>((opts) => new Promise(resolve => {
      interrupt = error => resolve({ result: "", error, sessionId: "e" });
      if (kind === "tools") {
        opts.onStream?.({ type: "tool_use", content: "one" });
        opts.onStream?.({ type: "tool_use", content: "two" });
      }
      if (kind === "stop" || kind === "superseded") interrupt("Interrupted: " + kind);
    }));
    const engine = fakeEngine(run, {
      kill: (_id: string, reason: string) => interrupt(reason),
      isAlive: () => true, killAll: vi.fn(), killIdle: vi.fn(),
      executionCapabilities: { readOnly: false, automaticReplay: kind !== "stall" },
    } as any);
    const context = {
      emit: vi.fn(), getConfig: () => config, connectors: new Map(), notificationSink: sink,
      sessionManager: { getEngine: () => engine, getEngines: () => new Map([["claude", engine]]), getQueue: () => new SessionQueue() },
    } as any;
    vi.useFakeTimers();
    try {
      const turn = runWebSession(session, "go", engine, config, context);
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(31_000);
      await turn;
      await vi.advanceTimersByTimeAsync(1);
      if (kind === "stop" || kind === "superseded") {
        expect(reg.getSession(session.id)).toMatchObject({ status: "idle", lastError: null });
        expect(sink.sendSessionNotification).not.toHaveBeenCalled();
      } else {
        const error = expect.stringMatching(kind === "stall" ? /^Stalled/ : kind === "duration" ? /^Session duration limit/ : /^Execution budget exceeded/);
        expect(reg.getSession(session.id)).toMatchObject({ status: "error", lastError: error });
        expect(context.emit).toHaveBeenCalledWith("session:completed", expect.objectContaining({ error }));
        run.mock.calls[0][0].onLateRecovery?.({ result: "too late", sessionId: "e" });
        expect(reg.getSession(session.id)).toMatchObject({ status: "error", lastError: error });
        expect(sink.sendSessionNotification).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills and errors a stream-visible turn that exceeds maxToolCalls", async () => {
    writeEmployee("tool-budgeted", "tier: solo\nmaxToolCalls: 1");
    const { reg, runWebSession } = await setup();
    const kill = vi.fn();
    const run = vi.fn<Engine["run"]>(async (opts) => {
      opts.onStream?.({ type: "tool_use", content: "Using first", toolName: "first" });
      opts.onStream?.({ type: "tool_use", content: "Using second", toolName: "second" });
      return { result: "used tools", sessionId: "engine-session", cost: 0.01, numTurns: 1 };
    });
    const engine = fakeEngine(run, { kill, isAlive: () => true, killAll: vi.fn(), killIdle: vi.fn() } as any);
    const engines = new Map([["claude", engine]]);
    const config = {
      gateway: { host: "127.0.0.1", port: 8888 },
      engines: { default: "claude", claude: { bin: "node", model: "opus" } },
      portal: { portalName: "Cuttlefish" },
    } as unknown as CuttlefishConfig;
    const context = {
      getConfig: () => config,
      connectors: new Map(),
      emit: vi.fn(),
      sessionManager: {
        getEngine: () => engine,
        getEngines: () => engines,
        getQueue: () => new SessionQueue(),
      },
      startTime: Date.now(),
    } as any;
    const session = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:tool-budget",
      sessionKey: "web:tool-budget",
      employee: "tool-budgeted",
      prompt: "complete this turn",
    });
    reg.insertMessage(session.id, "user", "complete this turn");

    await runWebSession(session, "complete this turn", engine, config, context);

    expect(kill).toHaveBeenCalledWith(session.id, "Interrupted: execution budget exceeded — tool-call limit (1) exceeded");
    expect(reg.getSession(session.id)).toMatchObject({
      status: "error",
      lastError: "Execution budget exceeded: tool-call limit (1) exceeded",
    });
  });
});

it("does not deliver a provisional preflight error to the parent before review publication", async () => {
  const { reg, runWebSession } = await setup();
  const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent-preflight" });
  const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:missing", parentSessionId: parent.id });
  const sink = { sendSessionNotification: vi.fn(), sendConnectorNotification: vi.fn() };
  const ctx = { emit: vi.fn(), getConfig: () => ({}), provisionalEmployeeSessionId: session.id, notificationSink: sink,
    sessionManager: { getEngine: () => undefined } } as any;
  await runWebSession(session, "task", fakeEngine(vi.fn()), ctx.getConfig(), ctx);
  expect(reg.getSession(session.id)?.status).toBe("error");
  expect(reg.getSession(session.id)?.transportMeta?.leaderAck).toBeUndefined();
  expect(sink.sendSessionNotification).not.toHaveBeenCalled();
});
