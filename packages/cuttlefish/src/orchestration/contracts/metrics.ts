import fs from "node:fs";
import Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { patchDigest } from "../lane-selection.js";
import { comparisonKey } from "./comparison.js";
import { checkMatches } from "./checks.js";
import { hashTaskIdentity } from "./canonicalize.js";
import { runContractV1Schema, type ValidationStepV1 } from "./schema.js";
import { compileStageGraph } from "./compiler.js";
import { currentHostEvidence, readVerification, type Receipt } from "./verification.js";
import type { ExpectedTurn, RevisionObservation, TaskCohort } from "./task-metrics.js";

export type { TaskMetrics } from "./task-metrics.js";

export interface PatchOutcome {
  provenance?: Receipt["provenance"];
  comparison?: string; cancelled?: boolean; blocked?: boolean; interrupted?: boolean;
  implementationFailed?: boolean; executionFailed?: boolean; taskClass?: string; observedAt?: number; mode?: string;
  first?: boolean; repository?: string; status: string; revision: number; policy: string; latency: number | null; blocker: boolean;
  turn?: ExpectedTurn; taskHash?: string; submitted?: boolean; rework?: boolean; selected?: boolean; candidateStatus?: string;
}

export type PatchOutcomes = Map<string, PatchOutcome> & { cohort?: TaskCohort };
export interface CohortOptions { cutoff?: string; offset?: number; limit?: number }

type Revision = {
  contract_id: string; task_id: string; coordinator_id: string; revision: number; run_id: string | null; task_sha256: string;
  contract_json: string; contract_sha256: string; source_snapshot_json: string; compiled_graph_json: string;
  source_snapshot_sha256: string; compiled_graph_sha256: string; created_at: string; terminal_at: string | null;
  phase: string; outcome: string | null; continuation: string | null; mode: string;
};

type Attempt = {
  state: string; kind: string; stage_key: string; session_id: string | null; worker_id: string | null; lease_id: string | null;
  output_manifest_sha256: string | null; finished_at: string | null; current: number; expired: number;
  attempt_id: string; content_sha256: string | null; metadata_json: string | null;
};

const empty = patchDigest(Buffer.alloc(0));

// Use the original admission time for pagination. New retries cannot move a task
// to a new page. Evidence is rechecked at read time even on historical pages.
export function patchOutcomes(db: Database.Database, options: CohortOptions = {}): PatchOutcomes {
  const { offset = 0, limit = 250 } = options;
  const cutoff = new Date(options.cutoff ?? Date.now()).toISOString();
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 250) {
    throw Error("Invalid task cohort page");
  }
  return db.transaction(() => {
    const admissions = db.prepare(`SELECT c.task_sha256,c.created_at FROM run_contracts c WHERE c.created_at<=?
      AND NOT EXISTS (SELECT 1 FROM run_contracts prior WHERE prior.task_sha256=c.task_sha256 AND prior.revision<c.revision)
      ORDER BY c.created_at DESC,c.rowid DESC LIMIT ? OFFSET ?`).all(cutoff, limit + 1, offset) as Revision[];
    const nextOffset = admissions.length > limit ? offset + limit : null;
    const cohort: TaskCohort = { tasks: [], page: { cutoff, offset, limit, nextOffset, budgetLimited: false,
      partial: offset > 0 || nextOffset != null } };
    const results: PatchOutcomes = Object.assign(new Map<string, PatchOutcome>(), { cohort });
    const budget = { remaining: 64 << 20, exhausted: false };
    const revisions = db.prepare(`SELECT c.*, (SELECT l.state FROM live_contract_bindings b
        JOIN live_run_continuations l USING(task_id, coordinator_id)
        WHERE b.task_id=c.task_id AND b.coordinator_id=c.coordinator_id AND b.contract_id=c.contract_id) continuation
      FROM run_contracts c WHERE c.task_sha256=? AND c.created_at<=? ORDER BY revision LIMIT 33`);
    const attempts = db.prepare(`SELECT a.state,s.kind,s.stage_key,a.attempt_id,a.session_id,a.lease_id,a.worker_id,
        a.output_manifest_sha256,a.finished_at,e.content_sha256,e.metadata_json,(${currentHostEvidence}) AS current,
        (e.retention_expires_at IS NOT NULL AND julianday(e.retention_expires_at)<=julianday(?)) AS expired
      FROM run_stages s JOIN run_attempts a USING(stage_id)
      LEFT JOIN run_evidence e ON e.evidence_id=a.attempt_id AND e.attempt_id=a.attempt_id
        AND e.stage_id=s.stage_id AND e.contract_id=s.contract_id
      WHERE s.contract_id=? ORDER BY s.ordinal,a.attempt_number LIMIT 65`);
    const now = new Date().toISOString();
    for (const admission of admissions.slice(0, limit)) {
      const rows = revisions.all(admission.task_sha256, cutoff) as Revision[];
      const history: RevisionObservation[] = [];
      let truncated = rows.length > 32;
      for (const row of rows.slice(0, 32)) {
        const activity = attempts.all(now, now, row.contract_id) as Attempt[];
        if (activity.length > 64) truncated = true;
        history.push(observe(db, row, activity.slice(0, 64), results, budget, !history.some(r => r.submitted), history.length > 0));
      }
      if (truncated) budget.exhausted = true;
      cohort.tasks.push({ admittedAt: Date.parse(admission.created_at), revisions: history, truncated });
    }
    cohort.page.budgetLimited = budget.exhausted;
    cohort.page.partial ||= budget.exhausted;
    return results;
  })();
}

function observe(db: Database.Database, row: Revision, activity: Attempt[], results: PatchOutcomes,
  budget: { remaining: number }, first: boolean, rework: boolean): RevisionObservation {
  const dual = row.mode === "dual_lane";
  const observation: RevisionObservation = {
    started: !!row.run_id, cancelled: row.phase === "cancelled",
    blocked: row.phase === "blocked_resource" || (row.phase === "accepted" && row.continuation !== "dispatching"),
    pendingSelection: dual && row.phase === "awaiting_human", selected: false,
    status: "unknown", patchAt: null, verifiedAt: null, submitted: false, turns: [],
    expired: activity.some(a => a.expired), missing: activity.some(a => !!a.output_manifest_sha256 && !a.metadata_json),
    candidatePatches: 0, candidateVerified: 0, candidateConclusive: 0, reviewerFindings: null, validationMs: null,
  };
  const candidates = new Map<string, PatchOutcome>();
  for (const attempt of activity) {
    if (!["implement", "review", "revise", "adversarial_review"].includes(attempt.kind)) continue;
    const turn = { sessionId: attempt.session_id, taskId: row.task_id, coordinatorId: row.coordinator_id,
      contractId: row.contract_id, runId: row.run_id, leaseId: attempt.lease_id, workerId: attempt.worker_id };
    observation.turns.push(turn);
    if (attempt.kind !== "implement") continue;
    const lane = dual ? attempt.stage_key.replace(/^implement_/, "") : "single";
    const submitted = !!attempt.output_manifest_sha256 && attempt.output_manifest_sha256 !== empty;
    const patch: PatchOutcome = { submitted, cancelled: observation.cancelled, blocked: observation.blocked,
      interrupted: attempt.state === "interrupted" || attempt.state === "claim_lost", first: false, rework, turn, taskHash: row.task_sha256, status: "unknown",
      revision: row.revision, policy: "unknown", latency: null, blocker: false };
    observation.submitted ||= submitted;
    candidates.set(lane, patch);
    if (turn.sessionId) results.set(turn.sessionId, patch);
  }
  try {
    const contract = runContractV1Schema.parse(JSON.parse(row.contract_json));
    const graph = compileStageGraph(contract);
    const source = JSON.parse(row.source_snapshot_json);
    if (contract.taskId !== row.task_id || contract.coordinatorId !== row.coordinator_id || contract.mode !== row.mode
      || hashTaskIdentity(contract) !== row.task_sha256 || canonicalSha256(contract) !== row.contract_sha256
      || canonicalSha256(graph) !== row.compiled_graph_sha256 || canonicalSha256(JSON.parse(row.compiled_graph_json)) !== row.compiled_graph_sha256
      || canonicalSha256(source) !== row.source_snapshot_sha256 || source.taskSha256 !== row.task_sha256
      || source.contractSha256 !== row.contract_sha256) throw Error("Mismatched task identity");
    const policy = canonicalSha256([contract.validation, contract.review, contract.humanGates]);
    observation.submitted = false;
    for (const a of activity.filter(a => a.kind === "implement")) {
      const candidate = candidates.get(dual ? a.stage_key.replace(/^implement_/, "") : "single")!;
      candidate.taskClass = contract.taskClass;
      candidate.observedAt = Date.parse(row.created_at);
      candidate.mode = contract.mode;
      candidate.repository = source.repositoryKind;
      candidate.policy = policy;
      candidate.comparison = comparisonKey(contract, source.repoRootIdentity, source.workerRoutingConfigSha256);
      if (candidate.turn) candidate.turn.role = dual
        ? contract.routing?.requiredRoles?.[a.stage_key === "implement_openai" ? 0 : 1]
        : contract.routing?.requiredRoles?.[0];
      if (a.output_manifest_sha256 === source.trackedDiffSha256) candidate.submitted = false;
      if (!candidate.submitted) continue;
      observation.submitted = true;
      if (dual) observation.candidatePatches++;
      const at = Date.parse(a.finished_at ?? "");
      if (Number.isFinite(at)) observation.patchAt = Math.min(observation.patchAt ?? at, at);
    }
    if (!row.run_id) return observation;
    const view = readVerification(db, { contract, graph, revision: row.revision, id: row.contract_id,
      digest: row.source_snapshot_sha256, runId: row.run_id, head: source.headCommit }, budget);
    observation.status = view.status;
    observation.executionFailed = view.execution === "failed";
    const expectedPhase = observation.executionFailed ? "failed" : "passed";
    if (view.status === "passed" && (row.phase !== expectedPhase || row.outcome !== "passed")) observation.status = "stale";
    const receipts = new Map<string, Receipt>();
    if (observation.status !== "stale") {
      for (const a of activity) {
        if (!a.current || !a.metadata_json) continue;
        const receipt: Receipt = JSON.parse(a.metadata_json);
        if (canonicalSha256(receipt) !== a.content_sha256 || receipt.runId !== row.run_id || receipt.contractId !== row.contract_id
          || receipt.stage !== a.stage_key || receipt.attempt !== a.attempt_id || receipt.revision !== row.revision
          || receipt.source !== row.source_snapshot_sha256 || (a.kind === "implement"
            && (receipt.session !== a.session_id || receipt.patch !== a.output_manifest_sha256
              || (dual && a.stage_key !== "implement_" + receipt.lane)))) throw Error("Stale receipt");
        receipts.set(a.stage_key, receipt);
        if (receipt.provenance && (a.kind === "implement" || a.kind === "review")) {
          const turn = observation.turns.find(t => t.sessionId === a.session_id);
          if (!turn || receipt.provenance.sessionId !== a.session_id || receipt.provenance.workerId !== a.worker_id) {
            throw Error("Mismatched role trace");
          }
          if (turn.role && turn.role !== receipt.provenance.role) throw Error("Mismatched role");
          turn.role = receipt.provenance.role;
          if (a.kind === "implement" && a.session_id) {
            const assignment = results.get(a.session_id)!;
            assignment.provenance = receipt.provenance;
            assignment.implementationFailed = receipt.execution === "failed";
          }
          if (!receipt.provenance.truncated) {
            turn.firstProvider = receipt.provenance.turns[0]?.provider;
            turn.lastProvider = receipt.provenance.turns.at(-1)?.provider;
          }
        }
        const findings = receipt.provenance?.review?.findings;
        if (a.kind === "review" && Array.isArray(findings) && receipt.session === a.session_id) {
          observation.reviewerFindings = findings.length;
        }
        if (a.kind === "validate" || a.kind === "compare") {
          for (const check of receipt.checks) {
            if (Number.isFinite(check.durationMs) && check.durationMs >= 0) {
              observation.validationMs = (observation.validationMs ?? 0) + check.durationMs;
            }
          }
        }
      }
      if (dual && receipts.has("compare")) {
        compareCandidates(receipts, candidates, observation, contract.validation?.steps ?? [], source.headCommit);
      }
    }
    if (view.human && ["approve", "reject", "defer", "revise", "openai", "anthropic"].includes(view.human)) {
      observation.decision = view.human;
    }
    const final = candidates.get(dual ? view.human ?? "" : "single");
    if (dual && final) {
      observation.pendingSelection = false;
      observation.selected = final.selected = true;
    }
    if (final && row.terminal_at) {
      const end = Date.parse(row.terminal_at), start = Date.parse(row.created_at);
      if (end >= start) final.latency = end - start;
    }
    if (!final?.submitted) {
      if (observation.status === "passed" || observation.status === "failed") observation.status = "unknown";
      return observation;
    }
    final.first = first;
    const implementation = receipts.get(dual ? "implement_" + view.human : "implement");
    if (view.patch && implementation && implementation.patch !== view.patch) throw Error("Mismatched final patch");
    final.provenance = implementation?.provenance;
    final.blocker = view.failedStage === "review";
    final.status = observation.status;
    final.executionFailed = observation.executionFailed;
    if (final.status === "passed" && !final.executionFailed) observation.verifiedSession = final.turn?.sessionId ?? undefined;
    if (final.status === "passed" && final.latency != null) observation.verifiedAt = Date.parse(row.terminal_at!);
  } catch {
    observation.status = "stale";
    observation.missing = true;
    for (const candidate of candidates.values()) candidate.status = "stale";
  }
  return observation;
}

// Comparison checks describe each candidate only. They never satisfy the
// independent post-application validation stage or imply a human preference.
function compareCandidates(receipts: Map<string, Receipt>, candidates: Map<string, PatchOutcome>,
  observation: RevisionObservation, steps: ValidationStepV1[], head?: string) {
  const count = steps.length;
  const compare = receipts.get("compare")!;
  if (!count || compare.checks.length !== count * 2) return;
  const pairs = ["openai", "anthropic"].map((lane, i) => ({ lane, patch: receipts.get("implement_" + lane)?.patch,
    checks: compare.checks.slice(i * count, (i + 1) * count) }));
  if (compare.patch !== canonicalSha256(pairs)) return;
  for (const pair of pairs) {
    const candidate = candidates.get(pair.lane);
    if (!candidate?.submitted || !pair.patch || pair.checks.some(c => c.status === "incomplete" || c.signal || c.exit == null)) continue;
    if (!pair.checks.every((check, i) => checkMatches(steps[i], check, pair.patch!, head))) continue;
    observation.candidateConclusive++;
    candidate.candidateStatus = pair.checks.every(c => c.status === "passed" && c.exit === 0 && c.diagnostic === "ok") ? "passed" : "failed";
    if (candidate.candidateStatus === "passed") observation.candidateVerified++;
  }
}

export function readPatchOutcomes(file: string, options?: CohortOptions) {
  if (!fs.existsSync(file)) return;
  // A stats query must not advance the scheduler's boot generation.
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='run_contracts'").get()) return;
    return patchOutcomes(db, options);
  } finally { db.close(); }
}
