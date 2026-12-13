import type Database from "better-sqlite3";
import { z } from "zod";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { getMessages } from "../../sessions/registry.js";
import type { OrchestrationRunSession } from "../run-mode.js";
import type { HumanGateV1, ReviewPolicyV1 } from "./schema.js";
import { currentHostEvidence, retainedPatchIntact, type Receipt } from "./verification.js";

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
  if (worker.workerId === reviewer.workerId || reviewer.workspaceMode !== "review_bundle"
    || (policy.independence === "different_family_required" && reviewer.family === worker.family)) {
    return "Review independence unavailable";
  }
  const text = getMessages(reviewer.sessionId).reverse().find(m => m.role === "assistant")?.content;
  if (!text || text.length > 8192) return "Missing structured review";
  try {
    const result = reviewSchema.parse(JSON.parse(text));
    if (result.patch !== patch || result.verdict !== "approve"
      || result.findings.some(level => policy.blockingSeverities.includes(level))) return "Review blocked or stale";
  } catch { return "Invalid structured review"; }
}

const decision = z.object({ contractId: z.string(), evidence: z.string(), decision: z.enum(["approve", "reject", "revise", "defer"]) }).strict();
export const gateLifetime = 5 * 60_000;

export function openGate(db: Database.Database, gate: HumanGateV1, receipt: Receipt) {
  db.prepare(`INSERT INTO run_gate_decisions (decision_id,contract_id,stage_id,gate_key,gate_type,state,
    contract_revision,stage_generation,input_manifest_sha256,evidence_manifest_sha256,created_at)
    VALUES (?,?,?,?,'human','pending',?,1,?,?,?)`).run(receipt.attempt, receipt.contractId,
    receipt.contractId + "/" + gate.id, gate.id, receipt.revision, receipt.patch, canonicalSha256(receipt), new Date().toISOString());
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
      WHERE e.contract_id=? AND e.stage_id=? AND e.content_sha256=? AND e.evidence_id=a.attempt_id
        AND a.attempt_number=s.attempt_count AND a.state='succeeded' AND s.state='succeeded'
        AND ${currentHostEvidence}`)
      .pluck().get(contractId, contractId + "/implement", evidence, new Date().toISOString());
    if (typeof receipt !== "string") return false;
    try {
      const implementation: Receipt = JSON.parse(receipt);
      if (canonicalSha256(implementation) !== evidence || implementation.patch !== gate.patch) return false;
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
