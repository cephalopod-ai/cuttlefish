import { canonicalSha256 } from "../../shared/canonical-json.js";
import type { RunContractV1 } from "./schema.js";

// A descriptive cohort, separate from the exact, authorized verification digest.
// Keep difficulty, permissions and tool context, omit case-specific expected values.
export function comparisonKey(contract: RunContractV1, project: string, routing: string) {
  const checks = contract.validation?.steps.map(({ argv, timeoutMs, network, environment }) => {
    const [op, target, definition] = argv;
    const limits = { timeoutMs, network, environment };
    if (op !== "profile-v1") return { ...limits, op, extension: target?.split(".").at(-1) };
    const profile = JSON.parse(definition);
    return { ...limits, op, stack: target, category: profile.category, files: profile.files.length,
      tests: profile.testIds?.length ?? profile.tests?.length, baseline: !!profile.baseline, image: profile.image };
  });
  return canonicalSha256({ project, routing, checks, mode: contract.mode, review: contract.review,
    gates: contract.humanGates.map(g => [g.afterStage, g.allowedDecisions]), completion: contract.completionPolicy,
    budget: contract.estimatedContextTokens, lease: contract.routing?.leaseDurationMs, effort: contract.routing?.effortLevel });
}
