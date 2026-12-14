import { allocatedProvider, independentFamilies } from "../provenance.js";
import fs from "node:fs";
import type Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { patchDigest } from "../lane-selection.js";
import { computeContractOutcome, type StageState } from "./state-machine.js";
import { checkMatches, policy, type CheckObservation } from "./checks.js";
import type { BoundContract } from "./store.js";

export interface Verification {
  execution?: "failed";
  failedStage?: "review";
  rejectedFindings?: import("./review-findings.js").ReviewFinding[];
  human?: string;
  status: "passed" | "failed" | "incomplete" | "stale" | "unverified";
  checks?: CheckObservation[]; patch?: string; source?: string; reason?: string;
  contractId?: string; revision?: number; runId?: string | null; outputRef?: string;
}

export interface Receipt {
  execution?: "failed";
  provenance?: import("../provenance.js").RoleProvenance;
  human?: string;
  contractId: string; revision: number; runId: string; source: string; patch: string;
  stage: string; attempt: string; session: string; lane: string; path: string;
  policy: typeof policy; checks: CheckObservation[]; reason?: string;
}

type EvidenceRow = {
  worker_id: string | null; session_id: string | null;
  generation: number; stage_key: string; definition_sha256: string; definition_json: string; state: StageState;
  attempt_id: string; metadata_json: string; content_sha256: string; evidence_id: string; attempt_state: string;
};

// Shared by readers and decision writers. Compare instants, not text.
// An unparseable expiry yields NULL and cannot qualify as current.
export const currentHostEvidence = `e.origin='host' AND e.schema_version='1'
  AND e.superseded_at IS NULL AND e.superseded_by_revision IS NULL
  AND (e.retention_expires_at IS NULL OR julianday(e.retention_expires_at)>julianday(?))`;

type EvidenceBudget = { remaining: number; exhausted?: boolean };

export function retainedPatchIntact(receipt: Receipt, budget?: EvidenceBudget) {
  if (!receipt.path) return false;
  try {
    const info = fs.lstatSync(receipt.path);
    if (!info.isFile() || info.size > (32 << 20)) return false;
    if (budget && info.size > budget.remaining) {
      budget.exhausted = true;
      return false;
    }
    if (budget) budget.remaining -= info.size;
    return patchDigest(fs.readFileSync(receipt.path)) === receipt.patch;
  } catch { return false; }
}

function roleBound(row: EvidenceRow, receipt: Receipt) {
  return row.session_id === receipt.session && receipt.provenance?.sessionId === receipt.session
    && row.worker_id === receipt.provenance.workerId;
}

// Preserve the original implementation-only digest for legacy gates.
export function gateManifest(implementation: Receipt, review?: string, validation?: string) {
  const patch = canonicalSha256(implementation);
  return review || validation ? canonicalSha256([patch, review ?? null, validation ?? null]) : patch;
}

// Rebuild from the expected graph, never from just the surviving evidence.
export function readVerification(db: Database.Database, bound: BoundContract, budget?: EvidenceBudget): Verification {
  const { id, revision, graph, digest, contract, runId } = bound;
  const view: Verification = { status: "incomplete", contractId: id, revision, runId, source: digest };
  const stale = (): Verification => ({ ...view, status: "stale", reason: "Stale evidence, recheck needed" });
  const rows = db.prepare(`SELECT s.generation,a.worker_id,a.session_id,s.stage_key,s.state,s.definition_sha256,s.definition_json,a.attempt_id,
      a.state attempt_state,e.metadata_json,e.content_sha256,e.evidence_id
    FROM run_stages s LEFT JOIN run_attempts a ON a.stage_id=s.stage_id AND a.attempt_number=s.attempt_count
    LEFT JOIN run_evidence e ON e.attempt_id=a.attempt_id AND e.stage_id=s.stage_id AND e.contract_id=s.contract_id
      AND ${currentHostEvidence}
    WHERE s.contract_id=? ORDER BY s.ordinal`).all(new Date().toISOString(), id) as EvidenceRow[];
  if (!rows.length || rows.length !== graph.stages.length) return stale();
  let implementation: Receipt | undefined;
  let reviewHash: string | undefined;
  let validationHash: string | undefined;
  let selected: Receipt | undefined;
  let failed = false;
  for (const [i, row] of rows.entries()) {
    const stage = graph.stages[i];
    if (stage.id !== row.stage_key || canonicalSha256(stage) !== row.definition_sha256
      || canonicalSha256(JSON.parse(row.definition_json)) !== row.definition_sha256) return stale();
    if (!stage.required && row.state === "skipped") continue;
    if (!row.metadata_json) return row.state === "succeeded" ? stale() : view;
    const receipt: Receipt = JSON.parse(row.metadata_json);
    if (row.generation !== 1 || row.evidence_id !== row.attempt_id || canonicalSha256(receipt) !== row.content_sha256 || receipt.runId !== runId || receipt.contractId !== id
      || receipt.revision !== revision || receipt.attempt !== row.attempt_id || receipt.stage !== stage.id
      || receipt.source !== digest || canonicalSha256(receipt.policy) !== canonicalSha256(policy)
      || row.attempt_state !== row.state || (view.patch && receipt.patch !== view.patch)) return stale();
    if (stage.kind === "implement") {
      if (receipt.execution === "failed") view.execution = "failed";
      if (view.execution === "failed" && row.state === "failed") return { ...view, reason: receipt.reason };
      if (row.state !== "succeeded" || !retainedPatchIntact(receipt, budget)) return stale();
      if (contract.mode === "dual_lane") continue;
      implementation = receipt;
      if (contract.review && receipt.provenance && !roleBound(row, receipt)) return stale();
      view.patch = receipt.patch;
    }
    if (receipt.reason) view.reason = receipt.reason;
    if (stage.kind === "review" && receipt.provenance?.review?.previous) {
      const review = receipt.provenance.review;
      if (!priorReviewMatches(db, bound, review)) return stale();
    }
    if (stage.kind === "review" && row.state !== "succeeded") {
      if (row.state === "failed" && receipt.execution === "failed") return { ...view, execution: "failed" };
      const rejectedFindings = roleBound(row, receipt) && receipt.reason === "Review blocked"
        ? receipt.provenance?.review?.details : undefined;
      return { ...view, status: "failed", failedStage: "review", rejectedFindings };
    }
    if (stage.kind === "review") {
      const a = implementation?.provenance, b = receipt.provenance;
      const review = b?.review;
      if (!a || !b || !roleBound(row, receipt) || !allocatedProvider(a) || !allocatedProvider(b)
        || a.workerId === b.workerId || a.sessionId === b.sessionId || review?.verdict !== "approve"
        || a.turns.at(-1)?.outcome !== "completed" || b.turns.at(-1)?.outcome !== "completed"
        || review.previous?.some(item => item.status === "unresolved")
        || review.findings.some(level => contract.review?.blockingSeverities.some(severity => severity === level))
        || (contract.review?.independence === "different_family_required" && !independentFamilies(a, b))) return stale();
      reviewHash = row.content_sha256;
    }
    if (stage.kind === "human_gate") {
      const selection = stage.id === "selection" && contract.mode === "dual_lane";
      const decision = db.prepare(`SELECT 1 FROM run_gate_decisions WHERE contract_id=? AND stage_id=? AND gate_key=?
        AND contract_revision=? AND stage_generation=? AND actor_kind='operator' AND state='resolved'
        AND decision=? AND evidence_manifest_sha256=? AND gate_type=? AND input_manifest_sha256 IS ?`)
        .get(id, id + "/" + stage.id, stage.id, revision,
        row.generation, selection ? receipt.lane : receipt.human ?? null, selection ? row.content_sha256 : implementation ? gateManifest(implementation, reviewHash, validationHash) : null,
        selection ? "selection" : "human", selection ? null : receipt.patch);
      if (!decision) return stale();
      if (selection) {
        selected = receipt;
        view.human = receipt.lane;
        continue;
      }
      view.human = receipt.human;
      if (row.state !== "succeeded" || receipt.human !== "approve") return view;
      if (contract.completionPolicy === "human_acceptance") return { ...view, status: "unverified", reason: "Human accepted · Tests unknown" };
    }
    if (stage.kind === "apply") {
      if (!selected || selected.lane !== receipt.lane || selected.patch !== receipt.patch
        || !retainedPatchIntact(receipt, budget)) return stale();
      view.patch = receipt.patch;
    }
    if (stage.kind !== "validate") continue;
    validationHash = row.content_sha256;
    view.outputRef = row.evidence_id;
    view.checks = receipt.checks;
    const steps = contract.validation?.steps;
    if (!steps?.length || !view.patch || steps.length !== receipt.checks.length) return view;
    for (const [index, step] of steps.entries()) {
      const result = receipt.checks[index];
      if (!checkMatches(step, result, view.patch, bound.head)) return stale();
      if (result.status === "incomplete" || result.signal || result.exit === null) return view;
      if (result.status !== "passed" || result.exit !== 0 || result.diagnostic !== "ok") {
        failed = true;
      }
    }
    if (failed) return { ...view, status: "failed" };
  }
  if (!view.checks?.length || view.reason || contract.successCriteria.some(c => c.evidence.some(e =>
    e.kind === "validation_step" && !view.checks?.some(check => check.id === e.stepId && check.status === "passed")))) return view;
  return computeContractOutcome(rows.map((row, i) => ({ required: graph.stages[i].required, state: row.state }))) === "passed"
    ? { ...view, status: "passed" } : view;
}

// Check the immediately preceding rejection on replay as well as at dispatch.
// Historical severity-only receipts have no previous-finding protocol.
function priorReviewMatches(db: Database.Database, bound: BoundContract,
  review: import("./review-findings.js").ReviewEvidence) {
  const priorId = db.prepare("SELECT supersedes_contract_id FROM run_contracts WHERE contract_id=?").pluck().get(bound.id);
  if (!priorId) return !review.priorDigest && !review.previous?.length;
  if (!review.priorDigest || !review.previous?.length) return false;
  const raw = db.prepare(`SELECT e.metadata_json,e.content_sha256,c.run_id,a.attempt_id,a.session_id,a.worker_id
    FROM run_contracts c JOIN run_stages s USING(contract_id) JOIN run_attempts a USING(stage_id)
    JOIN run_evidence e USING(contract_id,stage_id,attempt_id)
    WHERE c.contract_id=? AND c.revision=? AND c.task_id=? AND c.coordinator_id=? AND c.source_snapshot_sha256=?
      AND c.phase='failed' AND s.stage_key='review' AND s.state='failed' AND a.state='failed'
      AND a.attempt_number=s.attempt_count AND e.evidence_id=a.attempt_id AND ${currentHostEvidence}`)
    .get(priorId, bound.revision - 1, bound.contract.taskId, bound.contract.coordinatorId, bound.digest,
      new Date().toISOString()) as EvidenceRow & { run_id: string } | undefined;
  if (!raw?.metadata_json) return false;
  const previous: Receipt = JSON.parse(raw.metadata_json);
  const findings = previous.provenance?.review?.details;
  if (!findings || previous.reason !== "Review blocked" || previous.stage !== "review"
    || previous.source !== bound.digest || previous.contractId !== priorId || previous.revision !== bound.revision - 1
    || previous.runId !== raw.run_id || previous.attempt !== raw.attempt_id || !roleBound(raw, previous)
    || canonicalSha256(previous) !== raw.content_sha256
    || canonicalSha256({ patch: previous.patch, findings }) !== review.priorDigest) return false;
  const ids = new Set(findings.map(f => f.id));
  return review.previous.every(item => ids.delete(item.id)) && !ids.size;
}
