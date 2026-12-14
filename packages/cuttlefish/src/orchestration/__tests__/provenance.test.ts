import { describe, expect, it } from "vitest";
import { allocatedProvider, confirmedFamily, independentFamilies, observedRun, traceRole, turnUsage } from "../provenance.js";
import type { Worker } from "../types.js";

const worker = (provider: string, family: string, model: string): Worker => ({
  provider, family, modelFamilies: { [model]: family }, id: provider, tier: "test", workspacePolicy: "read_only",
  capabilities: ["coding"], tools: [], maxConcurrentTasks: 1, costClass: "low",
});

async function replay(provider: string, family: string, model: string, path = [provider]) {
  const w = worker(provider, family, model);
  const { observe, record } = traceRole(w, [w], "session", "role");
  for (const [i, name] of path.entries()) {
    await observedRun(observe, name, i ? "rate_limit" : "initial", {
      name, async run(opts) {
        opts.onStream?.({ type: "tool_use", content: "unrecorded" });
        const billingRoute = name === "other" ? "metered" : name === "one" ? "unknown" : "subscription";
        return { billingRoute, measuredCost: billingRoute === "metered" ? 1 : undefined, sessionId: "native", model, result: "unrecorded", numTurns: 1, cost: 1, durationMs: 10,
          rateLimit: i < path.length - 1 ? { status: "rejected", resetsAt: 100 } : undefined,
          tokenUsage: { inputTokens: 20, outputTokens: 1, cachedTokens: 3 } };
      },
    }, { sessionId: "session", cwd: ".", prompt: "unrecorded", onStream() {} });
  }
  return record;
}

describe("host-observed role provenance", () => {
  it("does not infer a build or measured charge from a returned alias and provider", async () => {
    const trace = await replay("one", "alpha", "sol:latest");
    expect(turnUsage(trace)).toMatchObject({ resolved_model: "sol:latest", model_revision: null,
      billing_route: "unknown", cost: null, estimated_cost: 1 });
  });
  it("records every switch and rejects a round trip, including the original provider on return", async () => {
    const path = ["claude", "codex", "other", "claude"];
    const trace = await replay("claude", "alpha", "alpha-2", path);
    expect(allocatedProvider(trace)).toBe(false);
    expect(turnUsage(trace)).toMatchObject({ provider_path: path, provider_transitions: 3, rate_limit_events: 3,
      billing_route: "mixed", billing_complete: false, estimated_cost: 3, cost: 1, tokens: 84, tool_calls: 4, agent_turns: 4, cached_input_tokens: 12, reasoning_tokens: null });
    expect(JSON.stringify(trace)).not.toMatch(/unrecorded|native/);
  });
  it("requires distinct proven families even across versions and provider names", async () => {
    const a = await replay("one", "alpha", "alpha-1");
    expect(independentFamilies(a, await replay("two", "Alpha", "alpha-2"))).toBe(false);
    expect(independentFamilies(a, await replay("two", "unknown", "mystery"))).toBe(false);
    expect(independentFamilies(a, await replay("two", "beta", "alpha-1"))).toBe(false);
    expect(independentFamilies(a, await replay("two", "beta", "beta-1"))).toBe(true);
    const w = worker("one", "alpha", "m");
    expect(confirmedFamily(w, [w, worker("two", "beta", "m")], "m")).toBeNull();
    expect(confirmedFamily(w, [w], "undeclared")).toBeNull();
    expect(confirmedFamily(worker("one", "alpha", "auto"), [], "auto")).toBeNull();
    expect(independentFamilies(a, await replay("two", "beta", "beta-1", ["two", "one", "two"]))).toBe(false);
  });
  it("keeps a thrown invocation and leaves partial resource totals unknown", async () => {
    const w = worker("one", "alpha", "m");
    const trace = traceRole(w, [w], "s", "role");
    await expect(observedRun(trace.observe, "one", "initial", { name: "two", run: async () => { throw Error("lost"); } },
      { sessionId: "s", cwd: ".", prompt: "" })).rejects.toThrow("lost");
    expect(allocatedProvider(trace.record)).toBe(false);
    expect(trace.record.turns[0].outcome).toBe("threw");
    expect(turnUsage(trace.record)).toMatchObject({ cost: null, tokens: null, usage_partial: true });
  });
});
