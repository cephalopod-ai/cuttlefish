import { describe, it, expect, vi, beforeEach } from "vitest";
import { runCronJob } from "../runner.js";
import type { CronJob, Connector, CuttlefishConfig } from "../../shared/types.js";
import { getSession } from "../../sessions/registry.js";

vi.mock("../../sessions/registry.js", () => ({ getSession: vi.fn() }));

// Stub appendRunLog so we don't touch the filesystem
vi.mock("../jobs.js", () => ({
  appendRunLog: vi.fn(),
}));

// Stub org scanning
vi.mock("../../gateway/org.js", () => ({
  scanOrg: vi.fn(() => []),
  findEmployee: vi.fn(),
  isActiveEmployee: vi.fn(() => false),
}));

// Stub logger
vi.mock("../../shared/logger.js", () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "test-job",
    name: "Test Job",
    enabled: true,
    schedule: "0 * * * *",
    prompt: "do something",
    ...overrides,
  };
}

function makeConfig(overrides: Partial<CuttlefishConfig["cron"]> = {}): CuttlefishConfig {
  return {
    engines: { default: "claude", claude: { model: "opus" } },
    logging: { file: false, stdout: false, level: "info" },
    cron: {
      alertConnector: "slack",
      alertChannel: "#cron-alerts",
      ...overrides,
    },
  } as CuttlefishConfig;
}

function makeMockConnector(): Connector {
  return {
    name: "slack",
    sendMessage: vi.fn().mockResolvedValue(undefined),
    replyMessage: vi.fn().mockResolvedValue(undefined),
    start: vi.fn(),
    stop: vi.fn(),
  } as unknown as Connector;
}

function makeMockSessionManager(delayMs = 0) {
  return {
    route: vi.fn().mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ sessionId: "sess-123" }), delayMs),
        ),
    ),
  } as any;
}

describe("runCronJob — latency alerting", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.mocked(getSession).mockReturnValue({ id: "sess-123", status: "idle", lastError: null } as any);
  });

  it.each(["waiting", "running", "interrupted", "error"] as const)("does not report an incomplete %s session as successful", async (status) => {
    vi.mocked(getSession).mockReturnValue({ id: "sess-123", status, lastError: null } as any);
    const result = await runCronJob(makeJob(), makeMockSessionManager(), makeConfig(), new Map());
    expect(result.status).toBe("error");
    expect(result.error).toContain(status === "error" ? "error" : status);
  });

  it.each([undefined, { name: "former", lifecycle: "retired" }])("rejects an unavailable scheduled identity %j", async employee => {
    const { findEmployee } = await import("../../gateway/org.js");
    vi.mocked(findEmployee).mockReturnValueOnce(employee as any);
    const manager = makeMockSessionManager();
    const result = await runCronJob(makeJob({ employee: "former" }), manager, makeConfig(), new Map());
    expect(manager.route).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("former") });
  });

  it("does not report a missing session as successful", async () => {
    vi.mocked(getSession).mockReturnValue(undefined);
    const result = await runCronJob(makeJob(), makeMockSessionManager(), makeConfig(), new Map());
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/completed session/i);
  });

  it("does not report a route without a session as successful", async () => {
    const result = await runCronJob(makeJob(), { route: vi.fn().mockResolvedValue(undefined) } as any, makeConfig(), new Map());
    expect(result.status).toBe("error");
    expect(getSession).not.toHaveBeenCalled();
  });

  it("preserves the session error and alerts once", async () => {
    vi.mocked(getSession).mockReturnValue({ status: "error", lastError: "engine unavailable" } as any);
    const connector = makeMockConnector();
    const result = await runCronJob(makeJob(), makeMockSessionManager(), makeConfig(), new Map([["slack", connector]]));
    expect(result.status).toBe("error");
    expect(result.error).toBe("engine unavailable");
    expect(connector.sendMessage).toHaveBeenCalledOnce();
  });

  it("sends a Slack alert when job duration exceeds alertThresholdMs", async () => {
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);
    // Session takes 200ms, threshold is 100ms → should alert
    const sessionManager = makeMockSessionManager(200);
    const config = makeConfig({ alertThresholdMs: 100 });

    await runCronJob(makeJob(), sessionManager, config, connectors);

    expect(connector.sendMessage).toHaveBeenCalledWith(
      { channel: "#cron-alerts" },
      expect.stringContaining("Test Job"),
    );
    // Alert message should mention the duration
    const alertCall = (connector.sendMessage as any).mock.calls[0];
    expect(alertCall[1]).toMatch(/slow|latency|exceeded/i);
  });

  it("does NOT alert when job completes within alertThresholdMs", async () => {
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);
    // Session takes ~0ms, threshold is 5000ms → no alert
    const sessionManager = makeMockSessionManager(0);
    const config = makeConfig({ alertThresholdMs: 5000 });

    await runCronJob(makeJob(), sessionManager, config, connectors);

    expect(connector.sendMessage).not.toHaveBeenCalled();
  });

  it("does NOT alert when alertThresholdMs is not configured", async () => {
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);
    const sessionManager = makeMockSessionManager(0);
    const config = makeConfig(); // no alertThresholdMs

    await runCronJob(makeJob(), sessionManager, config, connectors);

    expect(connector.sendMessage).not.toHaveBeenCalled();
  });

  it("still logs success even when latency alert fires", async () => {
    const { appendRunLog } = await import("../jobs.js");
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);
    const sessionManager = makeMockSessionManager(200);
    const config = makeConfig({ alertThresholdMs: 100 });

    await runCronJob(makeJob(), sessionManager, config, connectors);

    expect(appendRunLog).toHaveBeenCalledWith(
      "test-job",
      expect.objectContaining({ status: "success" }),
    );
  });

  it("does not double-alert on failure (only failure alert, not latency)", async () => {
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);
    const sessionManager = {
      route: vi.fn().mockRejectedValue(new Error("API exploded")),
    } as any;
    const config = makeConfig({ alertThresholdMs: 1 });

    await runCronJob(makeJob(), sessionManager, config, connectors);

    // Should only get the failure alert, not a latency alert
    expect(connector.sendMessage).toHaveBeenCalledTimes(1);
    const alertMsg = (connector.sendMessage as any).mock.calls[0][1];
    expect(alertMsg).toContain("failed");
  });

  it("does not append or alert a terminal result after a watchdog outcome", async () => {
    const { appendRunLog } = await import("../jobs.js");
    vi.mocked(appendRunLog).mockClear();
    const connector = makeMockConnector();
    const connectors = new Map<string, Connector>([["slack", connector]]);

    await runCronJob(makeJob(), makeMockSessionManager(), makeConfig({ alertThresholdMs: 1 }), connectors, {
      runId: "timed-out-run",
      shouldRecordTerminal: () => false,
    });

    expect(appendRunLog).toHaveBeenCalledTimes(1);
    expect(appendRunLog).toHaveBeenCalledWith("test-job", expect.objectContaining({ status: "running" }));
    expect(connector.sendMessage).not.toHaveBeenCalled();
  });
});

describe("runCronJob — engine and model selection", () => {
  const engines = { default: "claude", claude: { model: "opus" }, codex: { model: "gpt-6-astra" } };
  const route = async (job: Partial<CronJob>, employee?: Record<string, unknown>) => {
    vi.mocked(getSession).mockReturnValue({ id: "sess-123", status: "idle", lastError: null } as any);
    const org = await import("../../gateway/org.js");
    vi.mocked(org.findEmployee).mockReturnValue(employee as any);
    vi.mocked(org.isActiveEmployee).mockReturnValue(Boolean(employee));
    const manager = makeMockSessionManager();
    await runCronJob(makeJob(job), manager, { ...makeConfig(), engines } as any, new Map());
    const { engine, model } = manager.route.mock.calls[0][2];
    return { engine, model };
  };

  it("uses the default model of the employee's engine, not of the default engine", async () => {
    expect(await route({ employee: "dev" }, { name: "dev", engine: "codex" })).toEqual({ engine: "codex", model: "gpt-6-astra" });
  });

  it("does not pass an employee's model to a different engine chosen by the job", async () => {
    expect(await route({ employee: "dev", engine: "codex" }, { name: "dev", engine: "claude", model: "opus" }))
      .toEqual({ engine: "codex", model: "gpt-6-astra" });
  });

  it("keeps the employee's model on the employee's engine and an explicit job model always", async () => {
    expect(await route({ employee: "dev" }, { name: "dev", engine: "claude", model: "sonnet" })).toEqual({ engine: "claude", model: "sonnet" });
    expect(await route({ engine: "codex", model: "gpt-6-sol" })).toEqual({ engine: "codex", model: "gpt-6-sol" });
  });
});
