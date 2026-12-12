import type { DecisionPolicy, ManagementAssessment } from "@cuttlefish/contracts";
import * as yaml from "js-yaml";
import type { Employee, OrgChangeRequest } from "../shared/types.js";
import { sha256Hex } from "../shared/audit-log.js";
import { isPlainObject } from "../shared/plain-object.js";
import { managementEvaluator } from "../management-decisions/evaluate.js";
import type { DecisionInput } from "../management-decisions/provider.js";

const recommendationLabels: Record<string, string> = {
  recommend: "Recommend the proposal",
  revise: "Revise the proposal",
  reject: "Recommend against the proposal",
};

function profile(value: unknown) {
  if (!isPlainObject(value)) return null;
  const str = (key: string) => typeof value[key] === "string" ? value[key].slice(0, 120) : null;
  const reporting = value.reportsTo;
  return {
    name: str("name"),
    department: str("department"),
    rank: str("rank"),
    reportsTo: Array.isArray(reporting)
      ? reporting.filter((name): name is string => typeof name === "string").slice(0, 8).map((name) => name.slice(0, 120))
      : str("reportsTo"),
    engine: str("engine"),
    model: str("model"),
    effortLevel: str("effortLevel"),
    lifecycle: str("lifecycle") ?? "active",
    approvalPolicy: str("approvalPolicy"),
    maxCostUsd: typeof value.maxCostUsd === "number" && Number.isFinite(value.maxCostUsd) ? value.maxCostUsd : null,
    toolAccess: value.mcp === true ? "all" : value.mcp === false ? "none" : Array.isArray(value.mcp) ? value.mcp.length : null,
    customCliFlags: Array.isArray(value.cliFlags) && value.cliFlags.length > 0,
    serviceCount: Array.isArray(value.provides) ? value.provides.length : 0,
  };
}

export function buildHrDecisionInput(request: OrgChangeRequest, roster: Map<string, Employee>): DecisionInput {
  const selected = [...roster.values()].sort((a, b) => a.name.localeCompare(b.name));
  const before = request.beforeYaml ? yaml.load(request.beforeYaml, { schema: yaml.JSON_SCHEMA }) : null;
  const after = request.afterYaml ? yaml.load(request.afterYaml, { schema: yaml.JSON_SCHEMA }) : null;
  return {
    role: "hr",
    originId: request.id,
    rubricVersion: "hr-org-change/1",
    materialRevision: sha256Hex(JSON.stringify({
      beforeYaml: request.beforeYaml,
      afterYaml: request.afterYaml,
      rationale: request.rationale,
      evidenceRefs: request.evidenceRefs,
      proposed: request.proposed,
    })),
    state: {
      changeType: request.changeType,
      riskTier: request.riskLevel,
      employee: request.employeeName.slice(0, 120),
      evidenceReferenceCount: request.evidenceRefs.length,
      rationaleSupplied: Boolean(request.rationale),
      changedFields: Object.keys(request.proposed).sort().slice(0, 30).map((key) => key.slice(0, 64)),
      before: profile(before),
      after: profile(after),
      rosterSize: selected.length,
      roster: selected.slice(0, 32).map(profile),
    },
    questions: {
      recommendation: {
        type: "choice",
        instructions: "Assess the organizational change using only the supplied facts. Use insufficient_evidence when the missing responsibilities, objectives, rationale, or roster could change the recommendation.",
        criteria: {
          recommend: "The change appears proportionate and organizationally suitable.",
          revise: "The change describes a justified need but its role, hierarchy, tools or budget merit revision.",
          reject: "The evidence indicates a redundant, unnecessary or unsuitable change.",
          insufficient_evidence: "The supplied evidence cannot support a recommendation.",
        },
      },
      redundancy: { type: "noul", instructions: "Does the proposed role appear likely to overlap an existing role based on the available roster?" },
      roleFit: { type: "noul", instructions: "Do the proposed rank, reporting line and specialization fit the available roster?" },
      budgetFit: { type: "noul", instructions: "Do the proposed engine, effort and budget appear proportionate to the visible role?" },
      risk: {
        type: "score",
        instructions: "Rate exposure from the proposed tool access, budget and organizational changes.",
        criteria: ["Routine", "Needs review", "High operational risk"],
      },
    },
  };
}

export async function assessHrChange(
  request: OrgChangeRequest, roster: Map<string, Employee>, policy: DecisionPolicy,
): Promise<ManagementAssessment> {
  return managementEvaluator.evaluate(buildHrDecisionInput(request, roster), policy);
}

export function formatHrAssessment(result: ManagementAssessment): string {
  if (result.recommendation) return `HR advisory assessment: ${recommendationLabels[result.recommendation]}.`;
  switch (result.status) {
    case "abstained": return "HR advisory assessment needs additional evidence.";
    case "disagreement": return "HR decision providers disagreed. Human review is required.";
    case "deterministic": return "HR is using deterministic checks. Human review is required.";
    case "stale": return "HR assessment is stale. Human review is required.";
    default: return "HR advisory assessment unavailable. Human review is required.";
  }
}
