import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canonicalSha256 } from "../../../shared/canonical-json.js";
import { OrchestrationStore } from "../../store.js";
import { patchDigest } from "../../lane-selection.js";
import { compileStageGraph } from "../compiler.js";
import { hashTaskIdentity } from "../canonicalize.js";
import { policy } from "../checks.js";
import { runContractV1Schema } from "../schema.js";

const transition = vi.fn();
vi.mock("../../../run-ledger/index.js", () => ({
  getRunLedger: () => ({ getRun: () => ({ currentState: "running" }), transitionRun: transition }),
}));

let dir: string, dbPath: string, db: Database.Database, original: OrchestrationStore, restarted: OrchestrationStore;
const contractId = "11000000-0000-4000-8000-000000000001";
const expected = { expectedCurrentState: "dispatching" as const, expectedAllocationId: "a" };
const step = { id: "answer", argv: ["sha256", "answer.txt", "0".repeat(64)], timeoutMs: 1000,
  environment: "minimal", network: "require_denied" };

beforeEach(() => {
  transition.mockClear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-contract-boot-"));
  dbPath = path.join(dir, "test.db");
  original = OrchestrationStore.open(dbPath);
  db = new Database(dbPath);
  const identity = { taskId: "t", coordinatorId: "c", prompt: "Fix answer", cwd: dir };
  const contract = runContractV1Schema.parse({ ...identity, mode: "single_worker", schemaVersion: "1", taskClass: "repair",
    sourceDriftPolicy: "block", completionPolicy: "evidence_required", validation: { steps: [step] },
    successCriteria: [{ id: "correct", statement: "changed", evidence: [{ kind: "validation_step", stepId: "answer" }] }] });
  const source = { taskSha256: hashTaskIdentity(contract), contractSha256: canonicalSha256(contract),
    repoRootIdentity: canonicalSha256(dir), repositoryKind: "clean" as const, trackedDiffSha256: patchDigest(Buffer.alloc(0)),
    orchestrationPolicySha256: canonicalSha256(policy) };
  const task = { ...identity, priority: "normal" as const, leaseDurationMs: 60000 };
  original.contracts.bind(task, { id: contractId, contract, source, digest: canonicalSha256(source),
    graph: compileStageGraph(contract), payload: { ...identity, title: contract.title, mode: contract.mode, allowedWorkerIds: [] } });
  const now = new Date().toISOString();
  original.upsertLiveContinuation({ ...identity, task, mode: contract.mode, state: "queued", retryCount: 0,
    updatedAt: now, enqueuedAt: now });
});

afterEach(() => {
  restarted?.close();
  db.close();
  original.close();
  fs.rmSync(dir, { force: true, recursive: true });
});

function dispatch() {
  original.claimQueuedLiveContinuation("t", "c", { allocationId: "a" });
  original.stampContinuationRunId("t", "c", "run", "a");
}

it("reserves a queued item for the new boot even when old callbacks are still alive", () => {
  restarted = OrchestrationStore.open(dbPath);
  expect(original.claimQueuedLiveContinuation("t", "c", { allocationId: "late" })).toBeUndefined();
  expect(restarted.claimQueuedLiveContinuation("t", "c", { allocationId: "new" })).toMatchObject({ allocationId: "new" });
});

it("only the current boot can stamp or resolve the same allocation", () => {
  dispatch();
  restarted = OrchestrationStore.open(dbPath);
  expect(() => original.stampContinuationRunId("t", "c", "other", "a")).toThrow();
  expect(original.markLiveContinuationState("t", "c", "failed", expected)).toBeUndefined();
  expect(restarted.getLiveContinuation("t", "c")).toMatchObject({ state: "dispatching", runId: "run" });
  expect(restarted.markLiveContinuationState("t", "c", "failed", expected)).toMatchObject({ state: "failed" });
});

it.each(["restart", "start failure"])("closes the stamp-to-claim gap on %s without fabricating an attempt", fault => {
  dispatch();
  restarted = OrchestrationStore.open(dbPath);
  const row = restarted.getLiveContinuation("t", "c")!;
  const phase = () => db.prepare("SELECT phase, outcome, generation FROM run_contracts").get();
  expect(restarted.contracts.recover({ ...row, allocationId: "stale" })).toBe(false);
  expect(phase()).toMatchObject({ phase: "accepted" });
  if (fault === "restart") {
    expect(restarted.contracts.recover(row)).toBe(false);
    expect(restarted.contracts.recover(row)).toBe(false);
  } else restarted.markLiveContinuationState("t", "c", "failed", expected);
  expect(phase()).toEqual({ phase: "cancelled", outcome: "incomplete", generation: 1 });
  expect(db.prepare("SELECT * FROM run_attempts").all()).toEqual([]);
});

it.each([true, false])("projects a pending success only with intact evidence (retained=%s)", retained => {
  dispatch();
  const pathToPatch = path.join(dir, "answer.patch");
  fs.writeFileSync(pathToPatch, "retained");
  const patch = patchDigest(fs.readFileSync(pathToPatch));
  const source = db.prepare("SELECT source_snapshot_sha256 FROM run_contracts").pluck().get();
  db.exec("UPDATE run_contracts SET run_id='run', phase='passed', outcome='passed', terminal_at=datetime('now'), projection_pending=1");
  for (const stage of ["implement", "validate"]) {
    const key = contractId + "/" + stage;
    db.prepare("UPDATE run_stages SET state='succeeded',generation=1,attempt_count=1 WHERE stage_id=?").run(key);
    db.prepare(`INSERT INTO run_attempts(attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state)
      VALUES(?,?,1,1,'fixture','succeeded')`).run(stage, key);
    const receipt = { contractId, revision: 1, runId: "run", source, patch, stage, attempt: stage,
      session: "session", lane: "worker", path: pathToPatch, policy, checks: stage === "implement" ? [] : [
        { id: "answer", status: "passed", exit: 0, diagnostic: "ok", signal: null,
          signature: canonicalSha256({ id: "answer", diagnostic: "ok" }), spec: canonicalSha256(step) }] };
    db.prepare(`INSERT INTO run_evidence (evidence_id,contract_id,stage_id,attempt_id,kind,origin,schema_version,
      content_sha256,metadata_json,created_at) VALUES(?,?,?,?,?,'host','1',?,?,datetime('now'))`)
      .run(stage, contractId, key, stage, stage === "validate" ? "validation" : "workspace_diff", canonicalSha256(receipt), JSON.stringify(receipt));
  }
  if (!retained) fs.unlinkSync(pathToPatch);
  restarted = OrchestrationStore.open(dbPath);
  restarted.contracts.projectPending();
  restarted.contracts.projectPending();
  expect(transition).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    runId: "run", nextState: retained ? "completed" : "failed",
  }));
  expect(restarted.contracts.recover(restarted.getLiveContinuation("t", "c")!)).toBe(retained);
});
