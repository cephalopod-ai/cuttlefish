import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { ApiContext } from "../../gateway/api.js";
import type { CuttlefishConfig, Engine } from "../../shared/types.js";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import { canonicalizeRunContract } from "../contracts/canonicalize.js";
import { runContractV1Schema } from "../contracts/schema.js";
import { inspectScope } from "../exploration.js";
import { inspectWorkflow, workflowRevision } from "../interop.js";
import type { OrchestrationRuntime } from "../runtime.js";
import type { OrchestrationConfig, Worker } from "../types.js";

const home = withTempCuttlefishHome("cf-phase2-");
const source = (operator: string) => 'export function add(a: number, b: number) { return a ' + operator + ' b; }\n';

function repair(cwd: string) {
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  fs.writeFileSync(path.join(cwd, "math.ts"), source("-"));
  git("add", "math.ts");
  git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const profile = { files: ["math.ts"], category: "unit", baseline: true,
    tests: [{ id: "sum", symbol: "add", args: [1, 2], expected: 3 }] };
  return runContractV1Schema.parse({
    schemaVersion: "1", mode: "single_worker_with_review", taskId: "addition", coordinatorId: "coord", cwd,
    routing: { requiredRoles: ["seniorImplementer", "independentReviewer"] },
    prompt: "Trace callers of add and repair the sum in math.ts", sourceDriftPolicy: "block",
    completionPolicy: "evidence_required", validation: { steps: [{ id: "arithmetic",
      argv: ["profile-v1", "typescript", JSON.stringify(profile)], timeoutMs: 15000, environment: "minimal", network: "require_denied" }] },
    successCriteria: [{ id: "correct", statement: "returns 3", evidence: [{ kind: "validation_step", stepId: "arithmetic" }] }],
    review: { required: true, maxRevisionPasses: 0, independence: "different_family_required", blockingSeverities: ["critical"] },
    humanGates: [{ id: "accept", reason: "Accept the reviewed and validated patch",
      afterStage: "validate", allowedDecisions: ["approve", "reject"] }],
  });
}

function worker(id: string): Worker {
  const reviewer = id === "gamma";
  return { id, provider: id, family: id, modelFamilies: { [id + "-1"]: id }, tier: "frontier",
    capabilities: reviewer ? ["code_review"] : ["repo_edit", "coding"],
    tools: ["git", "filesystem"], maxConcurrentTasks: 1, costClass: "low",
    workspacePolicy: reviewer ? "read_only" : "isolated_worktree" };
}

const scope = { files: ["math.ts"], results: 8, tokens: 1500 };
const config: OrchestrationConfig = {
  workers: ["alpha", "beta", "gamma"].map(worker),
  roles: [
    { id: "seniorImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"], exploration: scope },
    { id: "independentReviewer", requiredCapabilities: ["code_review"], requiredTools: ["filesystem"],
      familyConstraint: "opposite_of_implementer" },
  ],
  coordinatorTemplates: [], quotas: { providers: {}, families: {} },
};

function adapter(name: string, prompts: Map<string, string>, reviews: string[]): Engine {
  return { name, executionCapabilities: { readOnly: true }, async run(opts) {
    prompts.set(name, opts.prompt);
    let result = "Implementation claim";
    if (name === "gamma") {
      const patch = /patch set to ([a-f0-9]{64})/.exec(opts.prompt)?.[1];
      if (!patch || !opts.restrictToJudgeOnly || fs.existsSync(path.join(opts.cwd, "math.ts"))
        || !fs.readFileSync(path.join(opts.cwd, "patch.diff"), "utf8").includes("function add")
        || opts.prompt.includes("Implementation claim")) throw Error("Review isolation failed");
      reviews.push(patch);
      result = JSON.stringify({ patch, verdict: "approve", findings: [] });
    } else {
      fs.writeFileSync(path.join(opts.cwd, "math.ts"), source(name === "alpha" ? "*" : "+"));
    }
    opts.onStream?.({ type: "text", content: result });
    return { sessionId: opts.sessionId ?? "test", model: name + "-1", result, billingRoute: "metered" as const, measuredCost: 0.001, cost: 0.001, durationMs: 123,
      numTurns: 1, tokenUsage: { inputTokens: 100, outputTokens: 20 } };
  } };
}

function context(runtime: OrchestrationRuntime, engines: Map<string, Engine>): ApiContext {
  const cfg = { gateway: { port: 8888, host: "127.0.0.1" },
    engines: { default: "claude", claude: { bin: "mock", model: "alpha-1" }, codex: { bin: "mock", model: "beta-1" } },
    connectors: {}, logging: { file: false, stdout: false, level: "error" }, orchestration: { enabled: true } } as CuttlefishConfig;
  return { config: cfg, getConfig: () => cfg, startTime: Date.now(), emit: vi.fn(), connectors: new Map(),
    sessionManager: { getEngine: (name: string) => engines.get(name), getEngines: () => engines,
      getQueue: () => ({ enqueue: async (_key: string, run: () => Promise<void>) => run(),
        getTransportState: (_key: string, status: string) => status, getPendingCount: () => 0 }) },
    orchestration: { runtime } } as unknown as ApiContext;
}

async function pendingGate(runtime: OrchestrationRuntime) {
  return vi.waitUntil(() => {
    const [row] = runtime.listLiveContinuations();
    if (!row || row.state === "queued") return;
    if (row.state !== "dispatching") throw Error(row.lastError ?? "Expected a pending human gate");
    const data = runtime.getStore().contracts.describe(row);
    if ("gate" in data && data.gate?.state === "pending") {
      return { contractId: row.task.contractId!, evidence: data.gate.evidence, decision: "approve" };
    }
  }, { timeout: 15000, interval: 30 });
}

it("audits a defect, survives interrupted persistence, retries with a new provider and verifies the reviewed repair", async () => {
  const { runOrchestrationTask } = await import("../run-mode.js");
  const { OrchestrationRuntime } = await import("../runtime.js");
  const { checkPatch } = await import("../contracts/checks.js");
  const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
  const { readOrchestrationTelemetry, summarizeOrchestrationTelemetry } = await import("../telemetry.js");
  (await import("../../sessions/registry.js")).initDb();

  const cwd = path.join(home.home(), "repo");
  const task = repair(cwd);
  const bodyHash = canonicalizeRunContract(task);
  const stages = ["audit", "repair", "audit"].map((workflow, i) => ({ id: "stage" + i, workflow,
    target: ["math.ts", "sum", "patch"][i], bodyHash, guidance: [], requested: i === 1 ? ["read", "write"] : ["read"] }));
  const authority = { hostCeiling: ["read", "write"], repositoryCeiling: ["read", "write"] };
  const envelope = { schemaVersion: "1", id: task.taskId, selection: { status: "selected", provenance: "operator", instances: stages }, authority };
  const approvals = stages.map(stage => ({ id: stage.id, workflowId: task.taskId, instanceId: stage.id,
    revision: workflowRevision(stage), effects: stage.requested }));
  const local = { ...authority, approvals };
  expect(inspectWorkflow(envelope, { ...local, planOnly: true }).instances[1].effective).toEqual(["read"]);
  const [audit] = inspectScope(cwd, "Audit add callers", scope).references;
  expect(audit).toMatchObject({ file: "math.ts", start: 1, symbol: "add", relationship: "declaration" });
  const [defect] = await checkPatch(cwd, "HEAD", Buffer.alloc(0), task.validation!.steps, new AbortController().signal);
  expect(defect).toMatchObject({ status: "failed", testId: "sum", file: audit.file, line: audit.start });
  expect(inspectWorkflow(envelope, local).instances[1].effective).toEqual(["read", "write"]);

  const options = { config, dbPath: path.join(home.home(), "orch.db"), startReaper: false,
    worktreeRoot: path.join(home.home(), "worktrees"), maxWorktrees: 2 };
  const prompts = new Map<string, string>();
  const reviews: string[] = [];
  const engines = new Map(config.workers.map(w => [w.id, adapter(w.id, prompts, reviews)]));
  let runtime = new OrchestrationRuntime(options);
  const db = new Database(options.dbPath);
  const view = () => runtime.getStore().contracts.describe(runtime.listLiveContinuations()[0]);
  try {
    const firstContext = context(runtime, engines);
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", "");
    await expect(runOrchestrationTask({ context: firstContext, task })).rejects.toThrow(/authorization/);
    expect(prompts.size).toBe(0);
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", bodyHash);
    const spare = runtime.createHold({ managerName: "operator", workerIds: ["beta"], ttlMs: 60000 });

    // Interrupt persistence between the committed failure receipt and live continuation update.
    db.exec(`CREATE TRIGGER interrupted BEFORE UPDATE OF state ON live_run_continuations
      WHEN NEW.state='failed' BEGIN SELECT RAISE(ABORT, 'interrupted persistence'); END`);
    const first = runOrchestrationTask({ context: firstContext, task }).catch((e: unknown) => e);

    expect(await first).toMatchObject({ message: expect.stringContaining("interrupted persistence") });
    expect(view()).toMatchObject({ state: "dispatching", verification: { status: "failed", patch: reviews[0],
      checks: [{ status: "failed", testId: "sum" }] } });
    expect(db.prepare("SELECT 1 FROM run_gate_decisions").get()).toBeUndefined();
    const original = db.prepare("SELECT contract_id contractId,content_sha256 evidence FROM run_evidence WHERE stage_id LIKE '%/validate'").get() as
      { contractId: string; evidence: string };
    db.exec("DROP TRIGGER interrupted");
    runtime.close();

    runtime = new OrchestrationRuntime(options);
    expect(view()).toMatchObject({ state: "failed", verification: { revision: 1, status: "failed" } });
    runtime.createHold({ managerName: "operator", workerIds: ["alpha"], reason: "interrupted", ttlMs: 60000 });
    runtime.cancelHold(spare.holdId);
    bindOrchestrationRuntimeHandlers(runtime, context(runtime, engines));
    expect(await runtime.retryFailedLiveContinuation(task.taskId, task.coordinatorId)).toMatchObject({ ok: true });
    const revised = await pendingGate(runtime);
    expect(revised.contractId).not.toBe(original.contractId);
    expect(reviews).toHaveLength(2);
    expect(reviews[1]).not.toBe(reviews[0]);
    expect(runtime.getStore().contracts.decide({ ...revised, evidence: original.evidence })).toBe(false);
    expect(view().verification).toMatchObject({ status: "incomplete", checks: [{ status: "passed" }] });
    for (const key of ["review", "validate"]) {
      const stage = revised.contractId + "/" + key;
      db.prepare("UPDATE run_evidence SET superseded_at='expired' WHERE stage_id=?").run(stage);
      expect(runtime.getStore().contracts.decide(revised)).toBe(false);
      db.prepare("UPDATE run_evidence SET superseded_at=NULL WHERE stage_id=?").run(stage);
    }
    expect(runtime.getStore().contracts.decide(revised)).toBe(true);
    await vi.waitUntil(() => view().state !== "dispatching", { timeout: 25000, interval: 50 });
    expect(view()).toMatchObject({ state: "completed", human: "approve", verification: { status: "passed" } });
    const lines = prompts.get("beta")!.split("\n");
    const handoff = JSON.parse(lines.find(line => line.startsWith('{"schemaVersion"'))!);
    expect(handoff).toMatchObject({ revision: 2, observed: { verified: [], unresolved: [], historicalFailures: [{
      operation: "arithmetic", patch: reviews[0], testId: "sum", count: 1, diagnostic: "Expected value mismatch",
      file: "math.ts", line: 1, fileHash: createHash("sha256").update(source("*")).digest("hex"),
    }] } });
    // The prior failure belongs to the retained patch. Exploration must use fresh bytes.
    const hint = JSON.parse(lines.find(line => line.startsWith('{"references"'))!);
    expect(hint.references).toMatchObject([{ file: "math.ts", revision: audit.revision, relationship: "declaration" }]);
    expect(prompts.get("beta")).not.toContain("Implementation claim");
    runtime.close();

    runtime = new OrchestrationRuntime(options);
    expect(view()).toMatchObject({ state: "completed", human: "approve", verification: { revision: 2, status: "passed",
      patch: reviews[1], checks: [{ status: "passed", comparison: "resolved", tests: { executed: 1 } }] } });
    const read = readOrchestrationTelemetry();
    expect(read.records.map(r => [r.provider, r.resolved_model, r.tokens])).toEqual([
      ["alpha", "alpha-1", 120], ["gamma", "gamma-1", 120], ["beta", "beta-1", 120], ["gamma", "gamma-1", 120],
    ]);
    const { tasks } = summarizeOrchestrationTelemetry(read, runtime.getStore().contracts.outcomes());
    expect(tasks).toMatchObject({ eligible: 1, started: 1, submitted: 1, firstResolved: 0, eventualResolved: 1,
      retryProviderChanges: 1, retryProviderComparisons: 2,
      recoveryAttempts: 1, recovered: 1, revisions: 1, patches: 2, conclusive: 2, verified: 1, reworked: 1,
      reviewSamples: 2, joinedTurns: 4, missingTurns: 0, measuredCost: 0.004, humanInterventions: 1 });
    expect(fs.readFileSync(path.join(cwd, "math.ts"), "utf8")).toBe(source("-"));

    db.prepare("DELETE FROM run_evidence WHERE stage_id=?").run(revised.contractId + "/validate");
    expect(view().verification.status).toBe("stale");
  } finally {
    db.close();
    await runtime.prepareForShutdown();
    runtime.close();
    vi.unstubAllEnvs();
  }
}, 75000);

it.each(["alpha", "gamma"])("recovers after the %s adapter child dies mid-turn without duplicate dispatch", async interrupted => {
  const { runOrchestrationTask } = await import("../run-mode.js");
  const { OrchestrationRuntime } = await import("../runtime.js");
  const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
  (await import("../../sessions/registry.js")).initDb();
  const cwd = path.join(home.home(), "repo");
  const task = repair(cwd);
  const options = { config, dbPath: path.join(home.home(), "orch.db"), startReaper: false,
    worktreeRoot: path.join(home.home(), "worktrees"), maxWorktrees: 2 };
  let runtime = new OrchestrationRuntime(options);
  const calls: string[] = [];
  const prompts = new Map<string, string>();
  const reviews: string[] = [];
  const engines = new Map<string, Engine>();
  let stopped = false;
  let exitSignal: NodeJS.Signals | null = null;
  for (const { id } of config.workers) {
    const normal = adapter(id, prompts, reviews);
    engines.set(id, { ...normal, async run(opts) {
      calls.push(id);
      if (id !== interrupted || stopped) return normal.run(opts);
      stopped = true;
      const child = spawn(process.execPath, ["-e", "process.stdout.write('running'); setInterval(() => {}, 5000)"],
        { cwd: opts.cwd, env: {}, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      exitSignal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
        child.once("error", reject);
        child.stdout.once("data", () => child.kill("SIGKILL"));
        child.once("close", (_code, signal) => resolve(signal));
      });
      return { sessionId: opts.sessionId!, result: "", error: "Worker process interrupted" };
    } });
  }
  try {
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(task));
    const hold = runtime.createHold({ managerName: "operator", workerIds: ["beta"], ttlMs: 60000 });
    const first = await runOrchestrationTask({ context: context(runtime, engines), task });
    expect(first.ok).toBe(false);
    expect(exitSignal).toBe("SIGKILL");
    const assignments = [...runtime.getStore().contracts.outcomes().values()];
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({ submitted: interrupted !== "alpha", implementationFailed: interrupted === "alpha",
      turn: { workerId: "alpha" }, revision: 1 });
    const expected = interrupted === "alpha" ? ["alpha"] : ["alpha", "gamma"];
    expect(calls).toEqual(expected);
    const original = runtime.listLiveContinuations()[0];
    expect(runtime.getStore().contracts.describe(original).verification.status).not.toBe("passed");
    runtime.close();
    runtime = new OrchestrationRuntime(options);
    runtime.createHold({ managerName: "operator", workerIds: ["alpha"], ttlMs: 60000 });
    runtime.cancelHold(hold.holdId);
    bindOrchestrationRuntimeHandlers(runtime, context(runtime, engines));
    expect(calls).toEqual(expected);
    expect(await runtime.retryFailedLiveContinuation(task.taskId, task.coordinatorId)).toMatchObject({ ok: true });
    const decision = await pendingGate(runtime);
    expect(decision.contractId).not.toBe(original.task.contractId);
    expect(runtime.getStore().contracts.decide(decision)).toBe(true);
    await vi.waitUntil(() => runtime.listLiveContinuations()[0].state === "completed", { timeout: 15000 });
    expect(calls).toEqual([...expected, "beta", "gamma"]);
    expect(runtime.getStore().contracts.describe(runtime.listLiveContinuations()[0]).verification)
      .toMatchObject({ revision: 2, status: "passed", patch: reviews[0] });
    expect(fs.readFileSync(path.join(cwd, "math.ts"), "utf8")).toBe(source("-"));
  } finally {
    await runtime.prepareForShutdown();
    runtime.close();
    vi.unstubAllEnvs();
  }
}, 45000);
