import { canonicalizeRunContract } from "../contracts/canonicalize.js";
import { runContractV1Schema } from "../contracts/schema.js";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiContext } from "../../gateway/api.js";
import type { Engine, EngineRunOpts, EngineResult, CuttlefishConfig } from "../../shared/types.js";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import type { OrchestrationConfig, Worker } from "../types.js";
import type { DualLaneRunLane } from "../dual-lane.js";

// These runs use LaneWritingEngine, so local CLI installations are not part
// of the fixture. Avoid synchronous --version probes against the host.
vi.mock("../../shared/resolve-bin.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/resolve-bin.js")>(),
  isInstalled: () => true,
}));

let tmpHome: string;
const testHome = withTempCuttlefishHome("cuttlefish-dual-lane-");

beforeEach(() => {
  tmpHome = testHome.home();
  vi.resetModules();
});

afterEach(() => {
  vi.resetModules();
});

describe("dual-lane orchestration", () => {
  it("compares equivalent checks and separately validates after selection and apply", async () => {
    const { OrchestrationRuntime, runOrchestrationTask, selectDualLaneWinner } = await loadModules();
    const { applyAndValidateWinner } = await import("../artifacts.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const runtime = new OrchestrationRuntime({ config: dualLaneConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 4 });
    const task = { schemaVersion: "1", mode: "dual_lane", taskId: "checked", coordinatorId: "coord", cwd: repo,
      prompt: "Implement", sourceDriftPolicy: "block", completionPolicy: "evidence_required",
      validation: { steps: [{ id: "file", argv: ["sha256", "openai.txt", "0".repeat(64)], environment: "minimal", network: "require_denied", timeoutMs: 2000 }] },
      successCriteria: [{ id: "correct", statement: "matches", evidence: [{ kind: "validation_step", stepId: "file" }] }] };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    try {
      const result = await runOrchestrationTask({ context: makeContext(runtime, new LaneWritingEngine()), task });
      expect(result).toMatchObject({ state: "selection_required", comparisonReport: { laneSummaries: [
        { checks: [{ status: "failed" }] }, { checks: [{ status: "incomplete" }] },
      ] } });
      const opts = { taskId: task.taskId, coordinatorId: task.coordinatorId, winnerLane: "openai", store: runtime.getStore() };
      expect(await applyAndValidateWinner(opts)).toMatchObject({ ok: false });
      const selected = selectDualLaneWinner(opts);
      expect(selected, JSON.stringify(selected)).toMatchObject({ ok: true });
      expect(await applyAndValidateWinner(opts)).toMatchObject({ ok: true, verification: { status: "failed" } });
      expect(fs.existsSync(path.join(repo, "openai.txt"))).toBe(true);
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it("recovers selection and requires current evidence before applying a verified winner", async () => {
    const { OrchestrationRuntime, runOrchestrationTask, selectDualLaneWinner, readDualLaneManifest } = await loadModules();
    const { applyAndValidateWinner } = await import("../artifacts.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const dbPath = path.join(tmpHome, "lanes.db");
    const runtime = new OrchestrationRuntime({ config: dualLaneConfig(), dbPath, startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 4 });
    const db = new Database(dbPath);
    const task = { schemaVersion: "1", mode: "dual_lane", taskId: "recover", coordinatorId: "coord", cwd: repo,
      prompt: "Implement", sourceDriftPolicy: "block", completionPolicy: "evidence_required",
      validation: { steps: [{ id: "file", argv: ["sha256", "openai.txt", createHash("sha256").update("Implement\n").digest("hex")],
        environment: "minimal", network: "require_denied", timeoutMs: 2000 }] },
      successCriteria: [{ id: "correct", statement: "matches", evidence: [{ kind: "validation_step", stepId: "file" }] }] };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    try {
      const result = await runOrchestrationTask({ context: makeContext(runtime, new LaneWritingEngine()), task });
      if (!result.ok || result.state !== "selection_required") throw Error("Missing comparison");
      const opts = { taskId: task.taskId, coordinatorId: task.coordinatorId, winnerLane: "openai", store: runtime.getStore() };
      const manifest = () => readDualLaneManifest(task.taskId, task.coordinatorId)!;
      // Interrupt once before the decision commits, then once after it.
      db.exec("CREATE TRIGGER stop_selection BEFORE INSERT ON run_gate_decisions BEGIN SELECT RAISE(ABORT, 'decision unavailable'); END");
      expect(() => selectDualLaneWinner(opts)).toThrow("decision unavailable");
      db.exec("DROP TRIGGER stop_selection");
      expect(manifest().cleanupPending).toBe(true);
      const cleanup = vi.spyOn(await import("../worktree.js"), "cleanupWorktree")
        .mockImplementationOnce(() => { throw Error("interrupted cleanup"); });
      try {
        expect(selectDualLaneWinner(opts)).toMatchObject({ ok: false, message: expect.stringContaining("interrupted cleanup") });
      } finally { cleanup.mockRestore(); }
      expect(manifest().cleanupPending).toBe(true);
      // A partially restored manifest must not reopen direct application
      // of the other lane while both worktrees still exist.
      const { writeDualLaneManifest } = await import("../dual-lane-state.js");
      const selected = manifest();
      writeDualLaneManifest({ ...selected, state: "selection_required", cleanupPending: false });
      expect(await applyAndValidateWinner({ ...opts, winnerLane: "anthropic" })).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(repo, "anthropic.txt"))).toBe(false);
      writeDualLaneManifest(selected);
      expect(selectDualLaneWinner(opts)).toMatchObject({ ok: true });
      expect(db.prepare("SELECT count(*) FROM run_gate_decisions").pluck().get()).toBe(1);
      expect(await applyAndValidateWinner({ ...opts, winnerLane: "anthropic" }))
        .toMatchObject({ ok: false, reason: "invalid_lane" });

      db.prepare("UPDATE run_gate_decisions SET state='expired'").run();
      expect(await applyAndValidateWinner(opts)).toMatchObject({ ok: false });
      db.prepare("UPDATE run_gate_decisions SET state='resolved'").run();
      db.prepare("UPDATE run_evidence SET retention_expires_at='2000-01-01' WHERE kind='selection'").run();
      expect(await applyAndValidateWinner(opts)).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(repo, "openai.txt"))).toBe(false);
      db.prepare("UPDATE run_evidence SET retention_expires_at=NULL").run();

      const applied = applyAndValidateWinner(opts);
      const active = runtime.hasActiveWork();
      const outcome = await applied;
      expect(outcome).toMatchObject({ ok: true, verification: { status: "passed" } });
      expect(active).toBe(true);
      expect(runtime.hasActiveWork()).toBe(false);
      expect(opts.store.contracts.handoff(result.sessions[0].sessionId)?.checks[0]?.status).toBe("passed");
      expect(opts.store.contracts.handoff(result.sessions[1].sessionId)).toBeUndefined();
      db.prepare("UPDATE run_evidence SET retention_expires_at='invalid' WHERE kind='selection'").run();
      expect(opts.store.contracts.describe(runtime.listLiveContinuations()[0]).verification.status).toBe("stale");
      expect(opts.store.contracts.handoff(result.sessions[0].sessionId)).toBeUndefined();
      db.prepare("UPDATE run_evidence SET retention_expires_at=NULL").run();
      if (!outcome.ok) throw Error("Missing applied patch");
      expect(outcome.patchPath).toContain(manifest().contractId);
      expect(opts.store.listArtifactRecords(task.taskId, "patch_apply")).toMatchObject([{ lane: "openai" }]);
      expect(await applyAndValidateWinner(opts)).toMatchObject({ ok: false });
      const file = db.prepare("SELECT json_extract(metadata_json,'$.path') FROM run_evidence WHERE stage_id=?")
        .pluck().get(manifest().contractId + "/implement_anthropic") as string;
      fs.appendFileSync(file, "changed");
      expect(opts.store.contracts.describe(runtime.listLiveContinuations()[0]).verification.status).toBe("stale");
    } finally { db.close(); vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it("runs identical prompts in isolated worktrees and requires explicit selection", async () => {
    const {
      OrchestrationRuntime,
      applyDualLaneWinner,
      runOrchestrationTask,
      selectDualLaneWinner,
      readDualLaneManifest,
      readOrchestrationTelemetry,
      ORCHESTRATION_TELEMETRY_LOG,
    } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const engine = new LaneWritingEngine();
    const runtime = new OrchestrationRuntime({
      config: dualLaneConfig(),
      dbPath: ":memory:",
      startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"),
      maxWorktrees: 4,
    });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      mode: "dual_lane",
      task: {
        taskId: "task-dual",
        coordinatorId: "coord-dual",
        mode: "dual_lane",
        cwd: repo,
        prompt: "Implement the same capability in both lanes",
      },
    });

    expect(result.ok).toBe(true);
    expect(result.state).toBe("selection_required");
    if (!result.ok || result.state !== "selection_required") return;
    expect(engine.prompts).toEqual([
      "Implement the same capability in both lanes",
      "Implement the same capability in both lanes",
    ]);
    expect(new Set(result.lanes.map((lane) => lane.worktreePath)).size).toBe(2);
    expect(result.comparisonReport.uniqueFiles.openai).toEqual(["openai.txt"]);
    expect(result.comparisonReport.uniqueFiles.anthropic).toEqual(["anthropic.txt"]);
    expect(result.comparisonReport.majorDifferences.join("\n")).toContain("OpenAI-only files");
    expect(result.selection).toEqual({ required: true, default: "human", options: ["openai", "anthropic"] });

    const worktreePaths = result.lanes.map((lane) => lane.worktreePath ?? "");
    expect(worktreePaths.every((worktreePath) => fs.existsSync(worktreePath))).toBe(true);
    expect(runtime.reapWorktrees()).toEqual([]);
    expect(worktreePaths.every((worktreePath) => fs.existsSync(worktreePath))).toBe(true);

    const winner = worktreePaths.find(p => p.includes("-openai"))!;
    fs.writeFileSync(path.join(winner, "unreviewed.txt"), "late edit");
    expect(applyDualLaneWinner({ taskId: "task-dual", coordinatorId: "coord-dual", winnerLane: "openai", store: runtime.getStore() })).toMatchObject({ ok: false, reason: "conflict" });
    fs.unlinkSync(path.join(winner, "unreviewed.txt"));
    const selection = selectDualLaneWinner({ taskId: "task-dual", coordinatorId: "coord-dual", winnerLane: "openai" });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    expect(selection.selectedLane).toBe("openai");
    expect(selection.archivedLane).toBe("anthropic");
    expect(fs.existsSync(selection.winnerWorktreePath)).toBe(true);
    expect(fs.existsSync(selection.archive.diffPath)).toBe(true);
    expect(fs.readFileSync(selection.archive.diffPath, "utf-8")).toContain("anthropic.txt");
    expect(fs.existsSync(worktreePaths.find((worktreePath) => worktreePath.includes("-anthropic")) ?? "")).toBe(false);
    expect(readDualLaneManifest("task-dual", "coord-dual")?.state).toBe("selected");
    const originalArchive = fs.readFileSync(selection.archive.diffPath, "utf8");
    fs.writeFileSync(selection.archive.diffPath, "incomplete archive");
    expect(applyDualLaneWinner({ taskId: "task-dual", coordinatorId: "coord-dual", winnerLane: "openai" }))
      .toMatchObject({ ok: false, reason: "conflict" });
    expect(fs.existsSync(path.join(repo, "openai.txt"))).toBe(false);
    fs.writeFileSync(selection.archive.diffPath, originalArchive);
    const apply = applyDualLaneWinner({ taskId: "task-dual", coordinatorId: "coord-dual", winnerLane: "openai", store: runtime.getStore() });
    expect(apply.ok).toBe(true);
    if (!apply.ok) return;
    expect(fs.readFileSync(path.join(repo, "openai.txt"), "utf-8")).toContain("Implement the same capability");
    expect(git(["status", "--porcelain"], repo)).toContain("?? openai.txt");
    expect(runtime.getStore().listArtifactRecords("task-dual", "diff")).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "diff", lane: "openai" }),
      expect.objectContaining({ kind: "diff", lane: "anthropic" }),
    ]));
    expect(runtime.getStore().listPatchApplyAttempts("task-dual")).toMatchObject([{ state: "applied" }]);
    const telemetry = readOrchestrationTelemetry(ORCHESTRATION_TELEMETRY_LOG).records;
    expect(telemetry).toHaveLength(4);
    expect(telemetry.filter((record) => record.mode === "dual_lane" && record.disposition === "completed")).toHaveLength(2);
    expect(telemetry.find((record) => record.worker_id === "mockOpenAI" && record.disposition === "selected")).toMatchObject({
      files_changed: 1,
      tests_added: 0,
    });
    expect(telemetry.find((record) => record.worker_id === "mockAnthropic" && record.disposition === "discarded")).toMatchObject({
      files_changed: 1,
      tests_added: 0,
    });
    runtime.close();
  });

  it("blocks atomically and persists a dual-lane continuation without creating worktrees", async () => {
    const { OrchestrationRuntime, runOrchestrationTask } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const runtime = new OrchestrationRuntime({
      config: dualLaneConfig({ omitAnthropicWorker: true }),
      dbPath: ":memory:",
      startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"),
      maxWorktrees: 4,
    });
    const ctx = makeContext(runtime, new LaneWritingEngine());

    const result = await runOrchestrationTask({
      context: ctx,
      mode: "dual_lane",
      task: {
        taskId: "task-dual-blocked",
        coordinatorId: "coord-dual-blocked",
        mode: "dual_lane",
        cwd: repo,
        prompt: "This should wait for an Anthropic lane",
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok || result.state !== "blocked_resource") return;
    expect(result.queueItem.missingRoles).toEqual(["anthropicImplementer"]);
    expect(runtime.listLiveContinuations()).toMatchObject([
      { taskId: "task-dual-blocked", coordinatorId: "coord-dual-blocked", mode: "dual_lane", state: "queued" },
    ]);
    expect(fs.existsSync(path.join(tmpHome, "worktrees"))).toBe(false);
    runtime.close();
  });

  it("releases sibling leases and removes worktrees when a lane fails", async () => {
    const { OrchestrationRuntime, runOrchestrationTask } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const runtime = new OrchestrationRuntime({
      config: dualLaneConfig(),
      dbPath: ":memory:",
      startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"),
      maxWorktrees: 4,
    });
    const engine = new LaneWritingEngine({ failLane: "openai" });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      mode: "dual_lane",
      task: {
        taskId: "task-dual-failed",
        coordinatorId: "coord-dual-failed",
        mode: "dual_lane",
        cwd: repo,
        prompt: "The OpenAI lane should fail before Anthropic runs",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.state).toBe("failed");
    expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, "worktrees", "cuttlefish-task-dual-failed-openai"))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, "worktrees", "cuttlefish-task-dual-failed-anthropic"))).toBe(false);
    // CAS-CF-002: the openai lane failing must not deny the anthropic lane its
    // own attempt — both engine invocations should have happened, and the
    // failed result should carry a session for each lane, not just the one
    // that happened to fail first.
    expect(engine.prompts).toHaveLength(2);
    if (!result.ok && result.state === "failed" && "lanes" in result) {
      expect(result.sessions).toHaveLength(2);
      const anthropicLane = result.lanes.find((lane: DualLaneRunLane) => lane.id === "anthropic");
      expect(anthropicLane?.state).toBe("completed");
      const saved = result.sessions.find(session => session.role === "anthropicImplementer")?.patchPath;
      expect(saved).toBeTruthy();
      expect(fs.readFileSync(saved!, "utf8")).toContain("anthropic.txt");
    }
    runtime.close();
  });

  it("keeps dual-lane artifacts isolated by task and coordinator", async () => {
    const { OrchestrationStore, writeDualLanePromptArtifact } = await loadModules();
    const store = OrchestrationStore.open(":memory:");

    const first = writeDualLanePromptArtifact("shared-task", "coord-a", "prompt A", store, {
      now: () => new Date("2026-06-25T12:00:00.000Z"),
    });
    const second = writeDualLanePromptArtifact("shared-task", "coord-b", "prompt B", store);
    fs.utimesSync(first.path, new Date("2020-01-01T00:00:00.000Z"), new Date("2020-01-01T00:00:00.000Z"));

    expect(first.artifactId).toBe("shared-task:coord-a:prompt:base");
    expect(first.createdAt).toBe("2026-06-25T12:00:00.000Z");
    expect(second.artifactId).toBe("shared-task:coord-b:prompt:base");
    expect(first.path).not.toBe(second.path);
    expect(store.listArtifactRecords("shared-task", "prompt", "coord-a")).toMatchObject([{ coordinatorId: "coord-a", path: first.path }]);
    expect(store.listArtifactRecords("shared-task", "prompt", "coord-b")).toMatchObject([{ coordinatorId: "coord-b", path: second.path }]);
    store.close();
  });
});

async function loadModules() {
  const [runtime, runMode, dualLane, state, registry, telemetry, artifacts, store] = await Promise.all([
    import("../runtime.js"),
    import("../run-mode.js"),
    import("../dual-lane.js"),
    import("../dual-lane-state.js"),
    import("../../sessions/registry.js"),
    import("../telemetry.js"),
    import("../artifacts.js"),
    import("../store.js"),
  ]);
  registry.initDb();
  return {
    OrchestrationRuntime: runtime.OrchestrationRuntime,
    applyDualLaneWinner: artifacts.applyDualLaneWinner,
    runOrchestrationTask: runMode.runOrchestrationTask,
    selectDualLaneWinner: dualLane.selectDualLaneWinner,
    readDualLaneManifest: state.readDualLaneManifest,
    readOrchestrationTelemetry: telemetry.readOrchestrationTelemetry,
    ORCHESTRATION_TELEMETRY_LOG: telemetry.ORCHESTRATION_TELEMETRY_LOG,
    OrchestrationStore: store.OrchestrationStore,
    writeDualLanePromptArtifact: artifacts.writeDualLanePromptArtifact,
  };
}

class LaneWritingEngine implements Engine {
  name = "mock";
  prompts: string[] = [];

  constructor(private readonly opts: { failLane?: "openai" | "anthropic"; content?: Buffer } = {}) {}

  run = vi.fn(async (opts: EngineRunOpts): Promise<EngineResult> => {
    this.prompts.push(opts.prompt);
    const lane = opts.cwd.includes("-openai") ? "openai" : "anthropic";
    if (this.opts.failLane === lane) throw new Error(`${lane} forced failure`);
    fs.writeFileSync(path.join(opts.cwd, `${lane}.txt`), this.opts.content ?? `${opts.prompt}\n`);
    opts.onStream?.({ type: "text", content: `${lane} complete` });
    return { sessionId: opts.sessionId ?? `${lane}-session`, result: `${lane} complete` };
  });
}

function makeContext(runtime: unknown, engine: Engine): ApiContext {
  const cfg = cuttlefishConfig();
  return {
    config: cfg,
    getConfig: () => cfg,
    startTime: Date.now(),
    emit: vi.fn(),
    connectors: new Map(),
    sessionManager: {
      getEngine: (name: string) => name === "mock" ? engine : undefined,
      getEngines: () => new Map([["mock", engine]]),
      getQueue: () => ({
        enqueue: async (_key: string, run: () => Promise<void>) => run(),
        getTransportState: (_key: string, status: string) => status,
        getPendingCount: () => 0,
      }),
    },
    orchestration: { runtime },
  } as unknown as ApiContext;
}

function worker(overrides: Partial<Worker> & Pick<Worker, "id" | "provider" | "family">): Worker {
  return {
    tier: "frontier",
    capabilities: ["repo_edit", "coding"],
    tools: ["git", "filesystem"],
    maxConcurrentTasks: 1,
    costClass: "low",
    workspacePolicy: "isolated_worktree",
    ...overrides,
  };
}

function dualLaneConfig(opts: { omitAnthropicWorker?: boolean } = {}): OrchestrationConfig {
  const workers = [
    worker({ id: "mockOpenAI", provider: "mock", family: "openai" }),
    ...(opts.omitAnthropicWorker ? [] : [worker({ id: "mockAnthropic", provider: "mock", family: "anthropic" })]),
  ];
  return {
    workers,
    roles: [
      { id: "openaiImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"], allowedFamilies: ["openai"] },
      { id: "anthropicImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"], allowedFamilies: ["anthropic"] },
    ],
    coordinatorTemplates: [],
    quotas: { providers: {}, families: {} },
  };
}

function cuttlefishConfig(): CuttlefishConfig {
  return {
    gateway: { port: 8888, host: "127.0.0.1" },
    engines: {
      default: "claude",
      claude: { bin: "claude", model: "opus" },
      codex: { bin: "codex", model: "gpt" },
    },
    connectors: {},
    logging: { file: false, stdout: false, level: "error" },
    orchestration: { enabled: true },
  } as CuttlefishConfig;
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test User"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  git(["add", "README.md"], dir);
  git(["commit", "-m", "initial"], dir);
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

it("archives and removes the losing lane on direct apply and prevents repeated application", async () => {
  const { OrchestrationRuntime, runOrchestrationTask, applyDualLaneWinner, readDualLaneManifest } = await loadModules();
  const repo = path.join(tmpHome, "direct");
  initGitRepo(repo);
  const runtime = new OrchestrationRuntime({ config: dualLaneConfig(), dbPath: ":memory:", startReaper: false,
    worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 4 });
  const task = { taskId: "direct", coordinatorId: "owner", mode: "dual_lane" as const, cwd: repo, prompt: "implement" };
  const run = await runOrchestrationTask({ context: makeContext(runtime, new LaneWritingEngine()), mode: "dual_lane", task });
  expect(run.state).toBe("selection_required");
  const apply = () => applyDualLaneWinner({ ...task, winnerLane: "openai", store: runtime.getStore() });
  const first = apply();
  expect(first.ok).toBe(true);
  const manifest = readDualLaneManifest(task.taskId, task.coordinatorId)!;
  const loser = manifest.lanes.find(l => l.id === "anthropic")!;
  expect(manifest).toMatchObject({ state: "selected", cleanupPending: false, pendingApply: null,
    appliedAttemptId: expect.any(String), archivedLane: "anthropic" });
  expect(fs.existsSync(loser.worktree.path)).toBe(false);
  expect(fs.readFileSync(loser.archive!.diffPath, "utf8")).toContain("anthropic.txt");
  expect(apply()).toMatchObject({ ok: false, reason: "invalid_state" });
  runtime.close();
});

it("applies and archives non-UTF-8 lane work without changing its bytes", async () => {
  const { OrchestrationRuntime, runOrchestrationTask, applyDualLaneWinner, readDualLaneManifest } = await loadModules();
  const repo = path.join(tmpHome, "legacy");
  initGitRepo(repo);
  const content = Buffer.from("caf\xe9\n", "latin1");
  const runtime = new OrchestrationRuntime({ config: dualLaneConfig(), dbPath: ":memory:", startReaper: false,
    worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 4 });
  const task = { taskId: "legacy", coordinatorId: "owner", mode: "dual_lane" as const, cwd: repo, prompt: "implement" };
  const run = await runOrchestrationTask({ context: makeContext(runtime, new LaneWritingEngine({ content })), mode: "dual_lane", task });
  expect(run.state).toBe("selection_required");

  expect(applyDualLaneWinner({ ...task, winnerLane: "openai", store: runtime.getStore() }).ok).toBe(true);
  expect(fs.readFileSync(path.join(repo, "openai.txt"))).toEqual(content);

  // The archive is the only remaining copy of the losing lane.
  const loser = readDualLaneManifest(task.taskId, task.coordinatorId)!.lanes.find(l => l.id === "anthropic")!;
  expect(fs.existsSync(loser.worktree.path)).toBe(false);
  execFileSync("git", ["apply", loser.archive!.diffPath], { cwd: repo });
  expect(fs.readFileSync(path.join(repo, "anthropic.txt"))).toEqual(content);
  runtime.close();
});
