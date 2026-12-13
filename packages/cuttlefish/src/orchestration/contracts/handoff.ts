import type Database from "better-sqlite3";
import type { HandoffEvidence, ObservedCheck } from "../../sessions/handoff.js";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import { patchDigest } from "../lane-selection.js";
import type { WorktreeHandle } from "../worktree.js";
import type { BoundContract } from "./store.js";
import { readVerification, type Verification } from "./verification.js";

function checks(bound: BoundContract, view: Verification): ObservedCheck[] {
  if (!view.patch || view.reason || (view.status !== "passed" && view.status !== "failed")) return [];
  return (view.checks ?? []).map(c => {
    const step = bound.contract.validation?.steps.find(s => s.id === c.id);
    // Only host-defined operations have a safe argv fallback on older receipts.
    const legacy = step && ["sha256", "wasm-i32"].includes(step.argv[0]) ? step.argv : undefined;
    return { operation: c.id, args: [c.spec], workspace: bound.digest, patch: view.patch!,
      command: legacy ?? c.command, exitCode: c.exit, signature: c.signature, diagnostic: c.diagnostic,
      testId: c.testId, file: c.file ?? legacy?.[1], fileHash: c.fileHash, line: c.line, ref: view.outputRef,
      at: c.completedAt ?? c.startedAt, status: c.status };
  });
}

function progress(db: Database.Database, bound: BoundContract) {
  const { contract, graph } = bound;
  const rows = db.prepare("SELECT stage_key,state FROM run_stages WHERE contract_id=? ORDER BY ordinal")
    .all(bound.id) as Array<{ stage_key: string; state: string }>;
  const stages = graph.stages.map(({ id, dependsOn }, i) => ({
    id, dependsOn, state: rows[i]?.stage_key === id ? rows[i].state : "unknown",
  }));
  return {
    repository: contract.cwd ? canonicalSha256(contract.cwd) : undefined,
    head: bound.head, revision: bound.revision, source: bound.digest,
    workUnit: [contract.taskId, stages.find(s => s.state === "running")?.id].filter(Boolean).join("/"),
    stages,
    pendingDecisions: stages.filter((s, i) => graph.stages[i].kind === "human_gate"
      && (s.state === "pending" || s.state === "running")).map(s => s.id),
    constraint: `Completion policy ${contract.completionPolicy}. Source drift policy ${contract.sourceDriftPolicy}. Recheck current authority.`,
    resourceLimit: contract.routing?.leaseDurationMs ? `Requested lease duration ${contract.routing.leaseDurationMs} ms` : undefined,
  };
}

export function retainedHandoff(db: Database.Database, bound: BoundContract): HandoffEvidence | undefined {
  const view = readVerification(db, bound);
  const observations = checks(bound, view);
  if (!observations.length) return;
  // Validation binds a retained artifact. After restart the session's files
  // may no longer match it, so no prior pass is a current verified claim.
  return { ...progress(db, bound), patch: view.patch, checks: observations, retainedOnly: true, expires: Date.now() + 60_000 };
}

function previousFailures(db: Database.Database, bound: BoundContract) {
  // A retry has a fresh contract id. Require the same task, policy, graph,
  // source, routing and immediately preceding revision. Never expose peers.
  if (bound.revision < 2 || bound.contract.mode === "dual_lane") return [];
  const prior = db.prepare(`SELECT contract_id,run_id FROM run_contracts
    WHERE task_id=? AND coordinator_id=? AND revision=? AND source_snapshot_sha256=? AND contract_sha256=?
    AND compiled_graph_sha256=? AND phase='failed' AND outcome='failed'`)
    .get(bound.contract.taskId, bound.contract.coordinatorId, bound.revision - 1, bound.digest,
      canonicalSha256(bound.contract), canonicalSha256(bound.graph)) as { contract_id: string; run_id: string } | undefined;
  if (!prior) return [];
  const view = readVerification(db, { ...bound, id: prior.contract_id, runId: prior.run_id, revision: bound.revision - 1 });
  return checks(bound, view).filter(c => c.status === "failed");
}

// Git produces these headers with explicit a/ and b/ prefixes. Treat quoted
// or ambiguous paths as unknown. Never open files named in a diff.
function fileSummary(patch: Buffer) {
  const limit = 1 << 20;
  let filesTruncated = patch.length > limit;
  const changedFiles = new Set<string>();
  const prefix = patch.subarray(0, limit).toString("utf8");
  for (const match of prefix.matchAll(/^diff --git (.+)\n/gm)) {
    const [from, to, extra] = match[1].split(" b/");
    if (!from.startsWith("a/") || !to || extra !== undefined || /["\uFFFD]/.test(match[1])) {
      filesTruncated = true;
      continue;
    }
    changedFiles.add(from.slice(2));
    changedFiles.add(to);
    if (changedFiles.size > 20) { filesTruncated = true; break; }
  }
  return { changedFiles: [...changedFiles].slice(0, 20), filesTruncated };
}

export function liveHandoff(db: Database.Database, boot: number, bound: BoundContract,
  handle: WorktreeHandle, patch: Buffer, ranges: HandoffEvidence["ranges"], retryOnly: boolean): HandoffEvidence | undefined {
  if (handle.taskId !== bound.contract.taskId || handle.baseRevision !== bound.head || !bound.runId) return;
  if (!db.prepare(`SELECT 1 FROM live_contract_bindings b JOIN run_contracts c USING(contract_id,task_id,coordinator_id)
    JOIN live_run_continuations l USING(task_id,coordinator_id)
    WHERE c.contract_id=? AND c.revision=? AND c.phase='executing' AND c.boot_generation=? AND c.run_id=?
    AND c.source_snapshot_sha256=? AND l.state='dispatching' AND l.run_id=c.run_id AND l.boot_generation=c.boot_generation`)
    .get(bound.id, bound.revision, boot, bound.runId, bound.digest)) return;
  const observations = previousFailures(db, bound);
  if (retryOnly && !observations.length) return;
  return { ...progress(db, bound), ...fileSummary(patch), patch: patchDigest(patch),
    checks: observations, ranges, expires: Date.now() + 30_000 };
}
