import { describe, expect, it, vi } from "vitest";
import { CLEF_MODELS } from "@cuttlefish/contracts";
import { createClefProvider } from "../clef.js";
import { decisionRevision, ManagementDecisionEvaluator } from "../evaluate.js";
import { DecisionProviderError, type DecisionInput, type DecisionProvider } from "../provider.js";
import { validateConfigShape } from "../../shared/config-schema.js";

const input: DecisionInput = {
  role: "hr",
  originId: "request-1",
  rubricVersion: "test/1",
  materialRevision: "local-only",
  state: { count: 2 },
  questions: {
    recommendation: { type: "choice", instructions: "Advise", criteria: { recommend: "Recommend", revise: "Revise" } },
    overlap: { type: "noul", instructions: "Is there overlap?" },
    risk: { type: "score", instructions: "Rate risk", criteria: ["low", "medium", "high"] },
  },
};
const clef = { provider: "clef" } as const;
const muse = { provider: "muse" } as const;

function output(model = "clef-2") {
  return {
    success: true,
    result: {
      model,
      answers: {
        recommendation: { type: "choice", choice: "recommend", confidence: 0.8, probabilities: { recommend: 0.8, revise: 0.2 } },
        overlap: { type: "noul", noul: 0.24 },
        risk: { type: "score", score: 0.8, confidence: 0.6, probabilities: { 0: 0.3, 1: 0.6, 2: 0.1 }, legend: { 0: "low", 1: "medium", 2: "high" } },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    },
  };
}
const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_AUTH_TOKEN: "fixture" };

describe("Workers AI decision adapter", () => {
  it.each(CLEF_MODELS)("sends the documented Workers AI schema for %s", async (model) => {
    const selector = model.split("/").at(-1);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(output(selector)));
    const signal = new AbortController().signal;
    const result = await createClefProvider(fetcher, env)({ provider: "clef", model }, input, signal);
    expect(fetcher).toHaveBeenCalledWith(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`,
      expect.objectContaining({
        body: JSON.stringify({ model: selector, state: input.state, questions: input.questions }),
        signal, redirect: "error",
      }),
    );
    expect(result).toMatchObject({
      model, usage: { inputTokens: 100, outputTokens: 0 },
      answers: {
        recommendation: { choice: "recommend", probabilities: { recommend: 0.8, revise: 0.2 }, confidence: { source: "native_distribution" } },
        overlap: { probabilityYes: 0.24 },
        risk: { score: 0.8, probabilities: { 0: 0.3, 1: 0.6, 2: 0.1 } },
      },
    });
    expect(result.usage?.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("rejects malformed results and hides provider error bodies", async () => {
    const response = output();
    response.result.answers.recommendation.probabilities.revise = 0.8;
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(new Response("private error message", { status: 429 }));
    const provider = createClefProvider(fetcher, env);
    const signal = new AbortController().signal;
    await expect(provider(clef, input, signal)).rejects.toThrow("invalid_response");
    await expect(provider(clef, input, signal)).rejects.toThrow("quota");
    await expect(createClefProvider(fetcher, {})(clef, input, signal)).rejects.toThrow("unavailable");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

function answer(choice: string, probability = 0.8): DecisionProvider {
  return async () => ({
    model: "fixture",
    answers: {
      recommendation: { type: "choice", choice, probabilities: { [choice]: probability, other: 1 - probability } },
    },
  });
}

describe("management assessment policy", () => {
  it("records uncertainty separately and falls back only once", async () => {
    const evaluator = new ManagementDecisionEvaluator({ clef: answer("recommend", 0.55), muse: answer("revise") });
    const assessment = await evaluator.evaluate(input, { mode: "advisory", primary: clef, secondary: muse });
    expect(assessment).toMatchObject({
      stateRevision: decisionRevision(input),
      status: "answered",
      selectedAttempt: 1,
      recommendation: "revise",
      attempts: [{ status: "abstained", provider: "clef" }, { status: "answered", provider: "muse" }],
    });
    expect(decisionRevision({ ...input, originId: "request-2" })).not.toBe(assessment.stateRevision);
  });

  it("preserves two independent opinions and withholds a disputed recommendation", async () => {
    const evaluator = new ManagementDecisionEvaluator({ clef: answer("recommend"), muse: answer("revise") });
    expect(await evaluator.evaluate(input, { mode: "compare", primary: clef, secondary: muse }))
      .toMatchObject({ status: "disagreement", attempts: [{ status: "answered" }, { status: "answered" }] });
    const outcome = await evaluator.evaluate(input, { mode: "compare", primary: clef, secondary: muse });
    expect(outcome.recommendation).toBeUndefined();
  });

  it("limits requests and opens the circuit after quota exhaustion", async () => {
    const provider = vi.fn<DecisionProvider>().mockRejectedValue(new DecisionProviderError("quota"));
    const evaluator = new ManagementDecisionEvaluator({ clef: provider, muse: answer("recommend") });
    const policy = { mode: "advisory", primary: clef } as const;
    expect(await evaluator.evaluate(input, policy)).toMatchObject({ attempts: [{ status: "quota" }] });
    expect(await evaluator.evaluate(input, policy)).toMatchObject({ attempts: [{ status: "circuit_open" }] });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await evaluator.evaluate(input, { ...policy, primary: muse, maxAttemptsPerHour: 1 }))
      .toMatchObject({ attempts: [{ status: "budget" }] });
  });

  it("propagates the deadline and reserves time for the configured fallback", async () => {
    const evaluator = new ManagementDecisionEvaluator({
      clef: async (_target, _input, signal) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
      muse: answer("revise"),
    });
    expect(await evaluator.evaluate(input, { mode: "advisory", primary: clef, secondary: muse, timeoutMs: 250 }))
      .toMatchObject({ status: "answered", attempts: [{ status: "deadline" }, { status: "answered" }] });
    expect(await evaluator.evaluate(input, { mode: "advisory", primary: clef }, AbortSignal.abort()))
      .toMatchObject({ status: "unavailable", attempts: [{ status: "cancelled" }] });
  });

  it("validates policy shape without introducing provider credentials into config", () => {
    const engines = { default: "claude", claude: { bin: "claude", model: "opus" }, codex: { bin: "codex", model: "default" } };
    expect(validateConfigShape({ engines, managementDecisions: { hr: { mode: "shadow", primary: clef, secondary: muse } } })).toEqual([]);
    const invalid = validateConfigShape({
      engines, managementDecisions: { hr: { mode: "compare", primary: { provider: "clef", model: "unknown", token: "fixture" } } },
    });
    expect(invalid.join("\n")).toMatch(/model is invalid/);
    expect(invalid.join("\n")).toMatch(/secondary must be a mapping/);
    expect(invalid.join("\n")).toMatch(/token/);
  });
});
