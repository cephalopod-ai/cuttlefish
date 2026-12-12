import { CLEF_MODELS } from "@cuttlefish/contracts";
import { isPlainObject, pushUnknownKeys } from "./config-schema-primitives.js";

function validateTarget(problems: string[], path: string, value: unknown): void {
  if (!isPlainObject(value)) {
    problems.push(`${path} must be a mapping with a provider`);
    return;
  }
  pushUnknownKeys(problems, value, ["provider", "model"], path);
  if (value.provider !== "clef" && value.provider !== "muse") {
    problems.push(`${path}.provider must be clef or muse`);
  } else if (value.model !== undefined && (
    typeof value.model !== "string" ||
    (value.provider === "clef"
      ? !(CLEF_MODELS as readonly string[]).includes(value.model)
      : !/^muse-[a-z0-9][a-z0-9.-]{0,95}$/.test(value.model) || value.model.endsWith("-contributor"))
  )) {
    problems.push(`${path}.model is invalid for ${value.provider}`);
  }
}

export function validateManagementDecisions(problems: string[], value: unknown): void {
  const section = "managementDecisions";
  if (!isPlainObject(value)) {
    problems.push(`${section} must be a mapping`);
    return;
  }
  pushUnknownKeys(problems, value, ["hr", "programManager"], section);
  for (const role of ["hr", "programManager"] as const) {
    const policy = value[role];
    if (policy === undefined) continue;
    const path = `${section}.${role}`;
    if (!isPlainObject(policy)) {
      problems.push(`${path} must be a mapping`);
      continue;
    }
    const { mode, primary, secondary } = policy;
    if (mode === "existing" || mode === "deterministic") {
      pushUnknownKeys(problems, policy, ["mode"], path);
      continue;
    }
    if (mode !== "advisory" && mode !== "compare" && (mode !== "shadow" || role !== "hr")) {
      problems.push(`${path}.mode is invalid for ${role}`);
      continue;
    }
    pushUnknownKeys(problems, policy, ["mode", "primary", "secondary", "timeoutMs", "minProbability", "maxAttemptsPerHour"], path);
    validateTarget(problems, `${path}.primary`, primary);
    if (secondary !== undefined || mode === "compare") validateTarget(problems, `${path}.secondary`, secondary);
    if (isPlainObject(primary) && isPlainObject(secondary) && primary.provider === secondary.provider) {
      problems.push(`${path}.secondary must use a different provider`);
    }
    for (const [key, min, max] of [["timeoutMs", 250, 120_000], ["maxAttemptsPerHour", 1, 1_000]] as const) {
      const number = policy[key];
      if (number !== undefined && (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max)) {
        problems.push(`${path}.${key} must be an integer from ${min} to ${max}`);
      }
    }
    const { minProbability } = policy;
    if (minProbability !== undefined &&
      (typeof minProbability !== "number" || !Number.isFinite(minProbability) || minProbability < 0.5 || minProbability > 1)) {
      problems.push(`${path}.minProbability must be between 0.5 and 1`);
    }
  }
}
