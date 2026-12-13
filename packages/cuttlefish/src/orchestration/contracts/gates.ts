import { allocatedProvider, independentFamilies } from "../provenance.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { getMessages } from "../../sessions/registry.js";
import type { OrchestrationRunSession } from "../run-mode.js";
import type { HumanGateV1, ReviewPolicyV1 } from "./schema.js";
import { currentHostEvidence, gateManifest, retainedPatchIntact, type Receipt } from "./verification.js";

const reviewSchema = z.object({
  patch: z.string(),
  verdict: z.enum(["approve", "reject"]),
  findings: z.array(z.enum(["critical", "high", "medium", "low"])).max(100),
}).strict();

export function reviewInstructions(patch: string) {
  return "Return only JSON with patch set to " + patch
    + ', verdict "approve" or "reject", and findings as an array of severity strings (critical, high, medium, low).';
}

export function reviewBlocker(policy: ReviewPolicyV1, worker: OrchestrationRunSession,
  reviewer: OrchestrationRunSession, patch: string) {
  const a = worker.provenance, b = reviewer.provenance;
  if (!a || !b || !allocatedProvider(a) || !allocatedProvider(b)
    || a.sessionId !== worker.sessionId || b.sessionId !== reviewer.sessionId || a.sessionId === b.sessionId
    || a.workerId !== worker.workerId || b.workerId !== reviewer.workerId
    || worker.workerId === reviewer.workerId || reviewer.workspaceMode !== "review_bundle"
    || (policy.independence === "different_family_required" && !independentFamilies(a, b))) {
    return "Review independence unavailable";
  }
  const text = getMessages(reviewer.sessionId).reverse().find(m => m.role === "assistant" && !m.partial)?.content;
  if (!text || text.length > 8192) return "Missing structured review";
  try {
    const result = reviewSchema.parse(JSON.parse(text));
    if (result.patch !== patch) return "Stale review";
    b.review = { verdict: result.verdict, findings: result.findings };
    if (result.verdict !== "approve"
      || result.findings.some(level => policy.blockingSeverities.includes(level))) return "Review blocked";
  } catch { return "Invalid structured review"; }
}

const decision = z.object({ contractId: z.string(), evidence: z.string(), decision: z.enum(["approve", "reject", "revise", "defer"]) }).strict();
export const gateLifetime = 5 * 60_000;

// Bind the approval to all prior required receipts. Re-read them at decision
// and consumption so expiry or replacement invalidates a pending request.
export function gateEvidence(db: Database.Database, gate: Pick<HumanGateV1, "afterStage">, receipt: Receipt) {
  const prior = (key: string) => {
    const row = db.prepare(`SELECT e.metadata_json,e.content_sha256 FROM run_evidence e
      JOIN run_stages s USING(contract_id,stage_id) JOIN run_attempts a USING(stage_id,attempt_id)
      WHERE e.contract_id=? AND s.stage_key=? AND e.evidence_id=a.attempt_id
        AND a.attempt_number=s.attempt_count AND a.state='succeeded' AND s.state='succeeded'
        AND ${currentHostEvidence}`).get(receipt.contractId, key, new Date().toISOString()) as
          { metadata_json: string; content_sha256: string } | undefined;
    if (!row) throw Error("Missing gate prerequisite");
    const evidence: Receipt = JSON.parse(row.metadata_json);
    if (canonicalSha256(evidence) !== row.content_sha256 || evidence.patch !== receipt.patch
      || evidence.source !== receipt.source || evidence.runId !== receipt.runId
      || evidence.contractId !== receipt.contractId || evidence.revision !== receipt.revision
      || evidence.stage !== key) throw Error("Changed gate prerequisite");
    return row.content_sha256;
  };
  if (prior("implement") !== canonicalSha256(receipt)) throw Error("Changed implementation");
  return gateManifest(receipt, gate.afterStage === "implement" ? undefined : prior("review"),
    gate.afterStage === "validate" ? prior("validate") : undefined);
}

export function openGate(db: Database.Database, gate: HumanGateV1, receipt: Receipt) {
  db.prepare(`INSERT INTO run_gate_decisions (decision_id,contract_id,stage_id,gate_key,gate_type,state,
    contract_revision,stage_generation,input_manifest_sha256,evidence_manifest_sha256,created_at)
    VALUES (?,?,?,?,'human','pending',?,1,?,?,?)`).run(receipt.attempt, receipt.contractId,
    receipt.contractId + "/" + gate.id, gate.id, receipt.revision, receipt.patch, gateEvidence(db, gate, receipt), new Date().toISOString());
}

export function gateStatus(db: Database.Database, id: string) {
  return db.prepare(`SELECT gate_key AS gate,decision,state,input_manifest_sha256 AS patch,
    evidence_manifest_sha256 AS evidence,created_at AS createdAt FROM run_gate_decisions WHERE contract_id=? AND gate_type='human'`)
    .get(id) as { gate: string; decision: string | null; state: string; patch: string; evidence: string; createdAt: string } | undefined;
}

export function decideGate(db: Database.Database, input: unknown, boot: number) {
  const parsed = decision.safeParse(input);
  if (!parsed.success) return false;
  const { contractId, evidence, decision: choice } = parsed.data;
  return db.transaction(() => {
    const gate = gateStatus(db, contractId);
    if (!gate || gate.state !== "pending" || gate.evidence !== evidence) return false;
    const age = Date.now() - Date.parse(gate.createdAt);
    if (!Number.isFinite(age) || age < 0 || age >= gateLifetime) return false;
    const receipt = db.prepare(`SELECT e.metadata_json FROM run_evidence e
      JOIN run_stages s USING(contract_id,stage_id)
      JOIN run_attempts a USING(stage_id,attempt_id)
      WHERE e.contract_id=? AND e.stage_id=? AND e.evidence_id=a.attempt_id
        AND a.attempt_number=s.attempt_count AND a.state='succeeded' AND s.state='succeeded'
        AND ${currentHostEvidence}`)
      .pluck().get(contractId, contractId + "/implement", new Date().toISOString());
    if (typeof receipt !== "string") return false;
    try {
      const implementation: Receipt = JSON.parse(receipt);
      const afterStage = db.prepare("SELECT json_extract(contract_json,'$.humanGates[0].afterStage') FROM run_contracts WHERE contract_id=?")
        .pluck().get(contractId);
      if (typeof afterStage !== "string" || gateEvidence(db, { afterStage }, implementation) !== evidence
        || implementation.patch !== gate.patch) return false;
      if (choice === "approve" && !retainedPatchIntact(implementation)) return false;
    } catch { return false; }
    return !!db.prepare(`UPDATE run_gate_decisions SET decision=?,state='resolved',actor_kind='operator',resolved_at=?
      WHERE contract_id=? AND state='pending' AND evidence_manifest_sha256=? AND EXISTS (
        SELECT 1 FROM run_contracts c JOIN live_contract_bindings b USING(contract_id)
        JOIN live_run_continuations l USING(task_id,coordinator_id) JOIN run_stages s ON s.contract_id=c.contract_id
        WHERE c.contract_id=? AND c.revision=run_gate_decisions.contract_revision AND c.phase='awaiting_human'
        AND s.stage_id=run_gate_decisions.stage_id AND s.generation=run_gate_decisions.stage_generation AND s.state='running'
        AND c.boot_generation=? AND l.run_id=c.run_id AND l.state='dispatching'
        AND EXISTS (SELECT 1 FROM json_each(c.contract_json,'$.humanGates[0].allowedDecisions') WHERE value=?))`)
      .run(choice, new Date().toISOString(), contractId, evidence, contractId, boot, choice).changes;
  }).immediate();
}
