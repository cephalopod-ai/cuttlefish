import { isImplementerRole, isReviewerRole } from "../role-kinds.js";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { LiveRunMode, LiveRunTaskPayload } from "../live-run.js";
import { gitHeadRevision, patchGitWorkspace } from "../worktree.js";
import type { OrchestrationConfig } from "../types.js";
import { patchDigest } from "../lane-selection.js";
import { canonicalizeRunContract, canonicalizeSourceSnapshotForHash, hashTaskIdentity } from "./canonicalize.js";
import { compileStageGraph } from "./compiler.js";
import { runContractV1Schema, type RunContractV1 } from "./schema.js";
import type { SourceSnapshotHashInputV1 } from "./types.js";
import { assertSupportedCheck, policy } from "./checks.js";
import { checksPolicy } from "./validation-profiles.js";

export function authorize(contract: RunContractV1) {
  const approved = (process.env.CUTTLEFISH_RUN_CONTRACT_SHA256 ?? "").split(",").map(value => value.trim());
  if (!approved.includes(canonicalizeRunContract(contract))) {
    throw new Error("Run contract lacks operator authorization");
  }
}

// Never hash boot/time metadata. Git's binary patch includes non-ignored new
// files, staged changes and the final contents of unstaged files.
export function captureSource(contract: RunContractV1, config: OrchestrationConfig) {
  const cwd = fs.realpathSync(contract.cwd!);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, timeout: 10000, maxBuffer: 8 << 20 });
  if (fs.realpathSync(git("rev-parse", "--show-toplevel").toString().trim()) !== cwd) {
    throw new Error("Verification requires a Git repository root");
  }
  const headCommit = gitHeadRevision(cwd);
  const patch = patchGitWorkspace(cwd, [], 10000, headCommit);
  const source: SourceSnapshotHashInputV1 = {
    repoRootIdentity: canonicalSha256(cwd), headCommit,
    trackedDiffSha256: patchDigest(patch),
    untrackedManifestSha256: patchDigest(git("ls-files", "--others", "--exclude-standard", "-z")),
    repositoryKind: patch.length ? "dirty" : "clean",
    taskSha256: hashTaskIdentity(contract), contractSha256: canonicalizeRunContract(contract),
    workerRoutingConfigSha256: canonicalSha256(config), orchestrationPolicySha256: checksPolicy(contract.validation?.steps ?? [], policy),
  };
  return { source, patch, digest: canonicalizeSourceSnapshotForHash(source) };
}

export function parseAdmission(input: unknown, mode: LiveRunMode | undefined, config: OrchestrationConfig) {
  if (!input || typeof input !== "object" || !("schemaVersion" in input)) return;
  const contract = runContractV1Schema.parse(input);
  if (mode && mode !== contract.mode) throw new Error("Conflicting run modes");
  const dual = contract.mode === "dual_lane";
  const review = contract.mode === "single_worker_with_review";
  const roles = contract.routing?.requiredRoles ?? (dual ? ["openaiImplementer", "anthropicImplementer"] : []);
  const definition = (id: string) => config.roles.find(r => r.id === id);
  const gate = contract.humanGates[0];
  const humanOnly = contract.completionPolicy === "human_acceptance";
  const supportedGate = review
    ? gate?.afterStage === "review" || (!humanOnly && gate?.afterStage === "validate")
    : gate?.afterStage === "implement";
  if ((!dual && !review && contract.mode !== "single_worker") || !contract.cwd
    || (!humanOnly && (contract.completionPolicy !== "evidence_required" || !contract.validation?.steps.length))
    || (humanOnly && (contract.validation?.steps.length || !gate))
    || (gate && (dual || contract.humanGates.length !== 1 || !supportedGate || gate.id === "selection"))
    || (review ? !contract.review?.required || (contract.review.maxRevisionPasses !== 0
      && (!contract.review.automaticRevisions || contract.review.maxRevisionPasses > 3)) : !!contract.review)
    || contract.successCriteria.some(c => c.evidence.some(e => e.kind !== "validation_step"
      && !(gate && e.kind === "human_gate") && !(review && e.kind === "review_gate")))
    || roles.length !== (dual || review ? 2 : 1) || contract.routing?.optionalRoles?.length
    || (dual && !isImplementerRole(roles[1], definition(roles[1])))
    || !isImplementerRole(roles[0], definition(roles[0])) || (review && !isReviewerRole(roles[1], definition(roles[1])))) {
    throw new Error("Unsupported verification policy, mode, routing or criteria");
  }
  if (roles.some(id => !definition(id)) || new Set(roles).size !== roles.length) throw Error("Unknown or duplicate contract role");
  authorize(contract);
  contract.validation?.steps.forEach(assertSupportedCheck);
  const workers = config.workers.filter(w => (w.workspacePolicy === "isolated_worktree" || review)
    && (!contract.routing?.allowedWorkerIds || contract.routing.allowedWorkerIds.includes(w.id)));
  if (!workers.some(w => w.workspacePolicy === "isolated_worktree")) throw new Error("Verification requires an isolated worker");
  const graph = compileStageGraph(contract);
  const { source, digest } = captureSource(contract, config);
  if (dual && source.repositoryKind !== "clean") throw Error("Dual lane requires a clean base");
  const { taskId, coordinatorId, cwd, prompt, title } = contract;
  const payload = { taskId, coordinatorId, cwd, prompt, title, mode: contract.mode,
    ...contract.routing, ...(dual ? { openaiRole: roles[0], anthropicRole: roles[1] } : {}), allowedWorkerIds: workers.map(w => w.id) };
  return { id: randomUUID(), contract, graph, source, digest, payload };
}

export type Admission = NonNullable<ReturnType<typeof parseAdmission>>;

export function payloadHash(task: LiveRunTaskPayload) {
  const { enqueueHeadSha: _enqueue, ...stable } = task;
  return canonicalSha256(stable);
}
