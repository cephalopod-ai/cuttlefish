import fs from "node:fs";
import type Database from "better-sqlite3";
import { rangesMatch } from "./review-findings.js";
import { patchDigest } from "../lane-selection.js";
import type { BoundContract } from "./store.js";
import { readVerification, type Receipt } from "./verification.js";

// Revisions are new durable admissions. Only a deliberate rejection of the
// current patch can fund a revision, never malformed or missing evidence.
export function rejectedPatch(db: Database.Database, prior: BoundContract) {
  const view = readVerification(db, prior);
  if (view.failedStage !== "review" || view.reason !== "Review blocked" || !view.patch || view.execution) return;
  const raw = db.prepare(`SELECT e.metadata_json FROM run_evidence e JOIN run_attempts a USING(stage_id,attempt_id)
    JOIN run_stages s USING(stage_id,contract_id) JOIN run_contracts c USING(contract_id)
    WHERE c.phase='failed' AND c.contract_id=? AND s.stage_key='implement' AND a.attempt_number=s.attempt_count
      AND e.evidence_id=a.attempt_id`).pluck().get(prior.id);
  if (typeof raw !== "string") return;
  const patch = fs.readFileSync((JSON.parse(raw) as Receipt).path);
  const findings = view.rejectedFindings;
  if (findings?.length && patchDigest(patch) === view.patch && rangesMatch(patch, findings)) {
    return { patch, prior: { patch: view.patch, findings } };
  }
}

export function revisionPatch(db: Database.Database, bound: BoundContract) {
  if (!bound.revises) return;
  const prior = db.prepare(`SELECT run_id FROM run_contracts WHERE contract_id=? AND revision=? AND task_id=?
    AND coordinator_id=? AND source_snapshot_sha256=?`).pluck().get(bound.revises, bound.revision - 1,
      bound.contract.taskId, bound.contract.coordinatorId, bound.digest);
  const patch = typeof prior === "string" && rejectedPatch(db, { ...bound, id: bound.revises,
    revision: bound.revision - 1, runId: prior });
  if (!patch) throw Error("Stale revision evidence");
  return patch;
}

export function requireRevisedPatch(db: Database.Database, bound: BoundContract, patch: Buffer) {
  if (revisionPatch(db, bound)?.patch.equals(patch)) throw Error("Revision must change the rejected patch");
}
