import fs from "node:fs";
import Database from "better-sqlite3";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { runContractV1Schema } from "./schema.js";
import { compileStageGraph } from "./compiler.js";
import { readVerification } from "./verification.js";

export interface PatchOutcome {
  first?: boolean; repository?: string; status: string; revision: number; policy: string; latency: number | null; blocker: boolean;
}

type Submitted = {
  contract_id: string; revision: number; run_id: string; contract_json: string; contract_sha256: string;
  source_snapshot_json: string; compiled_graph_json: string; first_revision: number; source_snapshot_sha256: string; compiled_graph_sha256: string; session_id: string;
  created_at: string; terminal_at: string | null; selected: string | null; lane: string;
};

// Use the actual submitted patch as the denominator. A comparison and a
// human preference are not conclusive final validation of the losing patch.
export function patchOutcomes(db: Database.Database) {
  const results = new Map<string, PatchOutcome>();
  const submissions = db.prepare(`SELECT c.contract_id,c.revision,c.run_id,c.contract_json,c.contract_sha256,
    c.source_snapshot_json,c.compiled_graph_json,c.source_snapshot_sha256,c.compiled_graph_sha256,a.session_id,c.created_at,c.terminal_at,
    min(c.revision) OVER (PARTITION BY c.task_id,c.coordinator_id,c.task_sha256) first_revision,
    d.decision selected,json_extract(e.metadata_json,'$.lane') lane
    FROM run_contracts c JOIN run_stages s USING(contract_id) JOIN run_attempts a USING(stage_id)
    JOIN run_evidence e ON e.attempt_id=a.attempt_id AND e.contract_id=c.contract_id
    LEFT JOIN run_gate_decisions d ON d.contract_id=c.contract_id AND d.gate_type='selection'
    WHERE s.kind='implement' AND a.session_id IS NOT NULL AND json_valid(e.metadata_json)
    ORDER BY e.created_at DESC LIMIT 250`).all() as Submitted[];
  const budget = { remaining: 64 << 20 };
  for (const row of submissions) {
    const outcome: PatchOutcome = { first: row.revision === row.first_revision && (row.lane === (row.selected ?? "openai")
      || !["openai", "anthropic"].includes(row.lane)), status: "unknown", revision: row.revision, policy: "unknown", latency: null, blocker: false };
    results.set(row.session_id, outcome);
    try {
      const contract = runContractV1Schema.parse(JSON.parse(row.contract_json));
      const graph = compileStageGraph(contract);
      const source = JSON.parse(row.source_snapshot_json);
      if (canonicalSha256(contract) !== row.contract_sha256 || canonicalSha256(graph) !== row.compiled_graph_sha256
        || canonicalSha256(JSON.parse(row.compiled_graph_json)) !== row.compiled_graph_sha256
        || canonicalSha256(source) !== row.source_snapshot_sha256) continue;
      outcome.repository = source.repositoryKind;
      if (contract.mode !== "dual_lane") outcome.first = row.revision === row.first_revision;
      outcome.policy = canonicalSha256([contract.validation, contract.review, contract.humanGates]);
      if (contract.mode === "dual_lane" && row.selected !== row.lane) continue;
      const view = readVerification(db, { contract, graph, revision: row.revision, id: row.contract_id,
        digest: row.source_snapshot_sha256, runId: row.run_id }, budget);
      outcome.status = view.status;
      outcome.blocker = view.status === "failed" && !view.checks;
      if (row.terminal_at) outcome.latency = Date.parse(row.terminal_at) - Date.parse(row.created_at);
    } catch { outcome.status = "unknown"; }
  }
  return results;
}

export function readPatchOutcomes(file: string) {
  if (!fs.existsSync(file)) return;
  // A stats query must not advance the scheduler's boot generation.
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='run_contracts'").get()) return;
    return patchOutcomes(db);
  } finally { db.close(); }
}
