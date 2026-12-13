import { setTimeout as delay } from "node:timers/promises";
import { openGate, gateLifetime, gateStatus, reviewBlocker } from "./gates.js";
import type { OrchestrationRunSession } from "../run-mode.js";
import type { Verification } from "./verification.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { applyPatchToGitWorkspace, patchWorktree, type WorktreeHandle } from "../worktree.js";
import { patchDigest } from "../lane-selection.js";
import type { OrchestrationConfig } from "../types.js";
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
    if (source.patch.length) applyPatchToGitWorkspace(handle.path, source.patch);
    if (!patchWorktree(handle).equals(source.patch)) throw Error("Cannot reproduce source in isolated worktree");
  }

  finishLane(lane: "openai" | "anthropic", patch: Buffer, file: string, session: string) {
    const { id, revision, runId, digest } = this.bound;
    if (this.stage !== "implement_" + lane) throw Error("Wrong lane owner");
    this.db.transaction(() => {
      this.finish({ contractId: id, revision, runId, source: digest, patch: patchDigest(patch),
        stage: this.stage, attempt: this.attempt, session, lane, path: file, policy, checks: [] }, true);
      if (lane === "openai") this.claim("implement_anthropic");
      else {
        this.transition("executing", "comparing");
        this.claim("compare");
      }
    }).immediate();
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

  async validate(config: OrchestrationConfig, handle: WorktreeHandle, patch: Buffer, file: string,
    worker: OrchestrationRunSession, reviewer?: OrchestrationRunSession): Promise<Verification> {
    const session = worker.sessionId;
    const { id, revision, runId, contract, digest } = this.bound;
    const receipt: Receipt = { contractId: id, revision, runId, source: digest, patch: patchDigest(patch),
      stage: this.stage, attempt: this.attempt, session, lane: handle.lane, path: file, policy, checks: [] };
    this.db.transaction(() => {
      this.finish(receipt, true);
    }).immediate();
    let phase: ContractPhase = "executing";
    const gate = contract.humanGates[0];
    if (contract.review) {
      phase = "reviewing";
      const blocker = reviewer ? reviewBlocker(contract.review, worker, reviewer, receipt.patch) : "Reviewer unavailable";
      this.db.transaction(() => {
        this.owner();
        this.transition("executing", "reviewing");
        this.claim("review");
        this.finish({ ...receipt, attempt: this.attempt, stage: this.stage, session: reviewer?.sessionId ?? "", reason: blocker }, !blocker);
        this.db.prepare("UPDATE run_stages SET state='skipped' WHERE contract_id=? AND stage_key='revise'").run(id);
        if (blocker) this.transition("reviewing", "failed", "failed");
      }).immediate();
      if (blocker) return { status: "failed", patch: receipt.patch, reason: blocker };
    }
    if (gate) {
      phase = "awaiting_human";
      this.db.transaction(() => {
        this.owner();
        this.transition("executing", "awaiting_human");
        this.claim(gate.id);
        openGate(this.db, gate, receipt);
      }).immediate();
      let decision;
      do {
        await delay(300);
        this.heartbeat();
        decision = gateStatus(this.db, id);
      } while (decision?.state === "pending" && Date.now() - Date.parse(decision.createdAt) < gateLifetime);
      const choice = decision?.state === "resolved" ? decision.decision ?? "expired" : "expired";
      authorize(contract);
      const matches = choice === "approve" && decision?.evidence === canonicalSha256(receipt) && decision.patch === receipt.patch
        && retainedPatchIntact(receipt) && patchWorktree(handle).equals(patch)
        && captureSource(contract, config).digest === digest && !this.drift;
      const humanOnly = contract.completionPolicy === "human_acceptance";
      const approved = this.db.transaction(() => {
        if (choice === "expired") this.db.prepare("UPDATE run_gate_decisions SET state='expired' WHERE contract_id=? AND state='pending'").run(id);
        this.finish({ ...receipt, stage: this.stage, attempt: this.attempt, human: choice }, matches);
        // An approval can outlive its evidence while the worker is polling.
        // Rebuild the chain under the same lock as the terminal transition.
        const view = matches ? readVerification(this.db, this.bound) : undefined;
        const accepted = view?.human === "approve" && view.status === (humanOnly ? "unverified" : "incomplete");
        if (!accepted) this.transition("awaiting_human", "failed", "incomplete");
        else if (humanOnly) this.transition("awaiting_human", "accepted_by_human", "unverified");
        return accepted;
      }).immediate();
      if (!approved || humanOnly) return { status: approved ? "unverified" : "incomplete", human: choice,
        patch: receipt.patch, reason: approved ? "Human accepted · Tests unknown" : "Gate blocked or stale" };
    }
    this.db.transaction(() => {
      this.owner();
      this.transition(phase, "validating");
      this.claim("validate");
    }).immediate();
    const validation = { ...receipt, stage: this.stage, attempt: this.attempt, reason: this.drift };
    const control = new AbortController();
    const timer = setInterval(() => {
      try { this.heartbeat(); } catch { control.abort(); }
    }, 500);
    try {
      authorize(contract);
      this.heartbeat();
      validation.checks = await checkPatch(contract.cwd!, handle.baseRevision!, patch, contract.validation!.steps, control.signal);
      if (control.signal.aborted || captureSource(contract, config).digest !== digest
        || !fs.readFileSync(file).equals(patch) || !patchWorktree(handle).equals(patch)) {
        validation.reason = "Validation inputs changed or interrupted";
      }
    } catch {
      validation.reason = "Check unavailable or authorization changed";
    } finally { clearInterval(timer); }
    return this.db.transaction(() => {
      this.finish(validation, !validation.reason && !!validation.checks.length
        && validation.checks.every(check => check.status === "passed"));
      const view = readVerification(this.db, this.bound);
      this.transition("validating", view.status === "passed" ? "passed" : "failed", view.status);
      return view;
    }).immediate();
  }

  interrupt() {
    this.db.transaction(() => {
      this.heartbeat();
      this.db.prepare("UPDATE run_attempts SET state='interrupted',finished_at=? WHERE attempt_id=?")
        .run(new Date().toISOString(), this.attempt);
      this.db.prepare("UPDATE run_stages SET state='failed' WHERE stage_id=?").run(this.stageId());
      const phase = this.db.prepare("SELECT phase FROM run_contracts WHERE contract_id=?").pluck().get(this.bound.id) as ContractPhase;
      this.transition(phase, "cancelled", "incomplete");
    }).immediate();
  }

  private stageId() { return this.bound.id + "/" + this.stage; }

  private owner() {
    const { id, contract, runId } = this.bound;
    const active = this.db.prepare(`SELECT l.task_json,b.payload_sha256,c.contract_json,c.compiled_graph_json,c.source_snapshot_json
      FROM live_run_continuations l JOIN live_contract_bindings b USING(task_id,coordinator_id)
      JOIN run_contracts c USING(contract_id,task_id,coordinator_id)
      WHERE b.contract_id=? AND l.run_id=? AND l.state='dispatching' AND l.allocation_id=?
        AND l.task_id=? AND l.coordinator_id=? AND l.boot_generation=?
        AND json_extract(l.task_json,'$.contractId')=? AND (SELECT value FROM meta WHERE key='boot_generation')=?`)
      .get(id, runId, this.allocation, contract.taskId, contract.coordinatorId, this.boot, id, String(this.boot)) as Record<string, string> | undefined;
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

  private claim(stage: string) {
    this.stage = stage;
    this.attempt = randomUUID();
    this.token = randomUUID();
    const now = new Date().toISOString();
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
      const active = this.db.prepare(`UPDATE run_attempts SET last_heartbeat_at=?
        WHERE attempt_id=? AND state='running' AND boot_generation=? AND claim_token_hash=? AND stage_id=?
        AND EXISTS (SELECT 1 FROM run_stages s JOIN run_contracts c USING(contract_id)
          WHERE s.stage_id=? AND s.generation=1 AND s.state='running' AND c.generation=? AND c.revision=?
            AND c.boot_generation=? AND c.run_id=? AND c.source_snapshot_sha256=?)`).run(now,
        this.attempt, this.boot, canonicalSha256(this.token), this.stageId(), this.stageId(), this.generation,
        this.bound.revision, this.boot, this.bound.runId, this.bound.digest);
      if (!active.changes) throw Error("Lost stage claim");
      this.db.prepare("UPDATE live_run_continuations SET updated_at=? WHERE allocation_id=? AND run_id=?")
        .run(now, this.allocation, this.bound.runId);
    }).immediate();
  }

  private finish(receipt: Receipt, ok: boolean) {
    this.heartbeat();
    const now = new Date().toISOString();
    const state = ok ? "succeeded" : "failed";
    const data = JSON.stringify(receipt);
    this.db.prepare(`INSERT INTO run_evidence
      (evidence_id,contract_id,stage_id,attempt_id,kind,origin,schema_version,content_sha256,bytes,metadata_json,created_at)
      VALUES (?,?,?,?,?,'host','1',?,?,?,?)`).run(this.attempt, this.bound.id, this.stageId(), this.attempt,
      this.stage === "implement" ? "workspace_diff" : "validation", canonicalSha256(receipt), Buffer.byteLength(data), data, now);
    this.db.prepare(`UPDATE run_attempts SET state=?,finished_at=?,session_id=?,output_manifest_sha256=?
      WHERE attempt_id=?`).run(state, now, receipt.session, receipt.patch, this.attempt);
    this.db.prepare("UPDATE run_stages SET state=?,finished_at=? WHERE stage_id=?").run(state, now, this.stageId());
  }
}
