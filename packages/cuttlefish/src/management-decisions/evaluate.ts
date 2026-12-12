import { randomUUID } from "node:crypto";
import { MANAGEMENT_DECISION_DEFAULTS } from "@cuttlefish/contracts";
import type {
  DecisionAttempt, DecisionFailure, DecisionPolicy, DecisionRole, DecisionTarget, ManagementAssessment,
} from "@cuttlefish/contracts";
import { sha256Hex } from "../shared/audit-log.js";
import { canonicalJsonStringify } from "../shared/canonical-json.js";
import { clefConfigured, createClefProvider } from "./clef.js";
import { DecisionProviderError, type DecisionInput, type DecisionProvider } from "./provider.js";

const HOUR_MS = 60 * 60_000;
const MAX_INPUT_BYTES = 20_000;
const MAX_CONCURRENT = 4;
const CIRCUIT_COOLDOWN_MS = 60_000;

export function decisionTargets(policy: DecisionPolicy): DecisionTarget[] {
  if (!("primary" in policy)) return [];
  return policy.secondary ? [policy.primary, policy.secondary] : [policy.primary];
}

export function decisionAvailability(target: DecisionTarget): "configured" | "unavailable" | "unqualified" {
  // The qualified MSP host cannot prove that native built-in tools were
  // removed. A conversational MuseEngine run cannot satisfy this boundary.
  if (target.provider === "muse") return "unqualified";
  return clefConfigured() ? "configured" : "unavailable";
}

export function decisionRevision(input: DecisionInput): string {
  return sha256Hex(canonicalJsonStringify(input));
}

function recommendation(attempt: DecisionAttempt, threshold: number): string | undefined {
  if (attempt.status !== "answered" && attempt.status !== "abstained") return undefined;
  const answer = attempt.answers.recommendation;
  if (answer?.type !== "choice" || answer.choice === "insufficient_evidence") return undefined;
  // The probability threshold applies only to observed distributions.
  if (!answer.probabilities) return answer.choice;
  const winner = answer.probabilities[answer.choice];
  if (winner < threshold || Object.values(answer.probabilities).filter((p) => p === winner).length > 1) return undefined;
  return answer.choice;
}

/** Runs at most one attempt per provider, with a shared deadline and call budget. */
export class ManagementDecisionEvaluator {
  private readonly callTimes: Record<DecisionRole, number[]> = { hr: [], programManager: [] };
  private readonly circuits = new Map<string, { failures: number; retryAfter: number }>();
  private inFlight = 0;

  constructor(private readonly providers: Record<DecisionTarget["provider"], DecisionProvider>) {}

  async evaluate(input: DecisionInput, policy: DecisionPolicy, cancellation?: AbortSignal): Promise<ManagementAssessment> {
    const base: ManagementAssessment = {
      id: randomUUID(),
      role: input.role,
      originId: input.originId,
      rubricVersion: input.rubricVersion,
      stateRevision: decisionRevision(input),
      evaluatedAt: new Date().toISOString(),
      mode: policy.mode,
      status: "deterministic",
      attempts: [],
    };
    if (!("primary" in policy)) return base;

    const targets = decisionTargets(policy);
    const invalidSize = Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES
      || Object.keys(input.questions).length < 1 || Object.keys(input.questions).length > 64;
    if (invalidSize) {
      return {
        ...base,
        status: "unavailable",
        attempts: targets.map((target) => ({ ...targetReceipt(target, 0), status: "input_limit" })),
      };
    }

    const threshold = policy.minProbability ?? MANAGEMENT_DECISION_DEFAULTS.minProbability;
    const deadline = performance.now() + (policy.timeoutMs ?? MANAGEMENT_DECISION_DEFAULTS.timeoutMs);
    const attempt = (target: DecisionTarget, slotsRemaining: number) => this.attempt(
      target, input, threshold, policy.maxAttemptsPerHour ?? MANAGEMENT_DECISION_DEFAULTS.maxAttemptsPerHour,
      Math.floor((deadline - performance.now()) / slotsRemaining), cancellation,
    );

    if (policy.mode === "compare" && policy.secondary) {
      const attempts = await Promise.all([attempt(policy.primary, 1), attempt(policy.secondary, 1)]);
      const [first, second] = attempts.map((result) => recommendation(result, threshold));
      const status = first && second ? (first === second ? "answered" : "disagreement")
        : attempts.some((result) => result.status === "abstained") ? "abstained" : "unavailable";
      return {
        ...base,
        status,
        attempts,
        ...(status === "answered" ? { recommendation: first } : {}),
      };
    }

    const attempts = [await attempt(policy.primary, targets.length)];
    if (attempts[0].status !== "answered" && policy.secondary && !cancellation?.aborted) {
      attempts.push(await attempt(policy.secondary, 1));
    }
    const selectedAttempt = attempts.findIndex((result) => result.status === "answered");
    if (selectedAttempt < 0) {
      return { ...base, status: attempts.some((result) => result.status === "abstained") ? "abstained" : "unavailable", attempts };
    }
    return {
      ...base,
      status: "answered",
      attempts,
      selectedAttempt,
      recommendation: recommendation(attempts[selectedAttempt], threshold),
    };
  }

  private async attempt(
    target: DecisionTarget,
    input: DecisionInput,
    threshold: number,
    budget: number,
    timeoutMs: number,
    cancellation?: AbortSignal,
  ): Promise<DecisionAttempt> {
    const started = performance.now();
    const receipt = () => targetReceipt(target, Math.round(performance.now() - started));
    const fail = (status: DecisionFailure): DecisionAttempt => ({ ...receipt(), status });
    if (cancellation?.aborted) return fail("cancelled");
    if (timeoutMs <= 0) return fail("deadline");
    const key = target.provider;
    const now = Date.now();
    const circuit = this.circuits.get(key);
    if (circuit && now < circuit.retryAfter) return fail("circuit_open");
    const calls = this.callTimes[input.role] = this.callTimes[input.role].filter((time) => time > now - HOUR_MS);
    if (calls.length >= budget || this.inFlight >= MAX_CONCURRENT) return fail("budget");

    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
    this.inFlight += 1;
    calls.push(now);
    try {
      const provider = this.providers[target.provider];
      const result = await provider(target, input, signal);
      signal.throwIfAborted();
      this.circuits.delete(key);
      const valid = { ...receipt(), ...result, status: "answered" as const };
      return recommendation(valid, threshold) ? valid : { ...valid, status: "abstained" };
    } catch (error) {
      const reason = cancellation?.aborted ? "cancelled" : deadline.aborted ? "deadline"
        : error instanceof DecisionProviderError ? error.reason : "provider_error";
      if (reason === "provider_error" || reason === "deadline" || reason === "quota" || reason === "invalid_response") {
        const failures = (this.circuits.get(key)?.failures ?? 0) + 1;
        this.circuits.set(key, { failures, retryAfter: failures >= 3 || reason === "quota" ? Date.now() + CIRCUIT_COOLDOWN_MS : 0 });
      }
      return fail(reason);
    } finally {
      this.inFlight -= 1;
    }
  }
}

function targetReceipt(target: DecisionTarget, latencyMs: number) {
  return { provider: target.provider, configuredModel: target.model, latencyMs };
}

export const managementEvaluator = new ManagementDecisionEvaluator({
  clef: createClefProvider((input, init) => globalThis.fetch(input, init)),
  muse: async () => { throw new DecisionProviderError("unqualified"); },
});
