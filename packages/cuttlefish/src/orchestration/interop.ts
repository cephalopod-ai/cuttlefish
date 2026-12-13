import { z } from "zod";
import { observations } from "../sessions/handoff.js";
import { canonicalSha256 } from "../shared/canonical-json.js";
import { redactText } from "../shared/redact.js";
import { ID_PATTERN } from "./contracts/schema.js";

const id = z.string().regex(ID_PATTERN);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().min(1).max(256);
const relative = label.refine(s => !/[\\:\x00-\x1f]/.test(s) && s.split("/").every(p => p && p !== "." && p !== ".."));
const effects = z.array(z.enum(["read", "write", "execute", "network", "provider", "preference", "rebuild"]))
  .max(7).refine(list => new Set(list).size === list.length);
const uniqueIds = (rows: { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;

const instanceV1 = z.strictObject({
  id, workflow: id, target: label, bodyHash: hash, requested: effects,
  guidance: z.array(z.strictObject({ id, hash: hash.nullable() })).max(32).refine(uniqueIds),
});

/** Includes the ordered dependency list. Hashing only the body misses changes in shared instructions. */
export function workflowRevision(instance: unknown) {
  return canonicalSha256(instanceV1.parse(instance));
}

export const selectionV1 = z.strictObject({
  status: z.enum(["selected", "ambiguous", "abstained"]), provenance: label,
  instances: z.array(instanceV1).max(32).refine(uniqueIds),
}).refine(s => s.status !== "selected" || s.instances.length > 0);

const approval = z.strictObject({ id, workflowId: id, instanceId: id, revision: hash, effects });
const ceilings = {
  hostCeiling: effects, repositoryCeiling: effects,
  planOnly: z.boolean().default(false), readOnly: z.boolean().default(false),
  approvals: z.array(approval).max(64).refine(uniqueIds).default([]),
};

export const authorityV1 = z.strictObject({ ...ceilings, effective: effects.optional() });
const localPolicy = z.strictObject({
  ...ceilings, sourceHashes: z.record(relative, hash).default({}), requiredGuidance: z.record(id, hash).default({}),
});

const evidence = {
  id, partial: z.boolean(), ref: label,
  limitations: z.array(label).max(16).default([]),
};
export const sourceEvidenceV1 = z.strictObject({
  ...evidence, file: relative, fileHash: hash, revision: label,
  start: z.int().positive(), end: z.int().positive(), confidence: z.number().min(0).max(1),
}).refine(s => s.end >= s.start);

// Check identity is inherited from the containing execution. Never import commands or environment variables.
const diagnostic = z.strictObject({
  operation: id, args: z.array(label).max(16), signature: label,
  diagnostic: z.string().max(1024).transform(redactText), at: z.iso.datetime({ offset: true }),
  status: z.enum(["passed", "failed", "incomplete"]), testId: label.optional(), exitCode: z.int().nullable().optional(),
  file: relative.optional(), line: z.int().positive().optional(), fileHash: hash.optional(), ref: label.optional(),
});
const identity = { sourceHash: hash, patch: hash };
export const executionEvidenceV1 = z.strictObject({
  ...evidence, ...identity, instanceId: id, runId: id, sessionId: id, attempt: z.int().positive(),
  provider: label, model: label.nullable(), status: z.enum(["interrupted", "failed", "completed", "incomplete"]),
  diagnostics: z.array(diagnostic).max(32).default([]),
});

export const verificationOutcomeV1 = z.strictObject({
  ...evidence, ...identity, executionId: id, receiptHash: hash.optional(), policyHash: hash.optional(),
  reviewer: z.enum(["unavailable", "independent", "same_family", "unknown", "not_required"]),
  status: z.enum(["failed", "incomplete", "blocked", "passed"]),
});

export const workflowV1 = z.strictObject({
  schemaVersion: z.literal("1"), id, selection: selectionV1, authority: authorityV1,
  sources: z.array(sourceEvidenceV1).max(64).refine(uniqueIds).default([]),
  executions: z.array(executionEvidenceV1).max(32).refine(uniqueIds).default([]),
  verification: z.array(verificationOutcomeV1).max(64).refine(uniqueIds).default([]),
}).refine(w => w.executions.every(e => w.selection.instances.some(i => i.id === e.instanceId))
  && w.verification.every(v => w.executions.some(e => e.id === v.executionId)), "unresolved evidence link");

/** Offline comparison only. Local policy must come from the consumer, never from the exchange envelope. */
export function inspectWorkflow(value: unknown, policy: unknown) {
  const { schemaVersion, id, selection, authority, sources, executions, verification } = workflowV1.parse(value);
  const local = localPolicy.parse(policy);
  const readonly = authority.planOnly || authority.readOnly || local.planOnly || local.readOnly;
  const ceilings = [local.hostCeiling, local.repositoryCeiling, authority.hostCeiling, authority.repositoryCeiling];
  const instances = selection.instances.map(instance => {
    const revision = workflowRevision(instance);
    const ready = instance.guidance.every(g => g.hash !== null)
      && Object.entries(local.requiredGuidance).every(([key, digest]) =>
        instance.guidance.some(g => g.id === key && g.hash === digest));
    const approvals = local.approvals.filter(a => a.workflowId === id && a.instanceId === instance.id && a.revision === revision);
    const effective = !ready || selection.status !== "selected" ? [] : instance.requested.filter(effect =>
      (!readonly || effect === "read") && ceilings.every(list => list.includes(effect))
      && approvals.some(a => a.effects.includes(effect)));
    return { ...instance, revision, ready, effective, localApprovalIds: approvals.map(a => a.id) };
  });

  return {
    schemaVersion, id, trust: "untrusted" as const, selection, authority, instances,
    sources: sources.map(source => {
      const current = Object.hasOwn(local.sourceHashes, source.file) ? local.sourceHashes[source.file] : undefined;
      return { ...source, freshness: !current ? "unknown" : source.fileHash === current ? "matching" : "stale" };
    }),
    executions: executions.map(({ diagnostics, ...execution }) => {
      const history = diagnostics.map(check => ({ ...check, workspace: execution.sourceHash, patch: execution.patch }));
      return { ...execution, failures: observations(history).unresolved,
        diagnostics: diagnostics.map(({ args, ...check }) => ({ ...check, spec: canonicalSha256(args) })) };
    }),
    verification: verification.map(outcome => ({
      ...outcome, trusted: false as const, appliesToExecution: executions.some(e =>
        e.id === outcome.executionId && e.sourceHash === outcome.sourceHash && e.patch === outcome.patch),
    })),
  };
}
