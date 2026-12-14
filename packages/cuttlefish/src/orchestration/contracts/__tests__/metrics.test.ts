import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalSha256 } from "../../../shared/canonical-json.js";
import { patchDigest } from "../../lane-selection.js";
import { openStoreDatabase } from "../../store-schema.js";
import { sanitizeTelemetryRecord, summarizeOrchestrationTelemetry } from "../../telemetry.js";
import { hashTaskIdentity } from "../canonicalize.js";
import { compileStageGraph } from "../compiler.js";
import { runContractV1Schema } from "../schema.js";
import { ContractStore } from "../store.js";
import { policy } from "../checks.js";
import { readPatchOutcomes } from "../metrics.js";
import { measureTasks, type RevisionObservation, type TaskCohort } from "../task-metrics.js";

const cutoff = "2026-12-01T00:00:00.000Z";
const page = { cutoff, limit: 250, offset: 0, nextOffset: null, partial: false, budgetLimited: false };
const noLog = { records: [], skippedLines: 0 };

function revision(status: string, overrides: Partial<RevisionObservation> = {}): RevisionObservation {
  return {
    started: true, submitted: true, blocked: false, cancelled: false, selected: false, pendingSelection: false,
    missing: false, expired: false, status, patchAt: 20, verifiedAt: status === "passed" ? 80 : null, turns: [],
    candidateConclusive: 0, candidateVerified: 0, candidatePatches: 0, reviewerFindings: null, validationMs: 15,
    ...overrides,
  };
}

describe("admission-based task metrics", () => {
  it("keeps no-patch admissions in first-pass resolution and excludes them from conditional success", () => {
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      admittedAt: 0, truncated: false, revisions: [i < 60 ? revision(i < 45 ? "passed" : "failed")
        : revision("unknown", { started: i < 75, submitted: false, blocked: i >= 75, cancelled: i === 70 })],
    }));
    expect(measureTasks({ page, tasks }, [])).toMatchObject({ eligible: 100, started: 75, blocked: 25, cancelled: 1,
      submitted: 60, noPatch: 40, firstResolved: 45, firstPassResolution: 0.45, firstSubmissionSuccess: 0.75,
      initiationRate: 0.75, submissionRate: 0.6, coverage: 1, passRate: 0.75, eventualResolution: 0.45,
      regressionRate: null, recoveryRate: null, costPerVerifiedTask: null, avgTimeToPatchMs: 20, avgTimeToVerifiedMs: 80 });
  });

  it("distinguishes verified patch quality from failed execution", () => {
    const tasks = [{ admittedAt: 0, truncated: false, revisions: [revision("passed", { executionFailed: true })] }];
    expect(measureTasks({ page, tasks }, [])).toMatchObject({ verified: 1, conclusive: 1,
      passRate: 1, firstResolved: 0, eventualResolved: 0, avgTimeToVerifiedMs: null });
  });

  it("counts retries, reviewer findings, regressions and all observed charges once per role", () => {
    const turns = ["worker", "reviewer", "retry"].map(sessionId =>
      ({ sessionId, taskId: "t", coordinatorId: "c", workerId: sessionId, leaseId: sessionId, contractId: sessionId }));
    const records = turns.map((t, i) => sanitizeTelemetryRecord({ task_id: "t", coordinator_id: "c", session_id: t.sessionId,
      worker_id: t.workerId, lease_id: t.leaseId, provider: "mock", family: "local", mode: "single_worker_with_review",
      contract_id: t.contractId, run_id: "run", role: i === 1 ? "reviewer" : "implementer", source: "mock", cost: i + 1,
      billing_route: "metered", billing_complete: true, estimated_cost: 100, regressions: i === 2 ? null : 1, disposition: "completed", timestamp: cutoff }));
    const cohort: TaskCohort = { page, tasks: [{ admittedAt: 0, truncated: false, revisions: [
      revision("failed", { turns: turns.slice(0, 2), reviewerFindings: 2 }),
      revision("passed", { turns: [turns[2]], verifiedSession: "retry", decision: "approve" }),
    ] }] };
    const outcomes = Object.assign(new Map(), { cohort });
    expect(measureTasks(cohort, records).regressionRate).toBeNull();
    const followup = { ...records[2], timestamp: "2026-12-02T00:00:00.000Z", cost: null, regressions: 1 };
    const summary = summarizeOrchestrationTelemetry({ records: [...records, ...records, followup], skippedLines: 0 }, outcomes);
    expect(summary.tasks).toMatchObject({ eligible: 1, firstResolved: 0, eventualResolved: 1, recovered: 1,
      recoveryRate: 1, reworked: 1, revisions: 1, regressionRate: 1, humanInterventionRate: 1,
      reviewerFindings: 2, validationMs: 30, expectedTurns: 3, joinedTurns: 3, costPerVerifiedTask: 6 });
    expect(summary.totals).toMatchObject({ count: 3, totalCost: 6, estimatedCost: 300, firstPassResolution: 0 });
    expect(measureTasks(cohort, records.map(t => ({ ...t, billing_complete: false }))).costPerVerifiedTask).toBeNull();
    expect(measureTasks(cohort, records.slice(1))).toMatchObject({ missingTurns: 1, costPerVerifiedTask: null, page: { partial: true } });
    expect(measureTasks(cohort, records.map(t => ({ ...t, cost: null })))).toMatchObject({ measuredCost: null, costPerVerifiedTask: null });
    expect(measureTasks(cohort, records.map(t => ({ ...t, lease_id: "other" })))).toMatchObject({ joinedTurns: 0 });
  });
});

describe("durable admission cohorts", () => {
  let dir: string, dbPath: string, db: ReturnType<typeof openStoreDatabase>["db"], store: ContractStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-metrics-"));
    dbPath = path.join(dir, "test.db");
    const opened = openStoreDatabase(dbPath);
    db = opened.db;
    store = new ContractStore(db, opened.bootGeneration);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function bind(taskId: string, mode = "single_worker", created = cutoff) {
    const task = { taskId, coordinatorId: "c", prompt: "Fix the function", cwd: dir };
    const contract = runContractV1Schema.parse({ ...task, mode, schemaVersion: "1", taskClass: "repair",
      sourceDriftPolicy: "block", completionPolicy: "evidence_required",
      validation: { steps: [{ id: "check", argv: ["sha256", "sample.txt", "0".repeat(64)], timeoutMs: 1000,
        environment: "minimal", network: "require_denied" }] },
      successCriteria: [{ id: "correct", statement: "changed", evidence: [{ kind: "validation_step", stepId: "check" }] }] });
    const source = { taskSha256: hashTaskIdentity(contract), contractSha256: canonicalSha256(contract),
      repoRootIdentity: canonicalSha256(dir), repositoryKind: "clean" as const, trackedDiffSha256: patchDigest(Buffer.alloc(0)) };
    const id = randomUUID(), digest = canonicalSha256(source);
    store.bind({ ...task, priority: "normal", leaseDurationMs: 60000 }, { id, contract, source, digest,
      graph: compileStageGraph(contract), payload: { ...task, title: contract.title, mode: contract.mode, allowedWorkerIds: [] } });
    db.prepare("UPDATE run_contracts SET created_at=? WHERE contract_id=?").run(created, id);
    return { id, digest, step: contract.validation!.steps[0] };
  }

  it("pages past 250 admissions, pins cutoff across new admissions and groups retries before limiting", () => {
    db.transaction(() => {
      for (let i = 0; i < 251; i++) bind("task-" + i);
      bind("task-0");
    })();
    const first = summarizeOrchestrationTelemetry(noLog, store.outcomes({ cutoff })).tasks!;
    expect(first).toMatchObject({ eligible: 250, submitted: 0, blocked: 250, revisions: 0, firstPassResolution: 0,
      firstSubmissionSuccess: null, page: { partial: true, nextOffset: 250, cutoff } });
    bind("new", "single_worker", "2026-12-02T00:00:00.000Z");
    const next = readPatchOutcomes(dbPath, { cutoff: first.page.cutoff, offset: first.page.nextOffset! });
    expect(summarizeOrchestrationTelemetry(noLog, next).tasks).toMatchObject({ eligible: 1, revisions: 1, reworked: 1,
      page: { partial: true, nextOffset: null } });
    expect(() => store.outcomes({ limit: 251 })).toThrow();
    expect(() => store.outcomes({ offset: -1 })).toThrow();
    expect(() => bind("still-owner")).not.toThrow();
  });

  it("flags capped revision reads without multiplying the eligible population", () => {
    db.transaction(() => { for (let i = 0; i < 33; i++) bind("task"); })();
    expect(summarizeOrchestrationTelemetry(noLog, store.outcomes({ cutoff })).tasks).toMatchObject({
      eligible: 1, incompleteTasks: 1, page: { partial: true, budgetLimited: true } });
  });

  it("keeps both advisory checks, withholds attribution pending selection and exposes expired receipts", () => {
    const { id, digest, step } = bind("dual", "dual_lane");
    db.prepare("UPDATE run_contracts SET run_id='run',phase='awaiting_human' WHERE contract_id=?").run(id);
    const submit = (stage: string, lane: string, patch: string, file: string, checks: unknown[]) => {
      const key = id + "/" + stage, session = lane === "comparison" ? "" : lane;
      const receipt = { contractId: id, revision: 1, runId: "run", source: digest, patch, stage,
        attempt: key, session, lane, path: file, policy, checks };
      db.prepare("UPDATE run_stages SET state='succeeded',generation=1,attempt_count=1 WHERE stage_id=?").run(key);
      db.prepare(`INSERT INTO run_attempts(attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state,
        session_id,output_manifest_sha256,finished_at) VALUES (?,?,1,1,'token','succeeded',?,?,?)`).run(key, key, session, patch, cutoff);
      db.prepare(`INSERT INTO run_evidence(evidence_id,contract_id,stage_id,attempt_id,kind,origin,schema_version,
        content_sha256,metadata_json,created_at) VALUES (?,?,?,?,'workspace_diff','host','1',?,?,?)`)
        .run(key, id, key, key, canonicalSha256(receipt), JSON.stringify(receipt), cutoff);
    };
    const comparison = ["openai", "anthropic"].map((lane, i) => {
      const file = path.join(dir, lane);
      fs.writeFileSync(file, lane);
      const patch = patchDigest(Buffer.from(lane));
      submit("implement_" + lane, lane, patch, file, []);
      const diagnostic = i ? "ok" : "mismatch";
      return { lane, patch, checks: [{ id: step.id, spec: canonicalSha256(step), exit: i ? 0 : 1, signal: null,
        durationMs: 40, diagnostic, signature: canonicalSha256({ id: step.id, diagnostic }), status: i ? "passed" : "failed" }] };
    });
    submit("compare", "comparison", canonicalSha256(comparison), "", comparison.flatMap(c => c.checks));
    const outcomes = store.outcomes({ cutoff });
    expect(outcomes.get("openai")).toMatchObject({ status: "unknown", first: false, candidateStatus: "failed" });
    expect(outcomes.get("anthropic")).toMatchObject({ status: "unknown", first: false, candidateStatus: "passed" });
    expect(summarizeOrchestrationTelemetry(noLog, outcomes).tasks).toMatchObject({ eligible: 1, submitted: 1,
      verified: 0, candidatePatches: 2, candidateConclusive: 2, candidateVerified: 1, pendingSelection: 1, selected: 0,
      humanInterventions: 0, validationMs: 80, firstResolved: 0, expectedTurns: 2, missingTurns: 2 });
    const winner = comparison[1];
    submit("selection", winner.lane, winner.patch, "", []);
    db.prepare(`INSERT INTO run_gate_decisions(decision_id,contract_id,stage_id,gate_key,gate_type,state,
      decision,actor_kind,contract_revision,stage_generation,evidence_manifest_sha256,created_at)
      SELECT evidence_id,contract_id,stage_id,'selection','selection','resolved',?,'operator',1,1,content_sha256,created_at
      FROM run_evidence WHERE evidence_id=?`).run(winner.lane, id + "/selection");
    const selected = summarizeOrchestrationTelemetry(noLog, store.outcomes({ cutoff })).tasks;
    expect(selected).toMatchObject({ pendingSelection: 0, selected: 1, humanInterventions: 1, verified: 0, firstResolved: 0 });
    submit("apply", winner.lane, winner.patch, path.join(dir, winner.lane), []);
    submit("validate", winner.lane, winner.patch, "", winner.checks);
    db.prepare("UPDATE run_contracts SET phase='passed', outcome='passed',terminal_at=? WHERE contract_id=?").run(cutoff, id);
    const applied = store.outcomes({ cutoff });
    expect(applied.get("openai")).toMatchObject({ status: "unknown", first: false, candidateStatus: "failed" });
    expect(applied.get("anthropic")).toMatchObject({ status: "passed", first: true, selected: true });
    expect(summarizeOrchestrationTelemetry(noLog, applied).tasks).toMatchObject({ eligible: 1, verified: 1,
      candidatePatches: 2, conclusive: 1, selected: 1, firstResolved: 1, eventualResolved: 1 });
    db.exec("UPDATE run_evidence SET retention_expires_at='2000-01-01T00:00:00.000Z'");
    expect(summarizeOrchestrationTelemetry(noLog, store.outcomes({ cutoff })).tasks)
      .toMatchObject({ eligible: 1, submitted: 1, expiredEvidence: 1, stale: 1, candidateVerified: 0 });
    db.exec("DELETE FROM run_evidence");
    expect(summarizeOrchestrationTelemetry(noLog, store.outcomes({ cutoff })).tasks)
      .toMatchObject({ eligible: 1, submitted: 1, missingEvidence: 1, stale: 1 });
  });
});
