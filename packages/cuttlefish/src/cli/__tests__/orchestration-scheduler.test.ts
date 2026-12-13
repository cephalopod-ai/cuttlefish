import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { summarizeOrchestrationTelemetry } from "../../orchestration/telemetry.js";
import { measureTasks } from "../../orchestration/contracts/task-metrics.js";
import { formatTelemetrySummary } from "../orchestration-stats.js";
import { loadOrchestrationConfig } from "../../orchestration/config.js";
import { PersistentMatrixScheduler } from "../../orchestration/persistent-scheduler.js";
import {
  runLeasesList,
  runQueueList,
  runSchedulerAllocate,
  runSchedulerPlan,
  runSchedulerSimulate,
  runSchedulerStats,
  runWorkersList,
} from "../orchestration.js";

let tmpDir: string;
let dbPath: string;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-orchestration-cli-"));
  dbPath = path.join(tmpDir, "orchestration.db");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  writeConfig(tmpDir);
});

afterEach(() => {
  logSpy.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("orchestration CLI dry-run commands", () => {
  it("lists workers from an explicit config directory", async () => {
    await runWorkersList({ configDir: tmpDir, json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.workers.map((worker: { id: string }) => worker.id)).toEqual(["codexSenior", "haikuReviewer", "localQa"]);
  });

  it("dry-runs a scheduler allocation without calling providers", async () => {
    const taskFile = path.join(tmpDir, "task.yaml");
    fs.writeFileSync(taskFile, [
      "taskId: task-cli",
      "coordinatorId: coord-cli",
      "coordinatorTemplate: standardImplementation",
    ].join("\n"));

    await runSchedulerAllocate(taskFile, { configDir: tmpDir, dryRun: true, json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.ok).toBe(true);
    expect(output.allocation.leases.map((lease: { role: string; workerId: string }) => [lease.role, lease.workerId])).toEqual([
      ["seniorImplementer", "codexSenior"],
      ["independentReviewer", "haikuReviewer"],
      ["qaGate", "localQa"],
    ]);
  });

  it("requires --dry-run for allocate", async () => {
    const taskFile = path.join(tmpDir, "task.yaml");
    fs.writeFileSync(taskFile, [
      "taskId: task-cli",
      "coordinatorId: coord-cli",
      "coordinatorTemplate: standardImplementation",
    ].join("\n"));

    await expect(runSchedulerAllocate(taskFile, { configDir: tmpDir })).rejects.toThrow("--dry-run");
  });

  it("plans from a coordinator template without requiring --dry-run", async () => {
    const taskFile = path.join(tmpDir, "plan.yaml");
    fs.writeFileSync(taskFile, [
      "taskId: task-plan",
      "coordinatorId: coord-plan",
      "coordinatorTemplate: standardImplementation",
      "mode: single_worker_with_review",
    ].join("\n"));

    await runSchedulerPlan(taskFile, { configDir: tmpDir, json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.mode).toBe("single_worker_with_review");
    expect(output.request.requiredRoles).toEqual(["seniorImplementer", "independentReviewer"]);
    expect(output.summary.state).toBe("allocated");
  });

  it("lists leases and blocked queue items from an explicit orchestration db", async () => {
    const config = loadOrchestrationConfig(tmpDir);
    const scheduler = PersistentMatrixScheduler.open(config, { dbPath });
    scheduler.requestAllocation({
      taskId: "task-one",
      coordinatorId: "coord-one",
      requiredRoles: ["seniorImplementer"],
      optionalRoles: [],
      priority: "normal",
      leaseDurationMs: 60_000,
    });
    scheduler.requestAllocation({
      taskId: "task-two",
      coordinatorId: "coord-two",
      requiredRoles: ["seniorImplementer"],
      optionalRoles: [],
      priority: "high",
      leaseDurationMs: 60_000,
    });
    scheduler.close();

    const before = fs.readFileSync(dbPath);
    await runLeasesList({ configDir: tmpDir, dbPath, json: true });
    await runQueueList({ configDir: tmpDir, dbPath, json: true });
    const taskFile = path.join(tmpDir, "observe-plan.json");
    fs.writeFileSync(taskFile, JSON.stringify({ taskId: "observe", coordinatorId: "observe", coordinatorTemplate: "standardImplementation" }));
    await runSchedulerPlan(taskFile, { configDir: tmpDir, dbPath, json: true });
    expect(fs.readFileSync(dbPath)).toEqual(before);

    const leases = JSON.parse(String(logSpy.mock.calls[0][0]));
    const queue = JSON.parse(String(logSpy.mock.calls[1][0]));
    expect(leases.leases.map((lease: { taskId: string }) => lease.taskId)).toContain("task-one");
    expect(queue.queue).toMatchObject([{ taskId: "task-two", missingRoles: ["seniorImplementer"] }]);
  });

  it("observes a live WAL lease without advancing boot generation or expiring it", async () => {
    const config = loadOrchestrationConfig(tmpDir);
    const scheduler = PersistentMatrixScheduler.open(config, { dbPath });
    try {
      scheduler.requestAllocation({
        taskId: "wal-task", coordinatorId: "wal-coordinator", requiredRoles: ["seniorImplementer"],
        optionalRoles: [], priority: "normal", leaseDurationMs: 60_000,
      });
      const before = fs.readFileSync(`${dbPath}-wal`);
      await runLeasesList({ configDir: tmpDir, dbPath, json: true });
      const output = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(output.leases).toMatchObject([{ taskId: "wal-task", state: "running" }]);
      expect(fs.readFileSync(`${dbPath}-wal`)).toEqual(before);
    } finally {
      scheduler.close();
    }
  });

  it("refuses corrupt observation without quarantining or replacing the database", async () => {
    fs.writeFileSync(dbPath, "not a sqlite database");
    const before = fs.readdirSync(tmpDir).sort();
    await expect(runLeasesList({ configDir: tmpDir, dbPath, json: true })).rejects.toThrow();
    expect(fs.readFileSync(dbPath, "utf8")).toBe("not a sqlite database");
    expect(fs.readdirSync(tmpDir).sort()).toEqual(before);
  });

  it("refuses a newer schema without rewriting its version", async () => {
    const scheduler = PersistentMatrixScheduler.open(loadOrchestrationConfig(tmpDir), { dbPath });
    scheduler.close();
    const db = new Database(dbPath);
    db.prepare("UPDATE meta SET value = '99999' WHERE key = 'schema_version'").run();
    db.close();
    const before = fs.readFileSync(dbPath);
    await expect(runQueueList({ configDir: tmpDir, dbPath, json: true })).rejects.toThrow("newer than this binary");
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it("simulates blocked and resumed allocation steps", async () => {
    const scenarioFile = path.join(tmpDir, "scenario.yaml");
    fs.writeFileSync(scenarioFile, [
      "name: cli scenario",
      "steps:",
      "  - allocate:",
      "      taskId: task-one",
      "      coordinatorId: coord-one",
      "      requiredRoles: [seniorImplementer]",
      "  - allocate:",
      "      taskId: task-two",
      "      coordinatorId: coord-two",
      "      requiredRoles: [seniorImplementer]",
      "  - release:",
      "      taskId: task-one",
      "      role: seniorImplementer",
      "  - expire:",
      "      now: '2026-06-23T12:00:00.000Z'",
    ].join("\n"));

    await runSchedulerSimulate(scenarioFile, { configDir: tmpDir, json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.steps[1].result.ok).toBe(false);
    expect(output.steps[3].result.retried[0].allocation.taskId).toBe("task-two");
  });

  it("summarizes orchestration telemetry from an explicit JSONL path", async () => {
    const telemetryPath = path.join(tmpDir, "telemetry.jsonl");
    fs.writeFileSync(telemetryPath, [
      JSON.stringify(telemetryRecord({ provider: "openai", family: "openai", role: "seniorImplementer", worker_id: "codexSenior" })),
      JSON.stringify(telemetryRecord({ provider: "anthropic", family: "anthropic", role: "independentReviewer", worker_id: "haikuReviewer", disposition: "failed" })),
      "{corrupt",
      "",
    ].join("\n"));

    await runSchedulerStats({ path: telemetryPath, json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output.skippedLines).toBe(1);
    expect(output.totals.count).toBe(2);
    expect(output.byProvider.openai.count).toBe(1);
    expect(output.byRole.independentReviewer.dispositions.failed).toBe(1);
  });

  it("distinguishes first-pass from conditional success even without retained role turns", () => {
    const summary = summarizeOrchestrationTelemetry({ records: [], skippedLines: 0 });
    const cutoff = "2026-11-01T00:00:00.000Z";
    summary.tasks = measureTasks({
      page: { cutoff, offset: 0, limit: 100, nextOffset: 100, partial: true, budgetLimited: true },
      tasks: Array.from({ length: 100 }, (_, i) => ({
        admittedAt: 0, truncated: false, revisions: [{
          started: true, submitted: i < 60, status: i < 45 ? "passed" : "failed",
          blocked: false, cancelled: false, pendingSelection: false, selected: false, missing: false, expired: i === 65,
          candidatePatches: 0, candidateVerified: 0, candidateConclusive: 0, reviewerFindings: null,
          patchAt: null, verifiedAt: null, validationMs: null, turns: [],
        }],
      })),
    }, []);
    const text = formatTelemetrySummary(summary);
    expect(text).toContain("Submission 60% (60/100)");
    expect(text).toContain("First-pass resolution 45% (45/100)");
    expect(text).toContain("First-submission success 75% (45/60)");
    expect(text).toContain("Expired evidence 1");
    expect(text).toContain("evidence budget exhausted");
    expect(text).toContain(`--cutoff ${cutoff} --offset 100 --limit 100`);
    expect(text).toContain("Cost per verified task unknown");
    expect(text).toContain("Reviewer findings unknown");
  });

  it("reports observed usage separately from estimates and declines filters on a custom log", async () => {
    const file = path.join(tmpDir, "stats.jsonl");
    fs.writeFileSync(file, JSON.stringify(telemetryRecord({ cost: null, estimated_cost: 0.5, cached_input_tokens: 0, context_tokens: 95 })));
    await expect(runSchedulerStats({ path: file, limit: "10" })).rejects.toThrow("default telemetry log");
    await expect(runSchedulerStats({ limit: "0" })).rejects.toThrow("limit");
    await runSchedulerStats({ path: file });
    const text = String(logSpy.mock.calls[0][0]);
    expect(text).toContain("Task outcomes unavailable");
    expect(text).toContain("Reported cost unknown · Estimated cost $0.5000 (1 sample)");
    expect(text).toContain("Input tokens unknown · Cached input 0 (1 sample)");
    expect(text).toContain("Peak context (tokens) 95");
    expect(text).not.toContain("First-pass resolution");
  });

  it("reports bounded log reads even if the newest record exceeds the entire budget", async () => {
    const file = path.join(tmpDir, "oversize.jsonl");
    fs.writeFileSync(file, JSON.stringify(telemetryRecord({ session_id: "a".repeat(1_000_000) })));
    await runSchedulerStats({ path: file });
    expect(String(logSpy.mock.calls[0][0])).toContain("Role turns in log 0 · truncated");
  });

  it("prints stable empty telemetry stats as text", async () => {
    await runSchedulerStats({ path: path.join(tmpDir, "missing-telemetry.jsonl") });

    expect(String(logSpy.mock.calls[0][0])).toBe("No orchestration telemetry records.");
  });
});

function writeConfig(dir: string): void {
  fs.writeFileSync(path.join(dir, "workers.yaml"), [
    "workers:",
    "  codexSenior:",
    "    provider: openai",
    "    family: openai",
    "    tier: frontier",
    "    capabilities: [repo_edit, coding, validation]",
    "    tools: [git, filesystem, shell]",
    "    maxConcurrentTasks: 1",
    "    costClass: high",
    "    workspacePolicy: isolated_worktree",
    "  haikuReviewer:",
    "    provider: anthropic",
    "    family: anthropic",
    "    tier: small",
    "    capabilities: [code_review]",
    "    tools: [filesystem]",
    "    maxConcurrentTasks: 1",
    "    costClass: low",
    "    workspacePolicy: read_only",
    "  localQa:",
    "    provider: ollama",
    "    family: local",
    "    tier: local",
    "    capabilities: [validation]",
    "    tools: [shell]",
    "    maxConcurrentTasks: 4",
    "    costClass: near_zero",
    "    workspacePolicy: shared",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "roles.yaml"), [
    "roles:",
    "  seniorImplementer:",
    "    requiredCapabilities: [repo_edit, coding]",
    "    requiredTools: [git, filesystem]",
    "    preferredTiers: [frontier]",
    "  independentReviewer:",
    "    requiredCapabilities: [code_review]",
    "    requiredTools: [filesystem]",
    "    familyConstraint: opposite_of_implementer",
    "    preferredCostClasses: [low]",
    "  qaGate:",
    "    requiredCapabilities: [validation]",
    "    requiredTools: [shell]",
    "    preferredCostClasses: [near_zero, low]",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "coordinators.yaml"), [
    "coordinatorTemplates:",
    "  standardImplementation:",
    "    purpose: feature work",
    "    requiredRoles: [seniorImplementer, independentReviewer, qaGate]",
    "    optionalRoles: []",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "quotas.yaml"), [
    "quotas:",
    "  providers: {}",
    "  families: {}",
  ].join("\n"));
}

function telemetryRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: "task-cli",
    coordinator_id: "coord-cli",
    session_id: "session-cli",
    lease_id: "lease-cli",
    worker_id: "codexSenior",
    provider: "openai",
    family: "openai",
    model: null,
    role: "seniorImplementer",
    mode: "single_worker",
    source: "orchestration",
    cost: 0.1,
    latency_ms: 20,
    tokens: 100,
    files_changed: 1,
    tests_added: 0,
    tests_passed: null,
    review_blockers: null,
    human_edits: null,
    regressions: null,
    disposition: "completed",
    timestamp: "2026-06-24T00:00:00.000Z",
    ...overrides,
  };
}
