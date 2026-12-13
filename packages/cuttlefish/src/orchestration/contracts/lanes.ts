import fs from "node:fs";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { DualLaneManifest } from "../dual-lane-state.js";
import { readDualLaneManifest, updateDualLaneManifest } from "../dual-lane-state.js";
import { gitHeadRevision, patchGitWorkspace } from "../worktree.js";
import { patchDigest } from "../lane-selection.js";
import type { OrchestrationStore } from "../store.js";
import type { BoundContract } from "./store.js";
import { authorize } from "./admission.js";
import { checkMatches, checkPatch, policy, type CheckObservation } from "./checks.js";
import { currentHostEvidence, readVerification, type Receipt } from "./verification.js";

export function laneBinding(manifest: DualLaneManifest, store?: OrchestrationStore) {
  const bound = store?.contracts.current(manifest.taskId, manifest.coordinatorId);
  if (manifest.contractId !== bound?.id) throw Error("Missing or stale lane contract");
  if (!bound) return;
  authorize(bound.contract);
  if (!bound.head || manifest.lanes.some(l => l.worktree.baseRevision !== bound.head)
    || gitHeadRevision(manifest.baseCwd) !== bound.head) throw Error("Changed comparison base");
  if (fs.realpathSync(bound.contract.cwd!) !== manifest.baseCwd || !bound.runId) throw Error("Changed application target");
  return bound;
}

export class LaneDecisions {
  private readonly token = randomUUID();
  private readonly validation = randomUUID();
  private application = "";
  private heartbeatAt = "";
  private generation = 0;
  private lost = false;

  constructor(private db: Database.Database, private boot: number, private bound: BoundContract) {}

  private guard(stage: string, expected: string) {
    const { id, revision, runId } = this.bound;
    const row = this.db.prepare(`SELECT 1 FROM run_contracts c JOIN live_contract_bindings b USING(contract_id)
      JOIN run_stages s USING(contract_id) WHERE contract_id=? AND c.revision=? AND c.run_id=? AND c.phase=?
      AND s.stage_key=? AND s.state='pending' AND s.generation=0 AND (SELECT value FROM meta WHERE key='boot_generation')=?`)
      .get(id, revision, runId, expected, stage, String(this.boot));
    if (!row) throw Error("Stale or replayed lane decision");
  }

  verify(manifest: DualLaneManifest, stage: "selection" | "apply") {
    if (stage === "apply" && this.application) this.heartbeat("apply");
    else this.guard(stage, "awaiting_human");
    // The manifest alone cannot authorize a checkout mutation. Recheck the
    // same receipt chain and operator decision that the dashboard displays.
    const view = readVerification(this.db, this.bound);
    if (view.status === "stale" || (stage === "apply" && view.human !== manifest.selectedLane)) {
      throw Error("Missing or stale lane evidence");
    }
    const rows = this.db.prepare(`SELECT e.metadata_json,e.content_sha256 FROM run_evidence e
      JOIN run_stages s ON s.stage_id=e.stage_id AND s.contract_id=e.contract_id
      JOIN run_attempts a ON a.stage_id=s.stage_id AND a.attempt_id=e.attempt_id AND a.attempt_number=s.attempt_count
      WHERE e.contract_id=? AND s.state='succeeded' AND a.state='succeeded'
        AND ${currentHostEvidence}`)
      .all(this.bound.id, new Date().toISOString()) as Array<{ metadata_json: string; content_sha256: string }>;
    const receipts = rows.map(row => {
      const receipt: Receipt = JSON.parse(row.metadata_json);
      if (canonicalSha256(receipt) !== row.content_sha256 || receipt.runId !== this.bound.runId
        || receipt.source !== this.bound.digest || receipt.revision !== this.bound.revision) throw Error("Corrupt comparison");
      return receipt;
    });
    const comparison = manifest.lanes.map(l => ({ lane: l.id, patch: l.patchDigest,
      checks: manifest.comparisonReport.laneSummaries.find(s => s.laneId === l.id)?.checks }));
    const steps = this.bound.contract.validation!.steps;
    const compared = receipts.find(r => r.stage === "compare");
    // A retained manifest may be internally consistent but refer to an
    // obsolete validator. Recheck both inputs before selection and apply.
    if (manifest.lanes.length !== 2 || compared?.patch !== canonicalSha256(comparison)
      || canonicalSha256(compared.checks) !== canonicalSha256(comparison.flatMap(l => l.checks))
      || comparison.some(l => !l.patch || !l.checks || l.checks.length !== steps.length
        || l.checks.some((check, i) => !checkMatches(steps[i], check, l.patch!, this.bound.head)))
      || manifest.lanes.some(l => !receipts.some(r => r.stage === "implement_" + l.id && r.patch === l.patchDigest
        && r.session === l.session.sessionId))) throw Error("Stale comparison");
    if (stage === "apply" && (!manifest.selectedLane || !receipts.some(r => r.stage === "selection"
      && r.lane === manifest.selectedLane && r.patch === manifest.lanes.find(l => l.id === r.lane)?.patchDigest))) throw Error("Select the winner first");
  }

  // The manifest is durable before cleanup. A retry may find either
  // side of the SQLite commit, but must never mint a second decision.
  ensureSelection(manifest: DualLaneManifest) {
    const pending = this.db.prepare("SELECT 1 FROM run_stages WHERE contract_id=? AND stage_key='selection' AND state='pending'")
      .get(this.bound.id);
    if (pending) this.record(manifest, "selection");
    else this.verify(manifest, "apply");
  }

  claimApply(manifest: DualLaneManifest, attempt: string) {
    this.db.transaction(() => {
      authorize(this.bound.contract);
      this.verify(manifest, "apply");
      this.application = attempt;
      this.claim("apply", attempt);
    }).immediate();
  }

  private claim(stage: "apply" | "validate", attempt: string) {
    const { id, graph } = this.bound;
    const key = id + "/" + stage;
    const definition = graph.stages.find(s => s.id === stage);
    const now = new Date().toISOString();
    if (!definition || !this.db.prepare(`UPDATE run_stages SET state='running',started_at=?,attempt_count=1,generation=1
      WHERE stage_id=? AND generation=0 AND state='pending' AND definition_json=? AND definition_sha256=?`)
      .run(now, key, JSON.stringify(definition), canonicalSha256(definition)).changes) throw Error("Lane stage unavailable");
    this.db.prepare(`INSERT INTO run_attempts
      (attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state,started_at,last_heartbeat_at)
      VALUES (?,?,1,?,?,'running',?,?)`).run(attempt, key, this.boot, canonicalSha256(this.token), now, now);
    this.generation = this.db.prepare(`UPDATE run_contracts SET active_stage_id=?,phase=?,boot_generation=?,
      generation=generation+1,updated_at=? WHERE contract_id=? RETURNING generation`)
      .pluck().get(key, stage === "apply" ? "applying" : "validating", this.boot, now, id) as number;
    this.heartbeatAt = now;
  }

  heartbeat(stage: "apply" | "validate" = "validate") {
    const { id, revision, runId } = this.bound;
    const now = new Date().toISOString();
    if (this.lost || Date.now() - Date.parse(this.heartbeatAt) > 60_000 ||
      !this.db.prepare(`UPDATE run_attempts SET last_heartbeat_at=? WHERE attempt_id=? AND boot_generation=?
      AND state='running' AND claim_token_hash=? AND stage_id=? AND last_heartbeat_at=? AND attempt_number=1 AND EXISTS (
        SELECT 1 FROM run_contracts c JOIN live_contract_bindings b USING(contract_id)
        JOIN run_stages s USING(contract_id) WHERE c.contract_id=? AND c.revision=? AND c.run_id=?
          AND c.phase=? AND c.generation=? AND c.boot_generation=? AND s.stage_id=run_attempts.stage_id
          AND c.active_stage_id=s.stage_id AND s.generation=1 AND s.attempt_count=1 AND s.state='running'
          AND (SELECT value FROM meta WHERE key='boot_generation')=?)`)
      .run(now, stage === "apply" ? this.application : this.validation, this.boot, canonicalSha256(this.token),
        id + "/" + stage, this.heartbeatAt, id, revision, runId, stage === "apply" ? "applying" : "validating",
        this.generation, this.boot, String(this.boot)).changes) {
      this.lost = true;
      throw Error("Lost lane " + stage + " claim");
    }
    this.heartbeatAt = now;
  }

  // A failed file write may leave a pending marker after Git has already
  // changed the checkout. Retain that marker, stop the owned attempt and
  // never reopen the stage for an automatic replay.
  interrupt() {
    if (!this.application) return;
    this.db.transaction(() => {
      const { id, revision, runId } = this.bound;
      const now = new Date().toISOString();
      const interrupted = this.db.prepare(`UPDATE run_attempts SET state='interrupted',finished_at=?
        WHERE attempt_id IN (?,?) AND state='running' AND boot_generation=? AND claim_token_hash=?
        AND EXISTS (SELECT 1 FROM run_contracts c JOIN live_contract_bindings b USING(contract_id)
          JOIN run_stages s USING(contract_id) WHERE c.contract_id=? AND c.revision=? AND c.run_id=?
          AND c.phase IN ('applying','validating') AND c.generation=? AND c.boot_generation=?
          AND s.stage_id=run_attempts.stage_id AND c.active_stage_id=s.stage_id AND s.generation=1
          AND s.attempt_count=run_attempts.attempt_number AND s.state='running'
          AND (SELECT value FROM meta WHERE key='boot_generation')=?) RETURNING stage_id`)
        .pluck().get(now, this.application, this.validation, this.boot, canonicalSha256(this.token), id, revision, runId,
          this.generation, this.boot, String(this.boot));
      if (!interrupted) return;
      this.db.prepare("UPDATE run_stages SET state='failed',finished_at=? WHERE stage_id=?").run(now, interrupted);
      this.db.prepare(`UPDATE run_contracts SET phase='failed',active_stage_id=NULL,outcome='incomplete',terminal_at=?,
        updated_at=?,generation=generation+1 WHERE contract_id=?`).run(now, now, id);
    }).immediate();
  }

  record(manifest: DualLaneManifest, stage: "selection" | "apply" | "validate", file = "", checks: CheckObservation[] = [], reason?: string) {
    return this.db.transaction(() => {
      const { id, revision, runId, digest } = this.bound;
      const lane = manifest.lanes.find(l => l.id === manifest.selectedLane);
      if (!lane?.patchDigest || !runId) throw Error("Missing selected patch");
      if (stage === "validate") this.heartbeat();
      else this.verify(manifest, stage);
      const attempt = stage === "validate" ? this.validation : stage === "apply" ? this.application : randomUUID();
      if (stage === "apply" && (!attempt || (manifest.appliedAttemptId ?? manifest.pendingApply?.attemptId) !== attempt)) {
        throw Error("Application attempt mismatch");
      }
      const key = id + "/" + stage;
      const now = new Date().toISOString();
      const receipt: Receipt = { contractId: id, revision, runId, source: digest, stage, attempt, session: lane.session.sessionId,
        patch: lane.patchDigest, lane: lane.id, path: file, policy, checks, reason };
      const state = reason || checks.some(c => c.status !== "passed") ? "failed" : "succeeded";
      this.db.prepare(`UPDATE run_stages SET state=?,generation=1,attempt_count=1,finished_at=? WHERE stage_id=?`).run(state, now, key);
      if (stage !== "selection") {
        this.db.prepare("UPDATE run_attempts SET state=?,finished_at=?,output_manifest_sha256=? WHERE attempt_id=?")
          .run(state, now, lane.patchDigest, attempt);
      } else {
        this.db.prepare(`INSERT INTO run_attempts (attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state,finished_at)
          VALUES (?,?,1,?,?,?,?)`).run(attempt, key, this.boot, canonicalSha256(randomUUID()), state, now);
      }
      this.db.prepare(`INSERT INTO run_evidence (evidence_id,contract_id,stage_id,attempt_id,kind,origin,schema_version,content_sha256,metadata_json,created_at)
        VALUES (?,?,?,?,?,'host','1',?,?,?)`).run(attempt, id, key, attempt, stage, canonicalSha256(receipt), JSON.stringify(receipt), now);
      if (stage === "selection") {
        this.db.prepare(`INSERT INTO run_gate_decisions (decision_id,contract_id,stage_id,gate_key,gate_type,state,decision,actor_kind,
          contract_revision,stage_generation,evidence_manifest_sha256,created_at,resolved_at)
          VALUES (?,?,?,'selection','selection','resolved',?,'operator',?,1,?,?,?)`)
          .run(attempt, id, key, lane.id, revision, canonicalSha256(receipt), now, now);
      }
      const view = readVerification(this.db, this.bound);
      if (stage === "apply" && !reason) {
        if (view.status !== "incomplete" || view.patch !== lane.patchDigest) throw Error("Stale application receipt");
        this.claim("validate", this.validation);
      } else {
        const selecting = stage === "selection";
        const phase = selecting ? "awaiting_human" : view.status === "passed" ? "passed" : "failed";
        this.db.prepare(`UPDATE run_contracts SET phase=?,generation=generation+1,updated_at=?,outcome=?,
          active_stage_id=NULL,boot_generation=?,terminal_at=? WHERE contract_id=?`)
          .run(phase, now, selecting ? null : view.status, this.boot, selecting ? null : now, id);
      }
      return view;
    }).immediate();
  }
}

export async function validateAppliedLane(store: OrchestrationStore, taskId: string, coordinatorId: string, file: string, decisions: LaneDecisions) {
  const manifest = readDualLaneManifest(taskId, coordinatorId);
  if (!manifest?.contractId) throw Error("Missing applied contract");
  const bound = laneBinding(manifest, store)!;
  decisions.record(manifest, "apply", file);
  const winner = manifest.lanes.find(l => l.id === manifest.selectedLane)!;
  const head = winner.worktree.baseRevision!;
  const cwd = manifest.baseCwd;
  const current = () => patchGitWorkspace(cwd, [], 10000, head);
  const control = new AbortController();
  const timer = setInterval(() => { try { decisions.heartbeat(); } catch { control.abort(); } }, 500);
  let reason;
  let checks: CheckObservation[] = [];
  try {
    decisions.heartbeat();
    const patch = current();
    if (gitHeadRevision(cwd) !== head || patchDigest(patch) !== winner.patchDigest) throw Error();
    checks = await checkPatch(cwd, head, patch, bound.contract.validation!.steps, control.signal);
    if (control.signal.aborted || !current().equals(patch) || gitHeadRevision(cwd) !== head) throw Error();
  } catch { reason = "Applied state changed or validation unavailable"; }
  finally { clearInterval(timer); }
  const view = decisions.record(manifest, "validate", file, checks, reason);
  updateDualLaneManifest({ ...manifest, finalVerification: view });
  return view;
}
