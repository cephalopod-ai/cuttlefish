import { CLEF_MODELS, type DecisionAnswer } from "@cuttlefish/contracts";
import { isPlainObject } from "../shared/plain-object.js";
import { DecisionProviderError, type DecisionProvider, type DecisionQuestion } from "./provider.js";

const DEFAULT_MODEL = CLEF_MODELS[0];
const RATE_PER_MILLION = {
  [CLEF_MODELS[0]]: 0.24,
  [CLEF_MODELS[1]]: 0.038,
  [CLEF_MODELS[2]]: 0.15,
};
const MAX_RESPONSE_BYTES = 128 * 1024;

function invalid(): never {
  throw new DecisionProviderError("invalid_response");
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function distribution(value: unknown, keys: string[]): Record<string, number> {
  if (!isPlainObject(value) || Object.keys(value).length !== keys.length) invalid();
  const entries = keys.map((key) => {
    const probability = value[key];
    if (!Object.hasOwn(value, key) || !isProbability(probability)) invalid();
    return [key, probability] as const;
  });
  // Published results may round individual probabilities to four places.
  if (Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > (keys.length + 1) * 0.00005) invalid();
  return Object.fromEntries(entries);
}

export function normalizeClefAnswer(value: unknown, question: DecisionQuestion): DecisionAnswer {
  if (!isPlainObject(value) || question.type !== value.type) invalid();
  if (question.type === "noul") {
    if (!isProbability(value.noul)) invalid();
    return { type: "noul", probabilityYes: value.noul };
  }
  if (!isProbability(value.confidence)) invalid();
  const confidence = { value: value.confidence, source: "native_distribution" as const };
  if (question.type === "choice") {
    const probabilities = distribution(value.probabilities, Object.keys(question.criteria));
    if (typeof value.choice !== "string" || !Object.hasOwn(probabilities, value.choice)
      || probabilities[value.choice] < Math.max(...Object.values(probabilities))) invalid();
    return { type: "choice", choice: value.choice, confidence, probabilities };
  }
  const legend = Object.fromEntries(question.criteria.map((label, index) => [String(index), label]));
  const probabilities = distribution(value.probabilities, Object.keys(legend));
  if (typeof value.score !== "number" || !Number.isFinite(value.score)
    || value.score < 0 || value.score > question.criteria.length - 1
    || !isPlainObject(value.legend) || Object.keys(value.legend).length !== question.criteria.length
    || Object.entries(legend).some(([key, label]) => !Object.hasOwn(value.legend as object, key)
      || (value.legend as Record<string, unknown>)[key] !== label)) invalid();
  const expected = Object.entries(probabilities).reduce((sum, [index, p]) => sum + Number(index) * p, 0);
  const rounding = (1 + question.criteria.length * (question.criteria.length - 1) / 2) * 0.00005;
  if (Math.abs(value.score - expected) > rounding) invalid();
  return { type: "score", score: value.score, confidence, legend, probabilities };
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body) invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) invalid();
    try {
      text += decoder.decode(chunk, { stream: true });
    } catch {
      invalid();
    }
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    invalid();
  }
}

function credentials(env: NodeJS.ProcessEnv): { account: string; token: string } | undefined {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_AUTH_TOKEN;
  if (account && /^[a-f0-9]{32}$/i.test(account) && token?.trim()) return { account, token: token.trim() };
  return undefined;
}

export function clefConfigured(): boolean {
  return credentials(process.env) !== undefined;
}

/** Workers AI adapter. Tests can supply an HTTP transport without using a credential. */
export function createClefProvider(fetcher = globalThis.fetch, env = process.env): DecisionProvider {
  return async (target, input, signal) => {
    if (target.provider !== "clef") throw new DecisionProviderError("unavailable");
    const auth = credentials(env);
    if (!auth) throw new DecisionProviderError("unavailable");
    const model = target.model ?? DEFAULT_MODEL;
    if (!Object.hasOwn(RATE_PER_MILLION, model)) throw new DecisionProviderError("unavailable");
    const selector = model.split("/").at(-1);
    const response = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${auth.account}/ai/run/${model}`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: selector, state: input.state, questions: input.questions }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const reason = response.status === 429 || response.status === 402 ? "quota"
        : response.status === 401 || response.status === 403 ? "unavailable" : "provider_error";
      throw new DecisionProviderError(reason);
    }
    const body = await readResponse(response);
    if (!isPlainObject(body) || body.success !== true || !isPlainObject(body.result)) invalid();
    const result = body.result;
    const { answers, usage } = result;
    if ((result.model !== model && result.model !== selector) || !isPlainObject(answers)
      || Object.keys(answers).length !== Object.keys(input.questions).length) invalid();
    const normalized = Object.entries(input.questions).map(([id, question]) => {
      if (!Object.hasOwn(answers, id)) invalid();
      return [id, normalizeClefAnswer(answers[id], question)] as const;
    });
    if (!isPlainObject(usage) || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number"
      || !Number.isSafeInteger(usage.input_tokens) || usage.input_tokens < 0
      || !Number.isSafeInteger(usage.output_tokens) || usage.output_tokens < 0) invalid();
    return {
      model,
      answers: Object.fromEntries(normalized),
      usage: {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        estimatedCostUsd: usage.input_tokens * RATE_PER_MILLION[model] / 1_000_000,
      },
    };
  };
}
