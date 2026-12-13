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
import { checkPatch, policy, type CheckObservation } from "./checks.js";
import { readVerification, type Receipt } from "./verification.js";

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
    this.guard(stage, "awaiting_human");
    // The manifest alone cannot authorize a checkout mutation. Recheck the
    // same receipt chain and operator decision that the dashboard displays.
    const view = readVerification(this.db, this.bound);
    if (view.status === "stale" || (stage === "apply" && view.human !== manifest.selectedLane)) {
      throw Error("Missing or stale lane evidence");
    }
    const rows = this.db.prepare(`SELECT e.metadata_json,e.content_sha256 FROM run_evidence e
      JOIN run_stages s ON s.stage_id=e.stage_id AND s.contract_id=e.contract_id
      JOIN run_attempts a ON a.stage_id=s.stage_id AND a.attempt_id=e.attempt_id AND a.attempt_number=s.attempt_count
      WHERE e.contract_id=? AND e.superseded_at IS NULL AND e.origin='host'
        AND s.state='succeeded' AND a.state='succeeded'
        AND (e.retention_expires_at IS NULL OR e.retention_expires_at>?)`)
      .all(this.bound.id, new Date().toISOString()) as Array<{ metadata_json: string; content_sha256: string }>;
    const receipts = rows.map(row => {
      const receipt: Receipt = JSON.parse(row.metadata_json);
      if (canonicalSha256(receipt) !== row.content_sha256 || receipt.runId !== this.bound.runId
        || receipt.source !== this.bound.digest || receipt.revision !== this.bound.revision) throw Error("Corrupt comparison");
      return receipt;
    });
    const comparison = manifest.lanes.map(l => ({ lane: l.id, patch: l.patchDigest,
      checks: manifest.comparisonReport.laneSummaries.find(s => s.laneId === l.id)?.checks }));
    if (manifest.lanes.length !== 2 || receipts.find(r => r.stage === "compare")?.patch !== canonicalSha256(comparison)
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

  heartbeat() {
    const { id, revision, runId } = this.bound;
    const now = new Date().toISOString();
    if (!this.db.prepare(`UPDATE run_attempts SET last_heartbeat_at=? WHERE attempt_id=? AND boot_generation=?
      AND state='running' AND claim_token_hash=? AND stage_id=? AND EXISTS (
        SELECT 1 FROM run_contracts c JOIN live_contract_bindings b USING(contract_id)
        JOIN run_stages s USING(contract_id) WHERE c.contract_id=? AND c.revision=? AND c.run_id=?
          AND c.phase='validating' AND c.boot_generation=? AND s.stage_id=run_attempts.stage_id
          AND s.generation=1 AND s.state='running' AND (SELECT value FROM meta WHERE key='boot_generation')=?)`)
      .run(now, this.validation, this.boot, canonicalSha256(this.token), id + "/validate",
        id, revision, runId, this.boot, String(this.boot)).changes) throw Error("Lost final validation claim");
  }

  record(manifest: DualLaneManifest, stage: "selection" | "apply" | "validate", file = "", checks: CheckObservation[] = [], reason?: string) {
    return this.db.transaction(() => {
      const { id, revision, runId, digest } = this.bound;
      const lane = manifest.lanes.find(l => l.id === manifest.selectedLane);
      if (!lane?.patchDigest || !runId) throw Error("Missing selected patch");
      if (stage === "validate") this.heartbeat();
      else this.verify(manifest, stage);
      const attempt = stage === "validate" ? this.validation : randomUUID();
      const key = id + "/" + stage;
      const now = new Date().toISOString();
      const receipt: Receipt = { contractId: id, revision, runId, source: digest, stage, attempt, session: lane.session.sessionId,
        patch: lane.patchDigest, lane: lane.id, path: file, policy, checks, reason };
      const state = reason || checks.some(c => c.status !== "passed") ? "failed" : "succeeded";
      this.db.prepare(`UPDATE run_stages SET state=?,generation=1,attempt_count=1,finished_at=? WHERE stage_id=?`).run(state, now, key);
      if (stage === "validate") {
        this.db.prepare("UPDATE run_attempts SET state=?,finished_at=?,output_manifest_sha256=? WHERE attempt_id=?")
          .run(state, now, lane.patchDigest, attempt);
      } else {
        this.db.prepare(`INSERT INTO run_attempts (attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state,finished_at)
          VALUES (?,?,1,?,?,?,?)`).run(attempt, key, this.boot, canonicalSha256(randomUUID()), state, now);
      }
      if (stage === "apply") {
        this.db.prepare("UPDATE run_contracts SET phase='applying',generation=generation+1 WHERE contract_id=?").run(id);
        const validation = id + "/validate";
        if (!this.db.prepare(`UPDATE run_stages SET state='running',started_at=?,attempt_count=1,generation=1
          WHERE stage_id=? AND generation=0 AND state='pending'`).run(now, validation).changes) throw Error("Validation unavailable");
        this.db.prepare(`INSERT INTO run_attempts
          (attempt_id,stage_id,attempt_number,boot_generation,claim_token_hash,state,started_at,last_heartbeat_at)
          VALUES (?,?,1,?,?,'running',?,?)`).run(this.validation, validation, this.boot, canonicalSha256(this.token), now, now);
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
      const phase = stage === "selection" ? "awaiting_human" : stage === "apply" ? "validating" : view.status === "passed" ? "passed" : "failed";
      this.db.prepare(`UPDATE run_contracts SET phase=?,generation=generation+1,updated_at=?,outcome=?,
        boot_generation=?,terminal_at=? WHERE contract_id=?`)
        .run(phase, now, stage === "validate" ? view.status : null, this.boot, stage === "validate" ? now : null, id);
      return view;
    }).immediate();
  }
}

export async function validateAppliedLane(store: OrchestrationStore, taskId: string, coordinatorId: string, file: string) {
  const manifest = readDualLaneManifest(taskId, coordinatorId);
  if (!manifest?.contractId) return;
  const bound = laneBinding(manifest, store)!;
  const decisions = store.contracts.lanes(bound);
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
