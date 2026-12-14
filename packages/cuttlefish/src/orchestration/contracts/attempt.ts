import { setTimeout as delay } from "node:timers/promises";
import { openGate, gateEvidence, gateLifetime, gateStatus, reviewBlocker } from "./gates.js";
import type { OrchestrationRunSession } from "../run-mode.js";
import type { Verification } from "./verification.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { applyPatchToGitWorkspace, patchWorktree, type WorktreeHandle } from "../worktree.js";
import { patchDigest } from "../lane-selection.js";
import { revisionPatch, requireRevisedPatch } from "./revisions.js";
import type { Lease, OrchestrationConfig } from "../types.js";
import { authorize, captureSource, payloadHash } from "./admission.js";
import { checkPatch, policy } from "./checks.js";
import { readVerification, retainedPatchIntact, type Receipt } from "./verification.js";
import type { BoundContract } from "./store.js";
import { canTransitionContractPhase, type ContractPhase } from "./state-machine.js";

export class ContractAttempt {
  private token = randomUUID();
  private attempt = randomUUID();
  private generation = 0;
  private stage = "";
  private drift?: string;
  private heartbeatAt = "";
  private lost = false;
  private role?: { lease: Lease; session: string };
  private implementation?: Receipt;
  private initialDigest?: string;
  priorFindings?: import("./review-findings.js").PriorFindings;

  constructor(private db: Database.Database, private boot: number,
    readonly bound: BoundContract & { runId: string }, private allocation: string) {}

  start() {
    this.db.transaction(() => {
      this.owner();
      this.transition("accepted", "preparing");
      this.transition("preparing", "executing");
      this.claim(this.bound.contract.mode === "dual_lane" ? "implement_openai" : "implement");
    }).immediate();
  }

  prepare(handle: WorktreeHandle, config: OrchestrationConfig) {
    const { contract, digest } = this.bound;
    authorize(contract);
    const source = captureSource(contract, config);
    if (source.source.headCommit !== handle.baseRevision) throw Error("Worktree base mismatch");
    if (source.digest !== digest) {
      if (contract.sourceDriftPolicy === "block" || contract.mode === "dual_lane") throw Error("Stale source or policy");
      this.drift = "Source changed since admission";
    }
    this.heartbeat();
    const revision = contract.review ? revisionPatch(this.db, this.bound) : undefined;
    const initialPatch = revision?.patch ?? source.patch;
    this.priorFindings = revision?.prior;
    this.initialDigest = patchDigest(initialPatch);
    if (initialPatch.length) applyPatchToGitWorkspace(handle.path, initialPatch);
    if (!patchWorktree(handle).equals(initialPatch)) throw Error("Cannot reproduce source in isolated worktree");
  }

  beginRole(session: string, lease: Lease) {
    this.db.transaction(() => {
      authorize(this.bound.contract);
      this.heartbeat();
      this.requireDependencies();
      if (!this.db.prepare(`UPDATE run_attempts SET session_id=?,worker_id=?,lease_id=?,input_manifest_sha256=?
        WHERE attempt_id=? AND session_id IS NULL AND worker_id IS NULL AND lease_id IS NULL`)
        .run(session, lease.workerId, lease.leaseId, this.implementation?.patch ?? this.initialDigest ?? null, this.attempt).changes) {
        throw Error("Role already dispatched");
      }
      this.role = { lease, session };
      this.requireLease();
    }).immediate();
    // This monitors the contract claim. Only active gateway turns renew
    // scheduler leases, including the reservations for later roles.
    const timer = setInterval(() => {
      try { this.heartbeat(); } catch { this.lost = true; clearInterval(timer); }
    }, 500);
    return () => clearInterval(timer);
  }

  private requireLease() {
    if (!this.role) return;
    const { lease, session } = this.role;
    const { contract } = this.bound;
    const active = this.db.prepare(`SELECT 1 FROM run_attempts a JOIN leases l USING(lease_id,worker_id)
      JOIN allocation_leases j USING(allocation_id,lease_id)
      WHERE a.attempt_id=? AND a.session_id=? AND a.allocation_id=? AND l.lease_id=? AND l.worker_id=?
        AND l.task_id=? AND l.coordinator_id=? AND l.role=? AND l.state='running'
        AND julianday(l.lease_expires_at)>julianday(?)`)
      .get(this.attempt, session, this.allocation, lease.leaseId, lease.workerId,
        contract.taskId, contract.coordinatorId, lease.role, new Date().toISOString());
    if (!active) throw Error("Lost role lease");
  }

  beginSecondLane() {
    this.db.transaction(() => this.claim("implement_anthropic")).immediate();
  }

  finishImplementation(lane: string, patch: Buffer, file: string, session: OrchestrationRunSession, failed: boolean) {
    const { id, revision, runId, digest, contract } = this.bound;
    if (this.stage !== (contract.mode === "dual_lane" ? "implement_" + lane : "implement")) throw Error("Wrong lane owner");
    const receipt: Receipt = { contractId: id, revision, runId, source: digest, patch: patchDigest(patch),
      stage: this.stage, attempt: this.attempt, session: session.sessionId, lane, path: file, policy, checks: [],
      provenance: session.provenance, execution: failed ? "failed" : undefined };
    const evaluate = failed && session.evaluationEligible && contract.mode === "single_worker" && !contract.humanGates.length
      && !!contract.validation?.steps.length && !!patch.length && receipt.patch !== this.initialDigest;
    if (!retainedPatchIntact(receipt)) throw Error("Exported patch changed");
    if (!failed && contract.review) requireRevisedPatch(this.db, this.bound, patch);
    this.db.transaction(() => this.finish(receipt, !failed || !!evaluate)).immediate();
    if (contract.mode !== "dual_lane") this.implementation = receipt;
    return !!evaluate;
  }

  private advance(from: ContractPhase, to: ContractPhase, stage: string, afterClaim?: () => void) {
    const previous = this.generation;
    try {
      this.db.transaction(() => {
        this.transition(from, to);
        this.claim(stage);
        afterClaim?.();
      }).immediate();
    } catch (error) {
      // SQLite rolled the transition back. Retain the prior generation
      // so interruption can still close the gap between completed stages.
      this.generation = previous;
      throw error;
    }
  }

  beginReview() {
    this.advance("executing", "reviewing", "review");
  }

  finishReview(worker: OrchestrationRunSession, reviewer: OrchestrationRunSession, failed: boolean): Verification | undefined {
    const receipt = this.implementation!;
    if (!retainedPatchIntact(receipt)) throw Error("Stale review patch");
    const bytes = fs.readFileSync(receipt.path);
    if (patchDigest(bytes) !== receipt.patch) throw Error("Stale review patch");
    if (this.priorFindings && canonicalSha256(revisionPatch(this.db, this.bound)?.prior ?? null) !== canonicalSha256(this.priorFindings)) {
      throw Error("Prior review evidence changed");
    }
    const blocker = failed ? "Review execution failed" : reviewBlocker(this.bound.contract.review!, worker, reviewer, bytes, this.priorFindings);
    this.db.transaction(() => {
      this.finish({ ...receipt, attempt: this.attempt, stage: this.stage, session: reviewer.sessionId,
        provenance: reviewer.provenance, execution: failed ? "failed" : undefined, reason: blocker }, !blocker);
      this.db.prepare("UPDATE run_stages SET state='skipped' WHERE contract_id=? AND stage_key='revise'").run(this.bound.id);
      if (blocker) this.transition("reviewing", "failed", failed ? "incomplete" : "failed");
    }).immediate();
    if (failed) return { status: "incomplete", execution: "failed", patch: receipt.patch, reason: blocker };
    if (blocker) return { status: "failed", failedStage: "review", patch: receipt.patch, reason: blocker };
  }

  beginComparison() {
    this.advance("executing", "comparing", "compare");
  }

  async compare(lanes: Array<{ id: string; handle: WorktreeHandle; patch: Buffer }>) {
    const { id, revision, runId, contract, digest } = this.bound;
    const control = new AbortController();
    const timer = setInterval(() => { try { this.heartbeat(); } catch { control.abort(); } }, 500);
    try {
      const result: Array<{ lane: string; patch: string; checks: Receipt['checks'] }> = [];
      for (const lane of lanes) {
        this.heartbeat();
        authorize(contract);
        const checks = await checkPatch(contract.cwd!, lane.handle.baseRevision!, lane.patch, contract.validation!.steps, control.signal);
        result.push({ lane: lane.id, patch: patchDigest(lane.patch), checks });
      }
      if (control.signal.aborted || lanes.some(l => !patchWorktree(l.handle).equals(l.patch))) throw Error("Stale comparison");
      this.db.transaction(() => {
        this.finish({ contractId: id, revision, runId, source: digest, patch: canonicalSha256(result),
          stage: this.stage, attempt: this.attempt, session: "", lane: "comparison", path: "", policy,
          checks: result.flatMap(r => r.checks) }, true);
        this.transition("comparing", "awaiting_human");
      }).immediate();
      return result;
    } finally { clearInterval(timer); }
  }

  private async awaitApproval(phase: ContractPhase, config: OrchestrationConfig, handle: WorktreeHandle,
    patch: Buffer): Promise<Verification | undefined> {
    const { id, contract, digest } = this.bound;
    const gate = contract.humanGates[0];
    const receipt = this.implementation!;
    this.advance(phase, "awaiting_human", gate.id, () => openGate(this.db, gate, receipt));
    let decision;
    do {
      await delay(300);
      this.heartbeat();
      decision = gateStatus(this.db, id);
    } while (decision?.state === "pending" && Date.now() - Date.parse(decision.createdAt) < gateLifetime);
    const choice = decision?.state === "resolved" ? decision.decision ?? "expired" : "expired";
    authorize(contract);
    const current = choice === "approve" && decision?.patch === receipt.patch
      && retainedPatchIntact(receipt) && patchWorktree(handle).equals(patch)
      && captureSource(contract, config).digest === digest && !this.drift;
    const humanOnly = contract.completionPolicy === "human_acceptance";
    const afterChecks = gate.afterStage === "validate";
    return this.db.transaction((): Verification | undefined => {
      if (choice === "expired") this.db.prepare("UPDATE run_gate_decisions SET state='expired' WHERE contract_id=? AND state='pending'").run(id);
      // An approval can outlive its evidence while the worker is polling.
      // Rebuild the chain under the same lock as the terminal transition.
      let matches = false;
      if (current && decision?.evidence) {
        try { matches = decision.evidence === gateEvidence(this.db, gate, receipt); }
        catch { /* Missing, expired or corrupt prerequisites invalidate approval. */ }
      }
      this.finish({ ...receipt, provenance: undefined, stage: this.stage, attempt: this.attempt, human: choice }, matches);
      const view = matches ? readVerification(this.db, this.bound) : undefined;
      const expected = humanOnly ? "unverified" : afterChecks ? "passed" : "incomplete";
      if (view?.human !== "approve" || view.status !== expected) {
        this.transition("awaiting_human", "failed", "incomplete");
        return { status: "incomplete", human: choice, patch: receipt.patch, checks: view?.checks, reason: "Gate blocked or stale" };
      }
      if (humanOnly) this.transition("awaiting_human", "accepted_by_human", "unverified");
      else if (afterChecks) this.transition("awaiting_human", "passed", "passed");
      else return;
      return view;
    }).immediate();
  }

  async validate(config: OrchestrationConfig, handle: WorktreeHandle, patch: Buffer): Promise<Verification> {
    const { contract, digest } = this.bound;
    const receipt = this.implementation!;
    let phase: ContractPhase = contract.review ? "reviewing" : "executing";
    const gate = contract.humanGates[0];
    const afterChecks = gate?.afterStage === "validate";
    if (gate && !afterChecks) {
      const terminal = await this.awaitApproval(phase, config, handle, patch);
      if (terminal) return terminal;
      phase = "awaiting_human";
    }
    this.advance(phase, "validating", "validate");
    const validation = { ...receipt, provenance: undefined, stage: this.stage, attempt: this.attempt, reason: this.drift };
    const control = new AbortController();
    const timer = setInterval(() => {
      try { this.heartbeat(); } catch { control.abort(); }
    }, 500);
    try {
      authorize(contract);
      this.heartbeat();
      validation.checks = await checkPatch(contract.cwd!, handle.baseRevision!, patch, contract.validation!.steps, control.signal);
      if (control.signal.aborted || captureSource(contract, config).digest !== digest
        || !fs.readFileSync(receipt.path).equals(patch) || !patchWorktree(handle).equals(patch)) {
        validation.reason = "Validation inputs changed or interrupted";
      }
    } catch {
      validation.reason = "Check unavailable or authorization changed";
    } finally { clearInterval(timer); }
    const terminal = this.db.transaction(() => {
      const passed = !validation.reason && !!validation.checks.length && validation.checks.length === contract.validation!.steps.length
        && validation.checks.every(check => check.status === "passed" && check.exit === 0 && !check.signal && check.diagnostic === "ok");
      this.finish(validation, passed);
      const view = readVerification(this.db, this.bound);
      if (afterChecks && passed && !view.execution && !view.reason && view.status === "incomplete"
        && view.checks?.length === validation.checks.length) return;
      this.transition("validating", !receipt.execution && view.status === "passed" ? "passed" : "failed", view.status);
      return view;
    }).immediate();
    if (terminal) return terminal;
    const approved = await this.awaitApproval("validating", config, handle, patch);
    if (!approved) throw Error("Missing post-validation decision");
    return approved;
  }

  interrupt() {
    this.db.transaction(() => {
      this.owner();
      const now = new Date().toISOString();
      const interrupted = this.db.prepare(`UPDATE run_attempts SET state='interrupted',finished_at=? WHERE attempt_id=?
        AND stage_id=? AND state='running' AND allocation_id=? AND boot_generation=? AND claim_token_hash=?
        AND EXISTS (SELECT 1 FROM run_stages s WHERE s.stage_id=run_attempts.stage_id AND s.state='running'
          AND s.attempt_count=run_attempts.attempt_number AND s.generation=1)`)
        .run(now, this.attempt, this.stageId(), this.allocation, this.boot, canonicalSha256(this.token));
      if (interrupted.changes) {
        this.db.prepare("UPDATE run_stages SET state='failed',finished_at=? WHERE stage_id=? AND state='running'")
          .run(now, this.stageId());
        this.clearStage();
      }
      const phase = this.db.prepare("SELECT phase FROM run_contracts WHERE contract_id=? AND active_stage_id IS NULL")
        .pluck().get(this.bound.id) as ContractPhase | undefined;
      if (!phase) throw Error("Lost stage claim");
      this.db.prepare("UPDATE run_gate_decisions SET state='expired' WHERE contract_id=? AND state='pending'").run(this.bound.id);
      this.transition(phase, "cancelled", "incomplete");
    }).immediate();
  }

  private clearStage() {
    if (!this.db.prepare("UPDATE run_contracts SET active_stage_id=NULL WHERE contract_id=? AND active_stage_id=?")
      .run(this.bound.id, this.stageId()).changes) throw Error("Lost active stage");
  }

  private stageId() { return this.bound.id + "/" + this.stage; }

  private owner() {
    const { id, contract, runId } = this.bound;
    const active = this.db.prepare(`SELECT l.task_json,b.payload_sha256,c.contract_json,c.compiled_graph_json,c.source_snapshot_json
      FROM live_run_continuations l JOIN live_contract_bindings b USING(task_id,coordinator_id)
      JOIN run_contracts c USING(contract_id,task_id,coordinator_id)
      WHERE c.revision=? AND c.contract_sha256=? AND c.compiled_graph_sha256=? AND c.source_snapshot_sha256=?
        AND b.contract_id=? AND l.run_id=? AND l.state='dispatching' AND l.allocation_id=?
        AND l.task_id=? AND l.coordinator_id=? AND l.boot_generation=?
        AND json_extract(l.task_json,'$.contractId')=? AND (SELECT value FROM meta WHERE key='boot_generation')=?`)
      .get(this.bound.revision, canonicalSha256(contract), canonicalSha256(this.bound.graph), this.bound.digest,
        id, runId, this.allocation, contract.taskId, contract.coordinatorId, this.boot, id, String(this.boot)) as Record<string, string> | undefined;
    if (!active || payloadHash(JSON.parse(active.task_json)) !== active.payload_sha256
      || canonicalSha256(JSON.parse(active.contract_json)) !== canonicalSha256(contract)
      || canonicalSha256(JSON.parse(active.compiled_graph_json)) !== canonicalSha256(this.bound.graph)
      || canonicalSha256(JSON.parse(active.source_snapshot_json)) !== this.bound.digest) throw Error("Lost validation owner");
  }

  private transition(from: ContractPhase, to: ContractPhase, outcome?: string) {
    const now = new Date().toISOString();
    if (!canTransitionContractPhase(from, to) || !this.db.prepare(`UPDATE run_contracts SET phase=?,generation=generation+1,
      boot_generation=?,run_id=?,updated_at=?,outcome=?,terminal_at=?,projection_pending=?
      WHERE contract_id=? AND revision=? AND phase=? AND generation=?`).run(to, this.boot, this.bound.runId,
      now, outcome ?? null, outcome ? now : null, Number(!!outcome), this.bound.id, this.bound.revision, from, this.generation).changes) {
      throw Error("Invalid contract transition");
    }
    this.generation++;
  }

  private requireDependencies() {
    const stage = this.bound.graph.stages.find(s => s.id === this.stage);
    if (!stage || !this.db.prepare(`SELECT 1 FROM run_stages WHERE stage_id=? AND stage_key=?
        AND contract_id=? AND definition_sha256=? AND definition_json=?`)
      .get(this.stageId(), this.stage, this.bound.id, canonicalSha256(stage), JSON.stringify(stage))) throw Error("Invalid stage");
    if (stage.dependsOn.length && (stage.dependsOn.some(key => !this.db.prepare(`SELECT 1 FROM run_stages
        WHERE contract_id=? AND stage_key=? AND state='succeeded'`).get(this.bound.id, key))
      || readVerification(this.db, this.bound).status !== "incomplete")) throw Error("Missing or stale dependency");
  }

  private claim(stage: string) {
    this.owner();
    authorize(this.bound.contract);
    this.stage = stage;
    this.role = undefined;
    this.requireDependencies();
    if (!this.db.prepare(`UPDATE run_contracts SET active_stage_id=? WHERE contract_id=? AND active_stage_id IS NULL
      AND generation=? AND boot_generation=? AND revision=?`).run(this.stageId(), this.bound.id, this.generation,
      this.boot, this.bound.revision).changes) throw Error("Lost contract generation");
    this.attempt = randomUUID();
    this.token = randomUUID();
    const now = new Date().toISOString();
    this.heartbeatAt = now;
    if (!this.db.prepare(`UPDATE run_stages SET state='running',generation=1,attempt_count=1,started_at=?
      WHERE stage_id=? AND state='pending' AND generation=0`).run(now, this.stageId()).changes) throw Error("Stage unavailable");
    this.db.prepare(`INSERT INTO run_attempts
      (attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,allocation_id,state,started_at,last_heartbeat_at)
      VALUES (?,?,1,?,?,?,'running',?,?)`).run(this.attempt, this.stageId(), this.boot, canonicalSha256(this.token), this.allocation, now, now);
  }

  private heartbeat() {
    this.db.transaction(() => {
      this.owner();
      const now = new Date().toISOString();
      this.requireLease();
      if (this.lost || Date.now() - Date.parse(this.heartbeatAt) > 60_000) throw Error("Lost stage heartbeat");
      const active = this.db.prepare(`UPDATE run_attempts SET last_heartbeat_at=?
        WHERE attempt_id=? AND state='running' AND boot_generation=? AND claim_token_hash=? AND stage_id=?
        AND last_heartbeat_at=? AND allocation_id=? AND attempt_number=1
        AND EXISTS (SELECT 1 FROM run_stages s JOIN run_contracts c USING(contract_id)
          WHERE s.stage_id=? AND c.active_stage_id=s.stage_id AND s.generation=1 AND s.attempt_count=1 AND s.state='running' AND c.generation=? AND c.revision=?
            AND c.boot_generation=? AND c.run_id=? AND c.source_snapshot_sha256=?)`).run(now,
        this.attempt, this.boot, canonicalSha256(this.token), this.stageId(), this.heartbeatAt, this.allocation, this.stageId(), this.generation,
        this.bound.revision, this.boot, this.bound.runId, this.bound.digest);
      if (!active.changes) throw Error("Lost stage claim");
      this.heartbeatAt = now;
      this.db.prepare("UPDATE live_run_continuations SET updated_at=? WHERE allocation_id=? AND run_id=?")
        .run(now, this.allocation, this.bound.runId);
    }).immediate();
  }

  private finish(receipt: Receipt, ok: boolean) {
    this.heartbeat();
    const stage = this.bound.graph.stages.find(s => s.id === this.stage);
    if (!stage || (stage.roleId && (!this.role || receipt.session !== this.role.session))) throw Error("Wrong role session");
    const now = new Date().toISOString();
    const state = ok ? "succeeded" : "failed";
    const data = JSON.stringify(receipt);
    this.db.prepare(`INSERT INTO run_evidence
      (evidence_id,contract_id,stage_id,attempt_id,kind,origin,schema_version,content_sha256,bytes,metadata_json,created_at)
      VALUES (?,?,?,?,?,'host','1',?,?,?,?)`).run(this.attempt, this.bound.id, this.stageId(), this.attempt,
      stage.kind === "implement" ? "workspace_diff" : stage.kind === "review" ? "parsed_review" : "validation",
      canonicalSha256(receipt), Buffer.byteLength(data), data, now);
    this.db.prepare(`UPDATE run_attempts SET state=?,finished_at=?,session_id=?,output_manifest_sha256=?
      WHERE attempt_id=?`).run(state, now, receipt.session, receipt.patch, this.attempt);
    this.db.prepare("UPDATE run_stages SET state=?,finished_at=? WHERE stage_id=?").run(state, now, this.stageId());
    this.clearStage();
  }
}
