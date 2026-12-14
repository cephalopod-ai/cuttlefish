import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inspectWorkflow, workflowRevision, workflowV1 } from "../interop.js";

function fixture() {
  const input = workflowV1.parse(JSON.parse(readFileSync(new URL("./fixtures/workflow-v1.json", import.meta.url), "utf8")));
  const fix = input.selection.instances[1];
  const approval = { id: "local", workflowId: input.id, instanceId: fix.id, revision: workflowRevision(fix), effects: fix.requested };
  const policy = { hostCeiling: fix.requested, repositoryCeiling: fix.requested, approvals: [approval] };
  return { input, policy, fix, approval };
}

describe("offline workflow exchange", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/workflow-acceptance-v1.json", import.meta.url), "utf8"));
  it.each(vectors.cases as Array<{ name: string; local?: object; verification?: unknown[];
    effective: string[]; freshness?: string; matches?: boolean[] }>)("matches portable vector $name", row => {
    const input = JSON.parse(readFileSync(new URL("./fixtures/" + vectors.envelope, import.meta.url), "utf8"));
    const report = inspectWorkflow({ ...input, verification: row.verification ?? input.verification },
      { ...vectors.local, ...row.local });
    expect(report.instances.map(i => i.id)).toEqual(vectors.expectedOrder);
    expect(report.instances.map(i => i.effective)).toEqual([[], row.effective, []]);
    expect(report.executions.map(e => e.provider)).toEqual(vectors.expectedProviders);
    expect(report.sources[0].freshness).toBe(row.freshness ?? "unknown");
    expect(report.verification.map(v => v.appliesToExecution)).toEqual(row.matches ?? [true]);
    expect(report.verification.every(v => !v.trusted)).toBe(true);
  });

  it("retains repeated workflow types in order with distinct targets", () => {
    const { input, policy } = fixture();
    const report = inspectWorkflow(input, policy);
    expect(report.instances.map(i => [i.workflow, i.target])).toEqual([
      ["audit", "src/server.ts"], ["repair", "defect-7"], ["audit", "patch-1"],
    ]);
    expect(report.instances.map(i => i.effective)).toEqual([[], policy.hostCeiling, []]);
    expect(report.selection.provenance).toBe("operator");
  });

  it.each(["ambiguous", "abstained"] as const)("keeps %s selections inactive", status => {
    const { input, policy } = fixture();
    input.selection.status = status;
    const report = inspectWorkflow(input, policy);
    expect(report.selection.status).toBe(status);
    expect(report.instances[1].effective).toEqual([]);
  });

  it("intersects every ceiling and ignores imported approvals and permissions", () => {
    const { input, policy, approval } = fixture();
    input.authority.approvals = [approval];
    input.authority.effective = ["write"];
    const inspect = (changes: object) => inspectWorkflow(input, { ...policy, ...changes }).instances[1].effective;
    expect(inspect({ approvals: [] })).toEqual([]);
    expect(inspect({ approvals: [{ ...approval, workflowId: "elsewhere" }] })).toEqual([]);
    expect(inspect({ approvals: [{ ...approval, instanceId: "after" }] })).toEqual([]);
    expect(inspect({ planOnly: true })).toEqual(["read"]);
    expect(inspect({ readOnly: true })).toEqual(["read"]);
    expect(inspect({ repositoryCeiling: ["write"], hostCeiling: ["read"] })).toEqual([]);
    input.authority.planOnly = true;
    expect(inspect({})).toEqual(["read"]);
    input.authority.hostCeiling = ["write"];
    expect(inspect({})).toEqual([]);
  });

  it("invalidates approval for shared guidance drift, omission or absence", () => {
    const { input, policy, fix, approval } = fixture();
    const original = fix.bodyHash;
    fix.guidance[0].hash = "b".repeat(64);
    expect(fix.bodyHash).toBe(original);
    expect(inspectWorkflow(input, policy).instances[1].effective).toEqual([]);
    fix.guidance[0].hash = null;
    approval.revision = workflowRevision(fix);
    expect(inspectWorkflow(input, policy).instances[1].effective).toEqual([]);
    fix.guidance = [];
    approval.revision = workflowRevision(fix);
    expect(inspectWorkflow(input, { ...policy, requiredGuidance: { rules: original } }).instances[1].effective).toEqual([]);
  });

  it("marks missing and stale identities, while even a fresh file stays partial and untrusted", () => {
    const { input, policy } = fixture();
    const source = input.sources[0];
    expect(inspectWorkflow(input, policy).sources[0].freshness).toBe("unknown");
    const sourceHashes = { [source.file]: "a".repeat(64) };
    expect(inspectWorkflow(input, { ...policy, sourceHashes }).sources[0].freshness).toBe("stale");
    sourceHashes[source.file] = source.fileHash;
    const result = inspectWorkflow(input, { ...policy, sourceHashes });
    expect(result.trust).toBe("untrusted");
    expect(result.sources[0]).toMatchObject({ ...source, freshness: "matching" });
  });

  it("preserves provider interruption, repeated failures and failed verification separately", () => {
    const { input, policy } = fixture();
    const report = inspectWorkflow(input, policy);
    expect(report.executions.map(e => [e.provider, e.status])).toEqual([["alpha", "interrupted"], ["beta", "completed"]]);
    expect(report.executions[0].failures[0]).toMatchObject({ count: 2, diagnostic: "API_KEY=[REDACTED]" });
    expect(JSON.stringify(report)).not.toContain("abcd");
    expect(report.verification[0]).toMatchObject({ status: "failed", reviewer: "unavailable", trusted: false });
    input.verification[0].status = "passed";
    input.verification[0].patch = "a".repeat(64);
    expect(inspectWorkflow(input, policy).verification[0]).toMatchObject({ appliesToExecution: false, trusted: false });
  });

  it("rejects malformed references, unsupported versions, duplicate identities and dangling links", () => {
    const { input, policy, fix } = fixture();
    expect(() => inspectWorkflow({ ...input, schemaVersion: "2" }, policy)).toThrow();
    expect(() => inspectWorkflow({ ...input, dispatch: true }, policy)).toThrow();
    expect(() => inspectWorkflow({ ...input, executions: [] }, policy)).toThrow();
    expect(() => inspectWorkflow({ ...input, sources: [{ ...input.sources[0], file: "../private" }] }, policy)).toThrow();
    input.selection.instances.push(fix);
    expect(() => inspectWorkflow(input, policy)).toThrow();
  });
});
