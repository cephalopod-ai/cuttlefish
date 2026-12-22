import { canonicalizeRunContract } from "../contracts/canonicalize.js";
import { runContractV1Schema } from "../contracts/schema.js";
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

let tmpHome: string;
const testHome = withTempCuttlefishHome("cuttlefish-orch-run-mode-");

// Lets one test force the run-ledger's transitionRun to throw exactly once,
// to exercise the lease-release-on-ledger-failure path in run-mode.ts.
let forceLedgerTransitionFailureOnce = false;

vi.mock("../../run-ledger/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../run-ledger/index.js")>();
  return {
    ...actual,
    getRunLedger: (...args: Parameters<typeof actual.getRunLedger>) => {
      const store = actual.getRunLedger(...args);
      return new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "transitionRun" && forceLedgerTransitionFailureOnce) {
            forceLedgerTransitionFailureOnce = false;
            return () => {
              throw new Error("simulated ledger failure");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    },
  };
});

beforeEach(() => {
  tmpHome = testHome.home();
  forceLedgerTransitionFailureOnce = false;
  vi.resetModules();
});

afterEach(() => {
  forceLedgerTransitionFailureOnce = false;
  vi.resetModules();
});

describe("runOrchestrationTask", () => {
  it.each([41, 42])("verifies the frozen function returning %i independently of worker success", async value => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    // An import-free WebAssembly module exporting answer() -> i32.
    const implementation = Buffer.from("0061736d010000000105016000017f03020100070a0106616e7377657200000a0601040041" + value.toString(16) + "0b", "hex");
    const engine = new RecordingEngine({ implementation });
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    const step = { id: "answer", argv: ["wasm-i32", "implemented.txt", "answer", "42"],
      timeoutMs: 2000, environment: "minimal", network: "require_denied" };
    const task = { schemaVersion: "1", mode: "single_worker", taskId: "answer", coordinatorId: "coord", cwd: repo,
      routing: { requiredRoles: ["seniorImplementer"] }, prompt: "Fix the function", sourceDriftPolicy: "block",
      completionPolicy: "evidence_required", validation: { steps: [step] },
      successCriteria: [{ id: "correct", statement: "returns 42", evidence: [{ kind: "validation_step", stepId: "answer" }] }] };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    try {
      const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task });
      expect(result).toMatchObject({ ok: value === 42, execution: "completed",
        verification: { status: value === 42 ? "passed" : "failed", patch: expect.stringMatching(/^[a-f0-9]{64}$/),
          checks: [{ id: "answer", exit: value === 42 ? 0 : 1 }] } });
      if (!("sessions" in result)) throw Error("Missing worker");
      expect(result.sessions[0].status).toBe("idle");
      execFileSync("git", ["apply", result.sessions[0].patchPath!], { cwd: repo });
      expect(fs.readFileSync(path.join(repo, "implemented.txt"))).toEqual(implementation);
      const [row] = runtime.listLiveContinuations();
      const contracts = runtime.getStore().contracts;
      expect(contracts.outcomes().get(result.sessions[0].sessionId)?.status).toBe(value === 42 ? "passed" : "failed");
      expect(contracts.describe(row).verification.status).toBe(value === 42 ? "passed" : "failed");
      expect(() => contracts.load({ ...row.task, contractId: undefined }, row.mode)).toThrow(/binding/);
      expect(() => contracts.load({ ...row.task, prompt: "changed" }, row.mode)).toThrow(/binding/);
      fs.appendFileSync(result.sessions[0].patchPath!, "corruption");
      expect(contracts.describe(row).verification.status).toBe("stale");
    } finally {
      vi.unstubAllEnvs();
      runtime.close();
    }
  }, 60_000);

  it.each([false, true])("restores a queued contract after restart, untracked drift=%s", async drift => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "seed"), "dirty");
    const task = checkedFileTask(repo);
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    const options = { config: reviewWorktreeConfig(), dbPath: path.join(tmpHome, "queue.db"), startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 };
    const engine = new RecordingEngine();
    let runtime = new OrchestrationRuntime(options);
    try {
      const busy = runtime.requestAllocation({ taskId: "busy", coordinatorId: "coord",
        requiredRoles: ["seniorImplementer"], optionalRoles: [], priority: "normal", leaseDurationMs: 60_000 });
      if (!busy.ok) throw Error("Expected busy worker");
      const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task });
      expect(result.state).toBe("blocked_resource");
      const id = runtime.listLiveContinuations()[0].task.contractId;
      expect(id).toBeTruthy();
      runtime.close();
      if (drift) fs.writeFileSync(path.join(repo, "seed"), "changed");
      runtime = new OrchestrationRuntime(options);
      bindOrchestrationRuntimeHandlers(runtime, makeContext(runtime, engine));
      runtime.releaseLease(busy.allocation.leases[0].leaseId, "coord");
      await waitFor(() => ["failed","completed"].includes(runtime.listLiveContinuations()[0].state), 12000);
      const [row] = runtime.listLiveContinuations();
      expect(row.task.contractId).toBe(id);
      expect(row.state, row.lastError).toBe(drift ? "failed" : "completed");
      expect(engine.run).toHaveBeenCalledTimes(drift ? 0 : 1);
      expect(runtime.getStore().contracts.describe(row).verification.status).toBe(drift ? "incomplete" : "passed");
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it("retains the only edited copy when artifact export fails", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = checkedFileTask(repo);
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    const engine = new RecordingEngine();
    const save = vi.spyOn(await import("../artifacts.js"), "saveImplementationPatch")
      .mockImplementationOnce(() => { throw Error("fixture disk full"); });
    try {
      vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
      await expect(runOrchestrationTask({ context: makeContext(runtime, engine), task })).rejects.toThrow(/Retained.*disk full/);
      runtime.reapWorktrees();
      expect(fs.readFileSync(path.join(engine.cwds[0], "implemented.txt"), "utf8")).toBe("implemented\n");
      expect(runtime.getStore().contracts.describe(runtime.listLiveContinuations()[0]).verification.status).toBe("incomplete");
    } finally { save.mockRestore(); vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it("retries the same task with fresh evidence and rejects a replayed failing receipt", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
    const Database = (await import("better-sqlite3")).default;
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = checkedFileTask(repo);
    const dbPath = path.join(tmpHome, "retry.db");
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath, startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    const db = new Database(dbPath);
    try {
      await expect(runOrchestrationTask({ context: makeContext(runtime, new RecordingEngine()), task })).rejects.toThrow(/authorization/);
      expect(runtime.listLeases()).toHaveLength(0);
      vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
      const first = await runOrchestrationTask({ context: makeContext(runtime, new RecordingEngine({ implementation: Buffer.from("wrong") })), task });
      expect(first).toMatchObject({ ok: false, verification: { status: "failed" } });
      const oldId = runtime.listLiveContinuations()[0].task.contractId;
      bindOrchestrationRuntimeHandlers(runtime, makeContext(runtime, new RecordingEngine()));
      expect(await runtime.retryFailedLiveContinuation(task.taskId, task.coordinatorId)).toMatchObject({ ok: true });
      await waitFor(() => runtime.listLiveContinuations()[0].state === "completed", 12000);
      const [row] = runtime.listLiveContinuations();
      const describe = () => runtime.getStore().contracts.describe(row).verification;
      expect(row.task.contractId).not.toBe(oldId);
      expect(describe()).toMatchObject({ revision: 2, status: "passed" });
      db.prepare(`UPDATE run_evidence SET (metadata_json,content_sha256)=(SELECT metadata_json,content_sha256
        FROM run_evidence WHERE stage_id=?) WHERE stage_id=?`).run(oldId + "/validate", row.task.contractId + "/validate");
      expect(describe().status).toBe("stale");
      db.prepare("DELETE FROM live_contract_bindings").run();
      expect(describe().status).toBe("stale");
    } finally { db.close(); vi.unstubAllEnvs(); runtime.close(); }
  }, 25000);

  it("withholds verification when a different provider completes an independent review", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { updateSession } = await import("../../sessions/registry.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = { ...checkedFileTask(repo), mode: "single_worker_with_review",
      routing: { requiredRoles: ["seniorImplementer", "independentReviewer"] },
      review: { required: true, maxRevisionPasses: 0, independence: "different_family_required", blockingSeverities: ["critical"] } };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    try {
      const engine = new RecordingEngine({ severity: "low" });
      const context = makeContext(runtime, engine);
      context.emit = (event, payload) => {
        if (event === "session:completed" && engine.reviewerSawPatchDiff) {
          updateSession((payload as { sessionId: string }).sessionId, { engine: "fallback" });
        }
      };
      const result = await runOrchestrationTask({ context, task });
      expect(engine.reviewerSawPatchDiff).toBe(true);
      expect(result).toMatchObject({ ok: false, verification: { status: "incomplete" },
        errorSummary: expect.stringMatching(/provider/i) });
      expect(runtime.getStore().contracts.describe(runtime.listLiveContinuations()[0])).toMatchObject({
        execution: "failed", verification: { status: "incomplete", execution: "failed", reason: "Review execution failed" },
      });
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it.each([
    { severity: "critical" }, { severity: "low" },
    { severity: "critical", file: ".github/workflows/ci.yml" }, { severity: "low", file: ".github/workflows/ci.yml" },
  ])("gates validation on a patch-bound independent review %j", async ({ severity, file }) => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = { ...checkedFileTask(repo), mode: "single_worker_with_review",
      routing: { requiredRoles: ["seniorImplementer", "independentReviewer"] },
      review: { required: true, maxRevisionPasses: 0, independence: "different_family_required", blockingSeverities: ["critical"] } };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    try {
      const engine = new RecordingEngine({ severity, findingFile: file });
      const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task });
      expect(engine.reviewerSawPatchDiff).toBe(true);
      expect(engine.reviewerSawImplementationFile).toBe(false);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: severity === "low",
        verification: { status: severity === "low" ? "passed" : "failed" } });
      if (severity === "critical") expect(result.verification?.checks).toBeUndefined();
      if (file && severity === "critical") expect(result.verification?.reason).toBe("Review blocked");
      if (severity === "low") expect(result.verification?.checks).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 20000);

  it.each(["low", "critical"])("resubmits changed work for exactly one authorized fresh review (%s)", async severity => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = { ...checkedFileTask(repo), mode: "single_worker_with_review",
      routing: { requiredRoles: ["seniorImplementer", "independentReviewer"] },
      review: { required: true, automaticRevisions: true, maxRevisionPasses: 1,
        independence: "different_family_required", blockingSeverities: ["critical"] } };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    const dbPath = path.join(tmpHome, "revision.db");
    const config = reviewWorktreeConfig();
    // Both implementers can edit isolated worktrees. The read-only reviewer
    // must remain eligible only for the independent review role on retry.
    config.workers[1].capabilities = ["code_review"];
    config.workers.push({ ...config.workers[0], id: "replacement" });
    const runtime = new OrchestrationRuntime({ config, dbPath, startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    try {
      const first = new RecordingEngine({ severity: "critical", implementation: Buffer.from("wrong") });
      const hold = runtime.createHold({ managerName: "operator", workerIds: ["replacement"], ttlMs: 60000 });
      const run = first.run.getMockImplementation()!;
      first.run.mockImplementation(async opts => {
        const response = await run(opts);
        if (opts.prompt.includes("Review-only pass")) {
          runtime.createHold({ managerName: "operator", workerIds: ["mockImplementer"], ttlMs: 60000 });
          runtime.cancelHold(hold.holdId);
        }
        return response;
      });
      const second = new RecordingEngine({ severity });
      bindOrchestrationRuntimeHandlers(runtime, makeContext(runtime, second));
      const result = await runOrchestrationTask({ context: makeContext(runtime, first), task });
      expect(result).toMatchObject({ ok: false, verification: { failedStage: "review", reason: "Review blocked" } });
      await waitFor(() => !runtime.hasActiveWork(), 15000);
      expect(second.prompts).toHaveLength(2);
      expect(second.priorContents).toBe("wrong");
      const attempts = [...runtime.getStore().contracts.outcomes().values()].sort((a, b) => a.revision - b.revision);
      expect(attempts.map(a => a.turn?.workerId)).toEqual(["mockImplementer", "replacement"]);
      expect(second.prompts[0]).toContain("Revise the existing changes");
      expect(second.prompts[0]).toContain("BEGIN UNTRUSTED MESSAGE");
      expect(second.prompts[0]).toContain("Incorrect output in implemented.txt");
      expect(second.prompts[1]).toContain("every prior finding");
      expect(second.prompts[1]).not.toMatch(/Revise the existing changes|mock complete/);
      expect(second.prompts[1]).not.toEqual(first.prompts[1]);
      const row = runtime.listLiveContinuations()[0];
      expect(row.retryCount).toBe(1);
      expect(runtime.getStore().contracts.describe(row).verification).toMatchObject({
        revision: 2, status: severity === "low" ? "passed" : "failed" });
      const Database = (await import("better-sqlite3")).default;
      const db = new Database(dbPath);
      try {
        const contracts = runtime.getStore().contracts;
        const previous = db.prepare("SELECT evidence_id,metadata_json FROM run_evidence WHERE kind='workspace_diff' AND contract_id<>?")
          .get(row.task.contractId) as { evidence_id: string; metadata_json: string };
        const file = JSON.parse(previous.metadata_json).path;
        const original = fs.readFileSync(file);
        const { readVerification } = await import("../contracts/verification.js");
        const bound = contracts.load(row.task, row.mode)!;
        const current = db.prepare("SELECT metadata_json FROM run_evidence WHERE kind='workspace_diff' AND contract_id=?")
          .pluck().get(bound.id) as string;
        const budget = { remaining: fs.statSync(JSON.parse(current).path).size, exhausted: false };
        expect(readVerification(db, bound, budget).status).toBe("stale");
        expect(budget.exhausted).toBe(true);
        const expectStale = () => {
          expect(contracts.describe(row).verification.status).toBe("stale");
          expect([...contracts.outcomes().values()].map(a => a.status)).toEqual(["stale", "stale"]);
        };
        fs.appendFileSync(file, "changed");
        expectStale();
        fs.writeFileSync(file, original);
        const expire = db.prepare("UPDATE run_evidence SET retention_expires_at=? WHERE evidence_id=?");
        expire.run("2001-01-01T00:00:00Z", previous.evidence_id);
        expectStale();
        expire.run(null, previous.evidence_id);
        expect(contracts.describe(row).verification.status).toBe(severity === "low" ? "passed" : "failed");
        db.prepare("DELETE FROM run_evidence WHERE stage_id LIKE '%/review' AND contract_id<>?").run(row.task.contractId);
        expect(runtime.getStore().contracts.describe(row).verification.status).toBe("stale");
      } finally { db.close(); }
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 30000);

  it("requires every earlier rejection when replaying a repair after two revisions", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { bindOrchestrationRuntimeHandlers } = await import("../../gateway/server/orchestration.js");
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const task = { ...checkedFileTask(repo), mode: "single_worker_with_review",
      routing: { requiredRoles: ["seniorImplementer", "independentReviewer"] },
      review: { required: true, automaticRevisions: true, maxRevisionPasses: 2,
        independence: "different_family_required", blockingSeverities: ["critical"] } };
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(task)));
    const dbPath = path.join(tmpHome, "chain.db");
    const config = reviewWorktreeConfig();
    config.workers[1].capabilities = ["code_review"];
    const runtime = new OrchestrationRuntime({ config, dbPath, startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    try {
      const first = new RecordingEngine({ severity: "critical", implementation: Buffer.from("wrong") });
      const second = new RecordingEngine({ severity: "critical", implementation: Buffer.from("still wrong") });
      const repair = new RecordingEngine({ severity: "low" });
      repair.run.mockImplementationOnce(second.run).mockImplementationOnce(second.run);
      bindOrchestrationRuntimeHandlers(runtime, makeContext(runtime, repair));
      await runOrchestrationTask({ context: makeContext(runtime, first), task });
      await waitFor(() => !runtime.hasActiveWork(), 15000);
      const row = runtime.listLiveContinuations()[0];
      const store = runtime.getStore().contracts;
      expect(store.describe(row).verification).toMatchObject({ revision: 3, status: "passed" });
      const Database = (await import("better-sqlite3")).default;
      const db = new Database(dbPath);
      try {
        const expire = db.prepare(`UPDATE run_evidence SET retention_expires_at=? WHERE kind='parsed_review'
          AND contract_id=(SELECT contract_id FROM run_contracts WHERE revision=1)`);
        expect(expire.run("2001-01-01T00:00:00Z").changes).toBe(1);
        expect(store.describe(row).verification.status).toBe("stale");
        const attempts = [...store.outcomes().values()].sort((a, b) => a.revision - b.revision);
        expect(attempts.map(a => a.status)).toEqual(["incomplete", "stale", "stale"]);
        expire.run(null);
        expect(store.describe(row).verification.status).toBe("passed");
      } finally { db.close(); }
    } finally { vi.unstubAllEnvs(); runtime.close(); }
  }, 30000);

  it.each(["approve", "reject", "defer", "revise", "shutdown", "lost evidence", "with checks"])("binds a human decision to one pending patch, %s", async choice => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const dbPath = path.join(tmpHome, "gate.db");
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath, startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });
    const task = { schemaVersion: "1", mode: "single_worker", taskId: "human", coordinatorId: "coord", cwd: repo,
      routing: { requiredRoles: ["seniorImplementer"] }, prompt: "Implement", sourceDriftPolicy: "block",
      completionPolicy: "human_acceptance", humanGates: [{ id: "accept", reason: "review", afterStage: "implement", allowedDecisions: ["approve", "defer", "reject", "revise"] }] };
    const gated = choice === "with checks" ? { ...checkedFileTask(repo), humanGates: task.humanGates } : task;
    vi.stubEnv("CUTTLEFISH_RUN_CONTRACT_SHA256", canonicalizeRunContract(runContractV1Schema.parse(gated)));
    try {
      const pending = runOrchestrationTask({ context: makeContext(runtime, new RecordingEngine()), task: gated });
      const contracts = runtime.getStore().contracts;
      const view = () => {
        const [row] = runtime.listLiveContinuations();
        if (!row) return;
        const data = contracts.describe(row);
        return "gate" in data && data.gate ? { contractId: row.task.contractId, evidence: data.gate.evidence, decision: choice } : undefined;
      };
      await waitFor(() => !!view(), 12000);
      if (choice === "shutdown") {
        const late = { ...view(), decision: "approve" };
        const interrupted = expect(pending).rejects.toThrow(/owner|claim/);
        await runtime.prepareForShutdown();
        expect(contracts.decide(late)).toBe(false);
        await interrupted;
        expect(runtime.listLiveContinuations()[0].state).toBe("failed");
        return;
      }
      if (choice === "lost evidence" || choice === "with checks") {
        const approval = { ...view(), decision: "approve" };
        if (choice === "lost evidence") {
          const Database = (await import("better-sqlite3")).default;
          const db = new Database(dbPath);
          try {
            for (const expiry of ["2000-01-01", "invalid"]) {
              db.prepare("UPDATE run_evidence SET retention_expires_at=?").run(expiry);
              expect.soft(contracts.decide(approval)).toBe(false);
            }
            db.prepare("UPDATE run_evidence SET retention_expires_at=NULL, superseded_by_revision=2").run();
            expect.soft(contracts.decide(approval)).toBe(false);
            db.prepare("UPDATE run_evidence SET superseded_by_revision=NULL, schema_version='2'").run();
            expect.soft(contracts.decide(approval)).toBe(false);
            db.prepare("UPDATE run_evidence SET schema_version='1', retention_expires_at='2099-01-01T00:00:00Z'").run();
            const file = db.prepare("SELECT json_extract(metadata_json,'$.path') FROM run_evidence").pluck().get() as string;
            const original = fs.readFileSync(file);
            fs.appendFileSync(file, "changed");
            expect.soft(contracts.decide(approval)).toBe(false);
            fs.writeFileSync(file, original);
            expect.soft(contracts.decide(approval)).toBe(true);
            db.prepare("DELETE FROM run_evidence").run();
          } finally { db.close(); }
          expect(await pending).toMatchObject({ ok: false, verification: { status: "incomplete" } });
        } else {
          expect(contracts.decide(approval)).toBe(true);
          expect(await pending).toMatchObject({ ok: true, human: "approve", verification: { status: "passed" } });
        }
        return;
      }
      expect(contracts.decide({ ...view(), evidence: "stale" })).toBe(false);
      expect(contracts.decide(view())).toBe(true);
      expect(contracts.decide(view())).toBe(false);
      expect(await pending).toMatchObject({ ok: choice === "approve", human: choice,
        verification: { status: choice === "approve" ? "unverified" : "incomplete" } });
    } finally { runtime.close(); vi.unstubAllEnvs(); }
  }, 20000);

  it("runs five low-risk single-worker tasks and releases every lease", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, getSession } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    for (let i = 0; i < 5; i++) {
      const result = await runOrchestrationTask({
        context: ctx,
        task: {
          taskId: `task-${i}`,
          coordinatorId: `coord-${i}`,
          requiredRoles: ["seniorImplementer"],
          mode: "single_worker",
          prompt: `Implement low-risk task ${i}`,
          leaseDurationMs: 60_000,
        },
      });
      expect(result).toMatchObject({ ok: true, verification: { status: "unverified" } });
      if (!result.ok) return;
      expect(result.sessions[0]).toMatchObject({ role: "seniorImplementer", status: "idle", error: null });
      expect(getSession(result.sessions[0].sessionId)?.transportMeta).toMatchObject({
        orchestrationLease: {
          leaseId: result.sessions[0].leaseId,
          workerId: "mockImplementer",
          mode: "single_worker",
        },
      });
    }

    expect(engine.run).toHaveBeenCalledTimes(5);
    expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    expect(runtime.listQueue()).toEqual([]);
    runtime.close();
  }, 15_000);

  it("releases already-granted leases when the run-ledger write fails before any lease turn starts", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    forceLedgerTransitionFailureOnce = true;
    await expect(
      runOrchestrationTask({
        context: ctx,
        task: {
          taskId: "task-ledger-fail",
          coordinatorId: "coord-ledger-fail",
          requiredRoles: ["seniorImplementer"],
          mode: "single_worker",
          prompt: "Task whose ledger write fails before any lease turn",
        },
      }),
    ).rejects.toThrow("simulated ledger failure");

    expect(engine.run).not.toHaveBeenCalled();
    expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    runtime.close();
  });

  it("chooses registered restricted Codex for review while preserving the interactive work adapter", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const cfg = reviewConfig();
    cfg.workers[1].provider = "codex";
    const runtime = new OrchestrationRuntime({ config: cfg, dbPath: ":memory:", startReaper: false });
    const engine = new RecordingEngine();
    const restricted = new RecordingEngine();
    restricted.name = "codex";
    const pty = new RecordingEngine({ readOnly: false });
    pty.name = "codex";
    // The launch check needs a binary that exists; CI has no codex CLI installed.
    const gateway = cuttlefishConfig();
    gateway.engines.codex = { ...gateway.engines.codex, bin: process.execPath };
    const context = makeContext(runtime, engine, gateway);
    context.ptyViewEngines = { codex: pty } as unknown as ApiContext["ptyViewEngines"];
    context.sessionManager.getEngine = name => name === "codex" ? restricted : engine;
    try {
      const result = await runOrchestrationTask({ context, task: {
        taskId: "capability", coordinatorId: "review", template: "withReview", mode: "single_worker_with_review",
        prompt: "Review restricted adapter", cwd: tmpHome,
      } });
      expect(result.ok).toBe(true);
      expect(pty.run).not.toHaveBeenCalled();
      expect(restricted.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ restrictToJudgeOnly: true }));
    } finally { runtime.close(); }
  }, 30000);

  it("runs implementer and reviewer leases sequentially in review mode", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, getSession } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: reviewConfig(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-review",
        coordinatorId: "coord-review",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        prompt: "Implement and review a small task",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessions.map((session) => session.role)).toEqual(["seniorImplementer", "independentReviewer"]);
    expect(engine.prompts[1]).toContain("Review-only pass");
    expect(engine.run.mock.calls[1][0].restrictToJudgeOnly).toBe(true);
    expect(getSession(result.sessions[1].sessionId)?.executionBoundary).toMatchObject({ origin: "scheduler", requirement: "read_only" });
    expect(result.reviewPolicy.explanations[0]).toMatchObject({
      decision: "opposite_family_selected",
      selectedWorkerId: "mockReviewer",
    });
    expect(runtime.listLeases().map((lease) => lease.state)).toEqual(["released", "released"]);
    runtime.close();
  });

  it.each([
    { template: "withReview" },
    { coordinatorTemplate: "withReview", template: "unknown-template" },
  ])("normalizes the template alias while preserving canonical-key precedence: %j", async (template) => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: reviewConfig(), dbPath: ":memory:", startReaper: false });
    try {
      const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task: {
        taskId: "task-template-alias", coordinatorId: "coord-template-alias",
        ...template, mode: "single_worker_with_review", prompt: "Implement using a template",
      } });
      expect(result.ok).toBe(true);
      expect(engine.run).toHaveBeenCalledTimes(2);
      expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    } finally {
      runtime.close();
    }
  });

  it("releases unstarted roles and finalizes the ledger when the first role returns an error", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { getRunLedger } = await import("../../run-ledger/index.js");
    const engine = new RecordingEngine({ throwOnPromptSubstring: "fail-first-role" });
    const runtime = new OrchestrationRuntime({ config: reviewConfig(), dbPath: ":memory:", startReaper: false });
    try {
      const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task: {
        taskId: "task-first-role-error", coordinatorId: "coord-first-role-error",
        coordinatorTemplate: "withReview", mode: "single_worker_with_review", prompt: "fail-first-role",
      } });
      expect(result).toMatchObject({ ok: false, state: "failed" });
      expect(engine.run).toHaveBeenCalledTimes(1);
      expect(runtime.listLeases()).toHaveLength(2);
      expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
      expect(getRunLedger().listRuns({ engine: "orchestration" }).find((run) => run.title === "task-first-role-error/coord-first-role-error"))
        .toMatchObject({ currentState: "failed" });
    } finally {
      runtime.close();
    }
  });

  it("releases unstarted roles and finalizes thrown session-setup failure", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { getRunLedger } = await import("../../run-ledger/index.js");
    const cfg = reviewConfig();
    cfg.workers[0].provider = "missing-engine";
    const runtime = new OrchestrationRuntime({ config: cfg, dbPath: ":memory:", startReaper: false });
    try {
      await expect(runOrchestrationTask({ context: makeContext(runtime, new RecordingEngine()), task: {
        taskId: "task-first-role-setup", coordinatorId: "coord-first-role-setup",
        coordinatorTemplate: "withReview", mode: "single_worker_with_review", prompt: "Never dispatched",
      } })).rejects.toThrow("engine for worker provider missing-engine is not available");
      expect(runtime.listLeases()).toHaveLength(2);
      expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
      expect(getRunLedger().listRuns({ engine: "orchestration" }).find((run) => run.title === "task-first-role-setup/coord-first-role-setup"))
        .toMatchObject({ currentState: "failed", lastError: "engine for worker provider missing-engine is not available" });
    } finally {
      runtime.close();
    }
  });

  it("includes post-ledger workspace setup in failure cleanup", async () => {
    const { runAllocatedOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const { getRunLedger } = await import("../../run-ledger/index.js");
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    try {
      const allocated = runtime.requestAllocation({
        taskId: "task-workspace-setup", coordinatorId: "coord-workspace-setup", requiredRoles: ["seniorImplementer"],
        optionalRoles: [], priority: "normal", leaseDurationMs: 60_000,
      });
      expect(allocated.ok).toBe(true);
      if (!allocated.ok) return;
      const context = makeContext(runtime, new RecordingEngine());
      context.getConfig = () => { throw new Error("workspace configuration unavailable"); };
      await expect(runAllocatedOrchestrationTask({ context, mode: "single_worker", task: {
        taskId: "task-workspace-setup", coordinatorId: "coord-workspace-setup", prompt: "Never dispatched",
        priority: "normal", leaseDurationMs: 60_000,
      }, allocation: allocated.allocation, reviewPolicy: allocated.reviewPolicy })).rejects.toThrow("workspace configuration unavailable");
      expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
      expect(getRunLedger().listRuns({ engine: "orchestration" }).find((run) => run.title === "task-workspace-setup/coord-workspace-setup"))
        .toMatchObject({ currentState: "failed", lastError: "workspace configuration unavailable" });
    } finally {
      runtime.close();
    }
  });

  it.each(["released", "expired"] as const)("preserves an already-%s lease during failure cleanup", async (state) => {
    const { runAllocatedOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    try {
      const allocated = runtime.requestAllocation({
        taskId: "task-terminal-lease", coordinatorId: "coord-terminal-lease", requiredRoles: ["seniorImplementer"],
        optionalRoles: [], priority: "normal", leaseDurationMs: 60_000,
      });
      expect(allocated.ok).toBe(true);
      if (!allocated.ok) return;
      if (state === "released") runtime.releaseLease(allocated.allocation.leases[0].leaseId);
      else runtime.expireLeases(new Date(Date.now() + 120_000));

      await expect(runAllocatedOrchestrationTask({ context: makeContext(runtime, engine), mode: "single_worker", task: {
        taskId: "task-terminal-lease", coordinatorId: "coord-terminal-lease", prompt: "Never dispatched",
        priority: "normal", leaseDurationMs: 60_000,
      }, allocation: allocated.allocation, reviewPolicy: allocated.reviewPolicy })).rejects.toThrow("is not valid");

      expect(runtime.listLeases()).toMatchObject([{ state }]);
      expect(engine.run).not.toHaveBeenCalled();
    } finally {
      runtime.close();
    }
  });

  it("CUT-EA-009: refuses a protected scheduler review before invoking an incapable adapter", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, getSession } = await loadModules();
    const engine = new RecordingEngine({ readOnly: false });
    const runtime = new OrchestrationRuntime({ config: reviewConfig(), dbPath: ":memory:", startReaper: false });
    const result = await runOrchestrationTask({ context: makeContext(runtime, engine), task: {
      taskId: "task-unsupported-review", coordinatorId: "coord-unsupported-review", coordinatorTemplate: "withReview",
      mode: "single_worker_with_review", prompt: "Implement and perform a protected review",
    } });
    expect(result.ok).toBe(false);
    if (result.ok || result.state !== "failed") return;
    expect(engine.run).toHaveBeenCalledTimes(1);
    const reviewer = getSession(result.sessions[1].sessionId);
    expect(reviewer?.executionBoundary?.requirement).toBe("read_only");
    expect(reviewer?.lastError).toContain("does not support required read-only execution");
    expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    runtime.close();
  });

  it("applies review-only execution controls from a declared role kind, not the role's name (F2)", async () => {
    // `verifier` matches no reviewer predicate by name or capability. Before F2
    // it was silently treated as an ordinary worker and given the implementer's
    // prompt; declaring `kind: ["reviewer"]` must reach the same read-only
    // controls the name "independentReviewer" used to trigger by accident.
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: declaredKindReviewConfig(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-declared-kind",
        coordinatorId: "coord-declared-kind",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        prompt: "Implement and verify a small task",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessions.map((session) => session.role)).toEqual(["seniorImplementer", "verifier"]);
    expect(engine.prompts[1]).toContain("Review-only pass");
    runtime.close();
  });

  it("emits one durable telemetry record for a successful single-worker run", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, readOrchestrationTelemetry, ORCHESTRATION_TELEMETRY_LOG } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-telemetry",
        coordinatorId: "coord-telemetry",
        requiredRoles: ["seniorImplementer"],
        mode: "single_worker",
        prompt: "Implement telemetry-covered task",
      },
    });

    expect(result.ok).toBe(true);
    const read = readOrchestrationTelemetry(ORCHESTRATION_TELEMETRY_LOG);
    expect(read.skippedLines).toBe(0);
    expect(read.records).toHaveLength(1);
    expect(read.records[0]).toMatchObject({
      task_id: "task-telemetry",
      coordinator_id: "coord-telemetry",
      worker_id: "mockImplementer",
      provider: "mock",
      family: "local",
      role: "seniorImplementer",
      mode: "single_worker",
      source: "orchestration",
      cost: null, estimated_cost: 0.001, billing_route: "unknown",
      latency_ms: 123,
      tokens: null, context_tokens: 456,
      disposition: "completed",
    });
    expect(fs.readFileSync(ORCHESTRATION_TELEMETRY_LOG, "utf-8")).not.toContain("Implement telemetry-covered task");
    runtime.close();
  });

  it("blocks live review runs when only same-family reviewers qualify and fallback is disabled", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({ config: sameFamilyReviewConfig(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-same-family-blocked",
        coordinatorId: "coord-same-family-blocked",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        prompt: "Implement and review a same-family-only task",
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok || result.state !== "blocked_resource") return;
    expect(result.queueItem.missingRoles).toEqual(["independentReviewer"]);
    expect(result.reviewPolicy.explanations[0]).toMatchObject({
      decision: "same_family_fallback_forbidden",
      sameFamilyCandidateIds: ["mockReviewer"],
    });
    expect(runtime.listLiveContinuations()).toMatchObject([{ taskId: "task-same-family-blocked", state: "queued" }]);
    expect(engine.run).not.toHaveBeenCalled();
    runtime.close();
  });

  it("blocks before leasing when live headroom rejects every worker", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine();
    const cfg = cuttlefishConfig();
    const runtime = new OrchestrationRuntime({
      config: config(),
      dbPath: ":memory:",
      startReaper: false,
      cuttlefishConfig: cfg,
      headroomFilter: async (workers) => ({
        allowed: [],
        rejected: workers.map((worker) => ({
          worker,
          headroom: { ok: false, provider: worker.provider, reason: "usage_exhausted" },
        })),
      }),
    });
    const ctx = makeContext(runtime, engine, cfg);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-no-headroom",
        coordinatorId: "coord-no-headroom",
        requiredRoles: ["seniorImplementer"],
        mode: "single_worker",
        prompt: "Do not lease an exhausted worker",
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok || result.state !== "blocked_resource") return;
    expect(runtime.listLeases()).toEqual([]);
    expect(runtime.listLiveContinuations()).toMatchObject([{ taskId: "task-no-headroom", state: "queued" }]);
    expect(engine.run).not.toHaveBeenCalled();
    runtime.close();
  });

  it("releases an allocated lease when session setup cannot resolve the engine", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const missingEngineConfig = {
      ...config(),
      workers: config().workers.map((entry) => ({ ...entry, provider: "missing-engine" })),
    };
    const runtime = new OrchestrationRuntime({ config: missingEngineConfig, dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, new RecordingEngine());

    await expect(runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-missing-engine",
        coordinatorId: "coord-missing-engine",
        requiredRoles: ["seniorImplementer"],
        mode: "single_worker",
        prompt: "This should release on setup failure",
      },
    })).rejects.toThrow("engine for worker provider missing-engine is not available");

    expect(runtime.listLeases()).toMatchObject([{ taskId: "task-missing-engine", state: "released" }]);
    runtime.close();
  });

  it("runs same-family reviewer fallback only when explicitly configured and records session metadata", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, getSession } = await loadModules();
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({
      config: sameFamilyReviewConfig(),
      dbPath: ":memory:",
      startReaper: false,
      reviewPolicy: { sameFamilyReviewerFallback: true },
    });
    const cfg = cuttlefishConfig({ sameFamilyReviewerFallback: true });
    const ctx = makeContext(runtime, engine, cfg);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-same-family-fallback",
        coordinatorId: "coord-same-family-fallback",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        prompt: "Implement and review with explicit fallback",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reviewPolicy.explanations[0]).toMatchObject({
      decision: "same_family_fallback_used",
      selectedWorkerId: "mockReviewer",
      sameFamilyReviewerFallback: true,
    });
    const reviewerSession = result.sessions.find((session) => session.role === "independentReviewer");
    expect(reviewerSession?.reviewPolicy?.decision).toBe("same_family_fallback_used");
    expect(getSession(reviewerSession?.sessionId ?? "")?.transportMeta).toMatchObject({
      orchestrationReviewPolicy: {
        decision: "same_family_fallback_used",
        selectedWorkerId: "mockReviewer",
      },
    });
    expect(engine.run).toHaveBeenCalledTimes(2);
    runtime.close();
  });

  it("returns a failed top-level result when any role session errors", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine({ throwOnPromptSubstring: "Review-only pass" });
    const runtime = new OrchestrationRuntime({ config: reviewConfig(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-review-failure",
        coordinatorId: "coord-review-failure",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        prompt: "Implement and review a task with a reviewer failure",
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok || result.state !== "failed") return;
    expect(result.errorSummary).toContain("independentReviewer failed");
    expect(result.sessions.map((session) => session.role)).toEqual(["seniorImplementer", "independentReviewer"]);
    expect(result.sessions[1]).toMatchObject({ status: "error" });
    runtime.close();
  });

  it("routes reviewer to a diff-only bundle, records diff counts, and cleans up the implementation worktree", async () => {
    const { runOrchestrationTask, OrchestrationRuntime, readOrchestrationTelemetry, ORCHESTRATION_TELEMETRY_LOG } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const engine = new RecordingEngine();
    const runtime = new OrchestrationRuntime({
      config: reviewWorktreeConfig(),
      dbPath: ":memory:",
      startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"),
      maxWorktrees: 2,
    });
    const ctx = makeContext(runtime, engine);

    const result = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-review-worktree",
        coordinatorId: "coord-review-worktree",
        coordinatorTemplate: "withReview",
        mode: "single_worker_with_review",
        cwd: repo,
        prompt: "Implement in an isolated worktree and review the patch",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessions.map((session) => session.workspaceMode)).toEqual([
      "implementation_worktree",
      "review_bundle",
    ]);
    expect(result.sessions[1].cwd).not.toBe(result.sessions[0].cwd);
    expect(result.sessions[1].reviewBundlePath).toBeDefined();
    const [saved] = runtime.getStore().listArtifactRecords("task-review-worktree", "diff");
    expect(fs.readFileSync(saved.path, "utf8")).toContain("diff --git");
    expect(saved.note).toContain("sha256");
    expect(engine.reviewerSawPatchDiff).toBe(true);
    expect(engine.reviewerSawMetadata).toBe(true);
    expect(engine.reviewerSawImplementationFile).toBe(false);
    expect(fs.existsSync(result.sessions[0].cwd)).toBe(false);
    expect(fs.existsSync(result.sessions[1].cwd)).toBe(false);
    const records = readOrchestrationTelemetry(ORCHESTRATION_TELEMETRY_LOG).records;
    const implementerTelemetry = records.find((record) => record.role === "seniorImplementer");
    const reviewerTelemetry = records.find((record) => record.role === "independentReviewer");
    expect(implementerTelemetry).toMatchObject({ files_changed: 1, tests_added: 0 });
    expect(reviewerTelemetry).toMatchObject({ files_changed: null, tests_added: null });
    expect(runtime.listLeases().map((lease) => lease.state)).toEqual(["released", "released"]);
    runtime.close();
  });

  it("exports non-UTF-8 work intact before removing the only worktree that holds it", async () => {
    const { runOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const repo = path.join(tmpHome, "repo");
    initGitRepo(repo);
    const implementation = Buffer.from("caf\xe9\n", "latin1");
    const runtime = new OrchestrationRuntime({ config: reviewWorktreeConfig(), dbPath: ":memory:", startReaper: false,
      worktreeRoot: path.join(tmpHome, "worktrees"), maxWorktrees: 2 });

    const result = await runOrchestrationTask({
      context: makeContext(runtime, new RecordingEngine({ implementation })),
      task: { taskId: "task-legacy-text", coordinatorId: "coord-legacy-text", coordinatorTemplate: "withReview",
        mode: "single_worker_with_review", cwd: repo, prompt: "Implement in an isolated worktree" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fs.existsSync(result.sessions[0].cwd)).toBe(false);
    execFileSync("git", ["apply", result.sessions[0].patchPath!], { cwd: repo });
    expect(fs.readFileSync(path.join(repo, "implemented.txt"))).toEqual(implementation);
    runtime.close();
  });

  it("persists blocked continuations and auto-resumes them on lease release", async () => {
    const { runOrchestrationTask, runAllocatedOrchestrationTask, OrchestrationRuntime } = await loadModules();
    const engine = new RecordingEngine({ blockRuns: 1 });
    const runtime = new OrchestrationRuntime({ config: config(), dbPath: ":memory:", startReaper: false });
    const ctx = makeContext(runtime, engine);
    runtime.setResumeQueuedRunHandler(async ({ continuation, allocation, reviewPolicy }) => {
      const result = await runAllocatedOrchestrationTask({
        context: ctx,
        mode: continuation.mode,
        task: continuation.task,
        allocation,
        reviewPolicy,
      });
      if (!result.ok) throw new Error(result.state === "failed" ? result.errorSummary : result.state);
    });

    const firstRun = runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-1",
        coordinatorId: "coord-1",
        requiredRoles: ["seniorImplementer"],
        mode: "single_worker",
        prompt: "Long-running implementer task",
      },
    });
    await waitFor(() => engine.blockedWaiterCount() === 1);

    const blocked = await runOrchestrationTask({
      context: ctx,
      task: {
        taskId: "task-2",
        coordinatorId: "coord-2",
        requiredRoles: ["seniorImplementer"],
        mode: "single_worker",
        prompt: "Blocked task that should resume",
      },
    });

    expect(blocked.ok).toBe(false);
    if (blocked.ok || blocked.state !== "blocked_resource") return;
    // CONC-001: task-1 got an immediate allocation (no blocked/queued
    // detour) and is still mid-run here, so it must already have its own
    // "dispatching" continuation — the guard against a crash losing it
    // silently — alongside task-2's "queued" one.
    expect(runtime.listLiveContinuations()).toMatchObject([
      { taskId: "task-1", state: "dispatching", allocationId: expect.any(String), runId: expect.any(String) },
      { taskId: "task-2", state: "queued" },
    ]);
    const owner = runtime.getLiveContinuation("task-1", "coord-1")!;
    runtime.markLiveContinuationCompleted("task-1", "coord-1", "stale-allocation");
    expect(runtime.getLiveContinuation("task-1", "coord-1")).toEqual(owner);
    const queued = runtime.getLiveContinuation("task-2", "coord-2")!;
    await expect(runOrchestrationTask({
      context: ctx, task: { ...queued.task, mode: "single_worker", prompt: "different task" },
    })).rejects.toThrow(/active/);
    expect(runtime.getLiveContinuation("task-2", "coord-2")).toEqual(queued);
    engine.unblockNext();
    const completed = await firstRun;
    expect(completed.ok).toBe(true);

    await waitFor(() => engine.run.mock.calls.length === 2);
    await waitFor(() => runtime.listLiveContinuations().find((entry) => entry.taskId === "task-2")?.state === "completed");
    expect(runtime.listLiveContinuations().find((entry) => entry.taskId === "task-1")?.state).toBe("completed");
    const { getRunLedger } = await import("../../run-ledger/index.js");
    expect(getRunLedger().getRun(queued.runId!)?.currentState).toBe("completed");
    expect(runtime.listQueue()).toEqual([]);
    expect(runtime.listLeases().every((lease) => lease.state === "released")).toBe(true);
    runtime.close();
  });
});

async function loadModules() {
  const [runMode, runtime, registry, telemetry] = await Promise.all([
    import("../run-mode.js"),
    import("../runtime.js"),
    import("../../sessions/registry.js"),
    import("../telemetry.js"),
  ]);
  registry.initDb();
  return {
    runOrchestrationTask: runMode.runOrchestrationTask,
    runAllocatedOrchestrationTask: runMode.runAllocatedOrchestrationTask,
    OrchestrationRuntime: runtime.OrchestrationRuntime,
    getSession: registry.getSession,
    readOrchestrationTelemetry: telemetry.readOrchestrationTelemetry,
    ORCHESTRATION_TELEMETRY_LOG: telemetry.ORCHESTRATION_TELEMETRY_LOG,
  };
}

function checkedFileTask(cwd: string) {
  return { schemaVersion: "1", mode: "single_worker", taskId: "check-file", coordinatorId: "coord", cwd,
    routing: { requiredRoles: ["seniorImplementer"] }, prompt: "Fix the file", sourceDriftPolicy: "block",
    completionPolicy: "evidence_required", validation: { steps: [{ id: "contents", argv: ["sha256", "implemented.txt",
      createHash("sha256").update("implemented\n").digest("hex")], timeoutMs: 2000, environment: "minimal", network: "require_denied" }] },
    successCriteria: [{ id: "correct", statement: "matches", evidence: [{ kind: "validation_step", stepId: "contents" }] }] };
}

class RecordingEngine implements Engine {
  private severity?: string;
  name = "mock";
  executionCapabilities: { readOnly: boolean };
  prompts: string[] = [];
  cwds: string[] = [];
  reviewerSawPatchDiff = false;
  priorContents?: string;
  reviewerSawMetadata = false;
  reviewerSawImplementationFile = false;
  private readonly releaseWaiters: Array<() => void> = [];
  private remainingBlocks: number;
  private readonly throwOnPromptSubstring?: string;
  private readonly implementation: string | Buffer;
  private readonly findingFile?: string;

  constructor(opts: { severity?: string; blockRuns?: number; throwOnPromptSubstring?: string; readOnly?: boolean; implementation?: Buffer; findingFile?: string } = {}) {
    // This inert adapter consumes the restriction; it is not native sandbox evidence.
    this.executionCapabilities = { readOnly: opts.readOnly ?? true };
    this.severity = opts.severity;
    this.remainingBlocks = opts.blockRuns ?? 0;
    this.throwOnPromptSubstring = opts.throwOnPromptSubstring;
    this.implementation = opts.implementation ?? "implemented\n";
    this.findingFile = opts.findingFile;
  }

  blockedWaiterCount(): number {
    return this.releaseWaiters.length;
  }

  unblockNext(): void {
    this.releaseWaiters.shift()?.();
  }

  run = vi.fn(async (opts: EngineRunOpts): Promise<EngineResult> => {
    this.prompts.push(opts.prompt);
    this.cwds.push(opts.cwd);
    if (this.throwOnPromptSubstring && opts.prompt.includes(this.throwOnPromptSubstring)) {
      throw new Error("forced engine failure");
    }
    if (this.remainingBlocks > 0) {
      this.remainingBlocks -= 1;
      await new Promise<void>((resolve) => this.releaseWaiters.push(resolve));
    }

    if (opts.prompt.includes("Review-only pass")) {
      this.reviewerSawPatchDiff = fs.existsSync(path.join(opts.cwd, "patch.diff"));
      this.reviewerSawMetadata = fs.existsSync(path.join(opts.cwd, "metadata.json"));
      this.reviewerSawImplementationFile = fs.existsSync(path.join(opts.cwd, "implemented.txt"));
    } else {
      if (fs.existsSync(path.join(opts.cwd, "implemented.txt"))) {
        this.priorContents = fs.readFileSync(path.join(opts.cwd, "implemented.txt"), "utf8");
      }
      fs.writeFileSync(path.join(opts.cwd, "implemented.txt"), this.implementation);
      if (this.findingFile) {
        const file = path.join(opts.cwd, this.findingFile);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "name: ci\n");
      }
    }
    const patch = /patch set to ([a-f0-9]{64})/.exec(opts.prompt)?.[1];
    const repeat = opts.prompt.includes("every prior finding");
    const findings = repeat && this.severity === "low" ? [] : this.severity && (this.findingFile || this.implementation instanceof Buffer || repeat)
      ? [{ id: "R1", severity: this.severity, category: "correctness", file: this.findingFile ?? "implemented.txt", startLine: 1, endLine: 1,
        reason: "Incorrect output in implemented.txt", expectedBehavior: "Write implemented", suggestedCheck: "Verify checked file" }]
      : [this.severity];
    const previous = repeat ? [{ id: "R1", status: this.severity === "critical" ? "unresolved" : "resolved" }] : [];
    const result = this.severity && patch ? JSON.stringify({ patch, verdict: "approve", findings, previous }) : "mock complete";
    opts.onStream?.({ type: "text", content: result });
    return { sessionId: opts.sessionId ?? "mock-session", model: patch ? "beta-1" : "alpha-1", result, cost: 0.001, durationMs: 123, contextTokens: 456 };
  });
}

function makeContext(runtime: unknown, engine: Engine, cfg: CuttlefishConfig = cuttlefishConfig()): ApiContext {
  return {
    config: cfg,
    getConfig: () => cfg,
    startTime: Date.now(),
    emit: vi.fn(),
    connectors: new Map(),
    sessionManager: {
      getEngine: (name: string) => name === "mock" ? engine : name === "mock-review" ? { ...engine, name } : undefined,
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
    capabilities: ["repo_edit", "coding", "code_review"],
    tools: ["git", "filesystem"],
    maxConcurrentTasks: 1,
    costClass: "low",
    workspacePolicy: "shared",
    ...overrides,
  };
}

function config(): OrchestrationConfig {
  return {
    workers: [worker({ id: "mockImplementer", provider: "mock", family: "local" })],
    roles: [
      { id: "seniorImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"] },
    ],
    coordinatorTemplates: [],
    quotas: { providers: {}, families: {} },
  };
}

function reviewConfig(): OrchestrationConfig {
  return {
    workers: [
      worker({ id: "mockImplementer", provider: "mock", family: "local" }),
      worker({ id: "mockReviewer", provider: "mock", family: "review" }),
    ],
    roles: [
      { id: "seniorImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"] },
      { id: "independentReviewer", requiredCapabilities: ["code_review"], requiredTools: ["filesystem"], familyConstraint: "opposite_of_implementer" },
    ],
    coordinatorTemplates: [
      { id: "withReview", purpose: "implementation with review", requiredRoles: ["seniorImplementer", "independentReviewer"], optionalRoles: [] },
    ],
    quotas: { providers: {}, families: {} },
  };
}

/** Reviewer role named `verifier` — no "review" substring, no `code_review`
 *  capability — that earns its reviewer treatment purely from `kind` (F2). */
function declaredKindReviewConfig(): OrchestrationConfig {
  return {
    workers: [
      worker({ id: "mockImplementer", provider: "mock", family: "local" }),
      worker({ id: "mockReviewer", provider: "mock", family: "review" }),
    ],
    roles: [
      { id: "seniorImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"] },
      // Deliberately matches NO legacy reviewer heuristic: the id has no "review"
      // substring, it declares no `code_review` capability, and it carries no
      // family constraint. Only `kind` makes it a reviewer.
      { id: "verifier", kind: ["reviewer"], requiredCapabilities: ["coding"], requiredTools: ["filesystem"] },
    ],
    coordinatorTemplates: [
      { id: "withReview", purpose: "implementation with verification", requiredRoles: ["seniorImplementer", "verifier"], optionalRoles: [] },
    ],
    quotas: { providers: {}, families: {} },
  };
}

function sameFamilyReviewConfig(): OrchestrationConfig {
  const cfg = reviewConfig();
  return {
    ...cfg,
    workers: cfg.workers.map((entry) => ({ ...entry, family: "local" })),
  };
}

function reviewWorktreeConfig(): OrchestrationConfig {
  const cfg = reviewConfig();
  return {
    ...cfg,
    workers: cfg.workers.map((entry): Worker =>
      entry.id === "mockImplementer"
        ? { ...entry, family: "alpha", modelFamilies: { "alpha-1": "alpha" }, workspacePolicy: "isolated_worktree" }
        : { ...entry, provider: "mock-review", family: "beta", modelFamilies: { "beta-1": "beta" }, workspacePolicy: "read_only" }),
  };
}

function cuttlefishConfig(orchestration: Partial<NonNullable<CuttlefishConfig["orchestration"]>> = {}): CuttlefishConfig {
  return {
    gateway: { port: 8888, host: "127.0.0.1" },
    engines: {
      default: "claude",
      claude: { bin: "claude", model: "opus" },
      codex: { bin: "codex", model: "gpt" },
    },
    connectors: {},
    logging: { file: false, stdout: false, level: "error" },
    orchestration: { enabled: true, ...orchestration },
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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
