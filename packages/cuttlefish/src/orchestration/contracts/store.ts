import { patchOutcomes } from "./metrics.js";
import { LaneDecisions } from "./lanes.js";
import { decideGate, gateStatus } from "./gates.js";
import { getRunLedger } from "../../run-ledger/index.js";
import { logger } from "../../shared/logger.js";
import type Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { LiveRunContinuationRecord, LiveRunMode, LiveRunTaskPayload } from "../live-run.js";
import type { OrchestrationConfig } from "../types.js";
import { parseAdmission, payloadHash, type Admission } from "./admission.js";
import { compileStageGraph } from "./compiler.js";
import { canonicalizeRunContract, canonicalizeStageGraph, hashTaskIdentity } from "./canonicalize.js";
import { runContractV1Schema, type RunContractV1 } from "./schema.js";
import { ContractAttempt } from "./attempt.js";
import { readVerification } from "./verification.js";

export interface BoundContract {
  id: string; revision: number; contract: RunContractV1; digest: string;
  graph: ReturnType<typeof compileStageGraph>; head?: string; runId: string | null;
}

type Row = {
  contract_id: string; contract_json: string; contract_sha256: string; task_sha256: string;
  source_snapshot_json: string; source_snapshot_sha256: string; compiled_graph_json: string;
  compiled_graph_sha256: string; revision: number; run_id: string | null; payload_sha256: string;
};

export class ContractStore {
  constructor(private db: Database.Database, private boot: number) {}

  // Called inside the scheduler admission transaction, including manual retries.
  bind(task: LiveRunTaskPayload, admission?: Admission) {
    const key = [task.taskId, task.coordinatorId];
    this.requireBoot();
    if (this.db.prepare(`SELECT 1 FROM live_contract_bindings b JOIN run_contracts c USING(contract_id,task_id,coordinator_id)
      WHERE task_id=? AND coordinator_id=? AND mode='dual_lane' AND phase IN ('awaiting_human','applying','validating')`).get(...key)) {
      throw Error("A versioned lane decision is outstanding. Use a different task ID.");
    }
    if (!admission && task.contractId) throw Error("Missing admission");
    this.db.prepare("DELETE FROM live_contract_bindings WHERE task_id=? AND coordinator_id=?").run(...key);
    if (!admission) return;
    const { id, contract, graph, source, digest } = admission;
    const now = new Date().toISOString();
    const revision = this.db.prepare("SELECT coalesce(max(revision),0)+1 FROM run_contracts WHERE task_id=? AND coordinator_id=?")
      .pluck().get(...key) as number;
    this.db.prepare(`INSERT INTO run_contracts
      (contract_id, revision, task_id, coordinator_id, mode, schema_version, contract_json, contract_sha256,
       task_sha256, source_snapshot_json, source_snapshot_sha256, compiled_graph_json, compiled_graph_sha256,
       completion_policy, source_drift_policy, phase, boot_generation, created_at, updated_at)
       VALUES (?,?,?,?,?,'1',?,?,?,?,?,?,?,?,?,'accepted',?,?,?)`).run(id, revision, ...key, contract.mode,
      JSON.stringify(contract), canonicalizeRunContract(contract), hashTaskIdentity(contract), JSON.stringify(source),
      digest, JSON.stringify(graph), canonicalizeStageGraph(graph), contract.completionPolicy, contract.sourceDriftPolicy, this.boot, now, now);
    graph.stages.forEach((stage, index) => this.db.prepare(`INSERT INTO run_stages
      (stage_id,contract_id,stage_key,kind,ordinal,definition_json,definition_sha256,state,required,role_id,mutates_workspace,max_attempts)
      VALUES (?,?,?,?,?,?,?,'pending',?,?,?,?)`).run(id + "/" + stage.id, id, stage.id, stage.kind, index,
      JSON.stringify(stage), canonicalSha256(stage), Number(stage.required), stage.roleId ?? null,
      Number(stage.mutatesWorkspace), stage.retryPolicy.maxAttempts));
    task.contractId = id;
    this.db.prepare("INSERT INTO live_contract_bindings VALUES (?,?,?,?)").run(...key, id, payloadHash(task));
  }

  load(task: LiveRunTaskPayload, mode: LiveRunMode): BoundContract | undefined {
    const row = this.db.prepare(`SELECT c.*,b.payload_sha256 FROM live_contract_bindings b
      JOIN run_contracts c USING(contract_id,task_id,coordinator_id) WHERE b.task_id=? AND b.coordinator_id=?`)
      .get(task.taskId, task.coordinatorId) as Row | undefined;
    if (!row && !task.contractId) return;
    if (!row || row.contract_id !== task.contractId || row.payload_sha256 !== payloadHash(task)) throw Error("Lost contract binding");
    const contract = runContractV1Schema.parse(JSON.parse(row.contract_json));
    const snapshot = JSON.parse(row.source_snapshot_json);
    if (snapshot.contractSha256 !== row.contract_sha256 || snapshot.taskSha256 !== row.task_sha256) throw Error("Mismatched source identity");
    const graph = compileStageGraph(contract);
    if (contract.mode !== mode || contract.taskId !== task.taskId || contract.coordinatorId !== task.coordinatorId
      || canonicalizeRunContract(contract) !== row.contract_sha256 || hashTaskIdentity(contract) !== row.task_sha256
      || canonicalizeStageGraph(graph) !== row.compiled_graph_sha256
      || canonicalSha256(JSON.parse(row.compiled_graph_json)) !== row.compiled_graph_sha256
      || canonicalSha256(snapshot) !== row.source_snapshot_sha256) throw Error("Corrupt contract");
    return { id: row.contract_id, revision: row.revision, contract, graph, digest: row.source_snapshot_sha256, head: snapshot.headCommit, runId: row.run_id };
  }

  retry(row: LiveRunContinuationRecord, config: OrchestrationConfig) {
    const prior = this.load(row.task, row.mode);
    if (!prior) return;
    const admission = parseAdmission(prior.contract, row.mode, config);
    if (!admission || admission.digest !== prior.digest) throw Error("Stale source or policy. Submit a new contract.");
    this.bind(row.task, admission);
    this.db.prepare("UPDATE live_run_continuations SET task_json=? WHERE task_id=? AND coordinator_id=? AND state='queued'")
      .run(JSON.stringify(row.task), row.taskId, row.coordinatorId);
  }

  start(task: LiveRunTaskPayload, mode: LiveRunMode, allocation: string, runId: string) {
    const bound = this.load(task, mode);
    if (!bound) return;
    const attempt = new ContractAttempt(this.db, this.boot, { ...bound, runId }, allocation);
    attempt.start();
    return attempt;
  }

  // Never follow transcript-supplied paths or forward another session's receipts.
  handoff(sessionId: string): import("../../sessions/handoff.js").HandoffEvidence | undefined {
    try { return this.readHandoff(sessionId); }
    catch { return undefined; }
  }

  private readHandoff(sessionId: string) {
    const row = this.db.prepare(`SELECT l.task_json,l.mode FROM live_run_continuations l JOIN live_contract_bindings b
      USING(task_id,coordinator_id) JOIN run_stages s USING(contract_id) JOIN run_attempts a USING(stage_id)
      JOIN run_evidence e USING(contract_id,stage_id,attempt_id)
      WHERE s.kind='implement' AND a.session_id=? AND json_extract(e.metadata_json,'$.session')=a.session_id
      AND (l.mode!='dual_lane' OR EXISTS (
        SELECT 1 FROM run_gate_decisions d WHERE d.contract_id=b.contract_id AND d.gate_type='selection'
          AND d.state='resolved' AND d.decision=json_extract(e.metadata_json,'$.lane')))
      AND e.superseded_at IS NULL AND (e.retention_expires_at IS NULL OR e.retention_expires_at>?)
      ORDER BY e.created_at DESC LIMIT 1`).get(sessionId, new Date().toISOString()) as { task_json: string; mode: LiveRunMode } | undefined;
    if (!row) return;
    const bound = this.load(JSON.parse(row.task_json), row.mode);
    if (!bound) return;
    const view = readVerification(this.db, bound);
    if (!view.patch || (view.status !== "passed" && view.status !== "failed")) return;
    return { source: bound.digest, patch: view.patch, expires: Date.now() + 60_000,
      checks: (view.checks ?? []).map(c => ({ operation: c.id, args: [c.spec], workspace: bound.digest,
        patch: view.patch!, signature: c.signature, diagnostic: c.diagnostic, at: c.startedAt, status: c.status })) };
  }

  outcomes() { return patchOutcomes(this.db); }

  hasActiveLaneValidation() {
    return !!this.db.prepare("SELECT 1 FROM run_contracts WHERE mode='dual_lane' AND phase='validating' AND boot_generation=?")
      .get(this.boot);
  }

  recoverAppliedChecks() {
    this.db.transaction(() => {
      this.requireBoot();
      const now = new Date().toISOString();
      const rows = this.db.prepare(`SELECT contract_id FROM run_contracts WHERE mode='dual_lane'
        AND phase='validating' AND boot_generation<?`).pluck().all(this.boot);
      for (const id of rows) {
        this.db.prepare("UPDATE run_attempts SET state='interrupted',finished_at=? WHERE stage_id=? AND state='running'")
          .run(now, id + "/validate");
        this.db.prepare("UPDATE run_stages SET state='failed',finished_at=? WHERE stage_id=?").run(now, id + "/validate");
        this.db.prepare(`UPDATE run_contracts SET phase='failed',outcome='incomplete',terminal_at=?,updated_at=?,
          generation=generation+1 WHERE contract_id=?`).run(now, now, id);
      }
    }).immediate();
  }

  // Resolve a crashed dispatch without re-executing a worker, gate or check.
  // A commit before the crash wins only if the bound evidence still verifies.
  recover(row: LiveRunContinuationRecord) {
    return this.db.transaction(() => {
      this.requireBoot();
      const active = this.db.prepare(`SELECT c.contract_id,c.phase,c.terminal_at FROM run_contracts c
        JOIN live_contract_bindings b USING(contract_id,task_id,coordinator_id)
        JOIN live_run_continuations l USING(task_id,coordinator_id)
        WHERE l.task_id=? AND l.coordinator_id=? AND l.allocation_id IS ? AND l.state='dispatching'
          AND c.run_id IS l.run_id AND l.run_id IS ?`).get(row.taskId, row.coordinatorId, row.allocationId ?? null, row.runId ?? null) as { contract_id: string; phase: string; terminal_at: string | null } | undefined;
      if (!active) return false;
      if (active.terminal_at) {
        const view = this.describe(row).verification;
        return (active.phase === "passed" && view.status === "passed")
          || (active.phase === "accepted_by_human" && view.status === "unverified" && "human" in view && view.human === "approve");
      }
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE run_attempts SET state='interrupted',finished_at=? WHERE state='running'
        AND stage_id IN (SELECT stage_id FROM run_stages WHERE contract_id=?)`).run(now, active.contract_id);
      this.db.prepare("UPDATE run_stages SET state='failed',finished_at=? WHERE contract_id=? AND state='running'")
        .run(now, active.contract_id);
      this.db.prepare("UPDATE run_gate_decisions SET state='expired' WHERE contract_id=? AND state='pending'")
        .run(active.contract_id);
      this.db.prepare(`UPDATE run_contracts SET phase='cancelled',outcome='incomplete',generation=generation+1,
        terminal_at=?,updated_at=? WHERE contract_id=?`).run(now, now, active.contract_id);
      return false;
    }).immediate();
  }

  laneVerification(id: string, taskId: string, coordinatorId: string) {
    try {
      const bound = this.current(taskId, coordinatorId);
      if (bound?.id === id) return readVerification(this.db, bound);
    } catch { /* Corrupt contract. Never display the manifest's cached result. */ }
    return { status: "stale" };
  }

  lanes(bound: BoundContract) {
    return new LaneDecisions(this.db, this.boot, bound);
  }

  current(taskId: string, coordinatorId: string) {
    const json = this.db.prepare("SELECT task_json FROM live_run_continuations WHERE task_id=? AND coordinator_id=?")
      .pluck().get(taskId, coordinatorId);
    if (!json) return;
    const task = JSON.parse(String(json)) as LiveRunTaskPayload;
    return this.load(task, "dual_lane");
  }

  decide(input: unknown) {
    this.requireBoot();
    return decideGate(this.db, input, this.boot);
  }

  describe(row: LiveRunContinuationRecord) {
    try {
      const bound = this.load(row.task, row.mode);
      if (!bound) return { ...row, execution: row.state, verification: { status: "unverified" }, human: "unknown" };
      const verification = readVerification(this.db, bound);
      const gate = gateStatus(this.db, bound.id);
      return { ...row, verification, gate, execution: verification.patch ? "completed" : row.state,
        human: gate?.decision ?? gate?.state ?? verification.human ?? "unknown" };
    } catch {
      return { ...row, verification: { status: "stale", reason: "Evidence unavailable or corrupt" }, human: "unknown" };
    }
  }

  // Delivery to the separate ledger is retryable without redispatching a role.
  projectPending() {
    const rows = this.db.prepare("SELECT run_id,phase FROM run_contracts WHERE projection_pending=1 LIMIT 100")
      .all() as Array<{ run_id: string; phase: string }>;
    for (const row of rows) {
      try {
        this.requireBoot();
        const ledger = getRunLedger();
        const state = ["passed", "accepted_by_human"].includes(row.phase) ? "completed" : "failed";
        if (ledger.getRun(row.run_id)?.currentState !== state) {
          ledger.transitionRun({ runId: row.run_id, nextState: state, at: new Date().toISOString() });
        }
        this.db.prepare("UPDATE run_contracts SET projection_pending=0 WHERE run_id=?").run(row.run_id);
      } catch (error) {
        logger.warn("Pending contract ledger projection: " + String(error));
      }
    }
  }

  private requireBoot() {
    if (Number(this.db.prepare("SELECT value FROM meta WHERE key='boot_generation'").pluck().get()) !== this.boot) {
      throw Error("Stale orchestration boot");
    }
  }
}
