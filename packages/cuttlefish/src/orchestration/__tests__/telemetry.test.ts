import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendOrchestrationTelemetry,
  computeWorkerScores,
  pruneOrchestrationTelemetry,
  readOrchestrationTelemetry,
  summarizeOrchestrationTelemetry,
  telemetryCountsFromDiff,
  type OrchestrationRunTelemetryRecord,
} from "../telemetry.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-orch-telemetry-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("orchestration telemetry", () => {
  it("counts one role turn and excludes unknown usage and duplicate decisions", () => {
    const turn = record({ cost: 2, latency_ms: 50, tokens: 10 });
    const selection = record({ disposition: "selected", cost: null, tokens: null, latency_ms: null });
    const unknown = record({ lease_id: "lease-2", session_id: "session-2", cost: null, latency_ms: null, tokens: null });
    const summary = summarizeOrchestrationTelemetry({ records: [turn, selection, selection, unknown], skippedLines: 0 });
    expect(summary.totals).toMatchObject({ count: 2, avgCost: 2, avgLatencyMs: 50, avgTokens: 10,
      dispositions: { selected: 1 }, verified: 0, eligible: 0 });
  });

  it("appends sanitized JSONL with private file mode where supported", () => {
    const logPath = path.join(tmpDir, "orchestration-telemetry.jsonl");

    appendOrchestrationTelemetry({
      ...record({ worker_id: "worker-a" }),
      prompt: "do not persist raw prompt",
      cwd: "/tmp/secret-path",
    } as OrchestrationRunTelemetryRecord, { logPath });

    const raw = fs.readFileSync(logPath, "utf-8");
    expect(raw).not.toContain("raw prompt");
    expect(raw).not.toContain("secret-path");
    const parsed = JSON.parse(raw);
    expect(parsed.worker_id).toBe("worker-a");
    if (process.platform !== "win32") {
      expect((fs.statSync(logPath).mode & 0o777).toString(8)).toBe("600");
    }
  });

  it("reads corrupt-line-tolerant telemetry and summarizes by provider family role and worker", () => {
    const logPath = path.join(tmpDir, "runs.jsonl");
    fs.writeFileSync(logPath, [
      JSON.stringify(record({ provider: "mock", family: "local", role: "implementer", worker_id: "worker-a", cost: 0.25 })),
      "{not-json",
      JSON.stringify(record({ provider: "claude", family: "anthropic", role: "reviewer", worker_id: "worker-b", disposition: "failed" })),
      "",
    ].join("\n"));

    const read = readOrchestrationTelemetry(logPath);
    const summary = summarizeOrchestrationTelemetry(read);

    expect(read.skippedLines).toBe(1);
    expect(summary.totals.count).toBe(2);
    expect(summary.byProvider.mock.count).toBe(1);
    expect(summary.byFamily.anthropic.dispositions.failed).toBe(1);
    expect(summary.byRole.reviewer.score).toBeLessThan(0);
    expect(summary.byWorker["worker-a"].avgCost).toBe(0.25);
  });

  it("computes deterministic worker scores with failure degradation", () => {
    const scores = computeWorkerScores([
      record({ worker_id: "winner", disposition: "completed" }),
      record({ worker_id: "winner", disposition: "selected" }),
      record({ worker_id: "loser", disposition: "failed" }),
      record({ worker_id: "loser", disposition: "completed", regressions: 1 }),
    ]);

    expect(scores.winner).toBe(3);
    expect(scores.loser).toBe(-3);
  });

  it("decays empirical worker scores by age while clamping future timestamps", () => {
    const now = new Date("2026-06-24T00:00:00.000Z");
    const scores = computeWorkerScores([
      record({ worker_id: "recent", disposition: "completed", timestamp: "2026-06-23T00:00:00.000Z" }),
      record({ worker_id: "ancient", disposition: "selected", timestamp: "2026-01-01T00:00:00.000Z" }),
      record({ worker_id: "future", disposition: "completed", timestamp: "2026-07-01T00:00:00.000Z" }),
    ], { now });

    expect(scores.recent).toBeGreaterThan(0.9);
    expect(scores.ancient).toBeUndefined();
    expect(scores.future).toBe(1);
  });

  it("supports bounded tail reads for runtime scoring", () => {
    const logPath = path.join(tmpDir, "large-runs.jsonl");
    const lines = [
      JSON.stringify(record({ task_id: "old", worker_id: "old-worker" })),
      JSON.stringify(record({ task_id: "new", worker_id: "new-worker" })),
    ];
    fs.writeFileSync(logPath, lines.join("\n"));

    const read = readOrchestrationTelemetry(logPath, { maxBytes: lines[1].length + 8, maxRecords: 1 });

    expect(read.records).toHaveLength(1);
    expect(read.records[0].worker_id).toBe("new-worker");
  });

  it("reports partial log reads even when the cutoff coincides with a record boundary", () => {
    const logPath = path.join(tmpDir, "tail.jsonl");
    const line = JSON.stringify(record());
    fs.writeFileSync(logPath, line + "\n" + line);
    for (const opts of [{ maxBytes: Buffer.byteLength(line) }, { maxRecords: 1 }]) {
      const read = readOrchestrationTelemetry(logPath, opts);
      expect(read.records).toHaveLength(1);
      expect(summarizeOrchestrationTelemetry(read)).toMatchObject({ tasks: null, logTruncated: true });
    }
  });

  it("keeps context occupancy and subscription estimates out of measured totals", () => {
    const logPath = path.join(tmpDir, "resources.jsonl");
    appendOrchestrationTelemetry(record({ tokens: null, context_tokens: 9320, estimated_cost: 10,
      subscription_utilization: 73.2, subscription_headroom: 26.8, usage_partial: true }), { logPath });
    appendOrchestrationTelemetry(record({ session_id: "crossed", provider_transitions: 1, provider_path: ["mock", "other"],
      effective_engine: "other", input_tokens: 95, cached_input_tokens: 19, output_tokens: 20, reasoning_tokens: 5,
      tokens: 115, agent_turns: 3, tool_calls: 4, auxiliary_calls: 1, local_compute_ms: 574,
      cost: 1, rate_limit_events: 1, rate_limit_reset_at: "2026-12-03T00:00:00Z" }), { logPath });
    appendOrchestrationTelemetry(record({ session_id: "orphan", disposition: "discarded", cost: 12 }), { logPath });
    const summary = summarizeOrchestrationTelemetry(readOrchestrationTelemetry(logPath));
    expect(summary.totals).toMatchObject({ count: 2, peakContextTokens: 9320, contextSamples: 1, avgTokens: 115,
      inputTokens: 95, cachedInputTokens: 19, outputTokens: 20, reasoningTokens: 5, agentTurns: 3, toolCalls: 4,
      auxiliaryCalls: 1, localComputeMs: 574, latestSubscriptionUtilization: 73.2, latestSubscriptionHeadroom: 26.8,
      avgCost: 1, costSamples: 1, estimatedCost: 10, estimateSamples: 1, usagePartial: 1, rateLimitEvents: 1,
      latestResetAt: "2026-12-03T00:00:00Z", providerTransitions: 1 });
    expect(summary.byProvider.mixed.totalCost).toBe(1);
    expect(summary.byProvider.mock.avgCost).toBeNull();
    expect(summary.byProvider.other).toBeUndefined();
  });

  it("counts every turn but separates build cohorts and excludes moving or legacy identities", () => {
    const logPath = path.join(tmpDir, "cohorts.jsonl");
    for (const [i, revision] of ["sol:latest", "org/snapshot-1", "org/snapshot-2", "legacy"].entries()) {
      appendOrchestrationTelemetry(record({ session_id: "s" + i, lease_id: "l" + i, resolved_model: "sol:latest",
        model_revision: revision, billing_route: i === 3 ? undefined : "unknown" }), { logPath });
    }
    const summary = summarizeOrchestrationTelemetry(readOrchestrationTelemetry(logPath));
    expect(summary.totals.count).toBe(4);
    expect(Object.values(summary.byCohort).map(b => b.count)).toEqual([1, 1]);
  });

  it("keeps a confirmed metered route on a provider that also offers subscriptions", () => {
    const logPath = path.join(tmpDir, "billing.jsonl");
    appendOrchestrationTelemetry(record({ provider: "claude", cost: 0.25, billing_route: "metered",
      billing_complete: true, requested_model: "sol:latest", model_revision: "snapshot-2",
      adapter_version: "2", subscription_headroom: 70, capacity_reset_at: "2026-12-15T00:00:00Z" }), { logPath });
    const read = readOrchestrationTelemetry(logPath);
    expect(read.records[0]).toMatchObject({ billing_route: "metered", cost: 0.25, estimated_cost: null,
      requested_model: "sol:latest", model_revision: "snapshot-2", adapter_version: "2" });
    expect(summarizeOrchestrationTelemetry(read).totals).toMatchObject({ unknownBilling: 0,
      latestCapacityResetAt: "2026-12-15T00:00:00Z" });
  });

  it("retains reported charges and estimates separately on a subscription round trip", () => {
    const logPath = path.join(tmpDir, "roundtrip.jsonl");
    appendOrchestrationTelemetry(record({ provider: "claude", effective_engine: "claude",
      provider_path: ["claude", "mock", "claude"], provider_transitions: 2, cost: 0.5, estimated_cost: 3 }), { logPath });
    const read = readOrchestrationTelemetry(logPath);
    expect(read.records[0]).toMatchObject({ cost: 0.5, estimated_cost: 3 });
    expect(summarizeOrchestrationTelemetry(read).byProvider.mixed).toMatchObject({ totalCost: 0.5, estimatedCost: 3 });
  });

  it("normalizes historical board context and subscription equivalents, rejects negative observations", () => {
    const logPath = path.join(tmpDir, "mixed.jsonl");
    const rows = [
      record({ provider: "claude", cost: 2, tokens: 32000, coordinator_id: "ticket-dispatch:manual" }),
      record({ provider: "mock", effective_engine: "codex", cost: 4, tokens: 500, worker_id: "other" }),
      record({ cost: -1 }), record({ tokens: -1 }), record({ tool_calls: -99 }),
      record({ cost: 1, tokens: 300, coordinator_id: "ticket-dispatch:manual", input_tokens: 200,
        output_tokens: 100, context_tokens: 1700, session_id: "modern" }),
    ];
    fs.writeFileSync(logPath, rows.map(row => JSON.stringify(row)).join("\n"));
    const read = readOrchestrationTelemetry(logPath);
    expect(read.skippedLines).toBe(3);
    expect(summarizeOrchestrationTelemetry(read).totals).toMatchObject({
      count: 3, totalCost: 1, costSamples: 1, estimatedCost: 6, estimateSamples: 2,
      totalTokens: 800, tokenSamples: 2, peakContextTokens: 32000, contextSamples: 2,
    });
  });

  it("prunes telemetry by age and record count while dropping corrupt lines", () => {
    const logPath = path.join(tmpDir, "retained-runs.jsonl");
    fs.writeFileSync(logPath, [
      JSON.stringify(record({ task_id: "old", worker_id: "old-worker", timestamp: "2026-01-01T00:00:00.000Z" })),
      "{not-json",
      JSON.stringify(record({ task_id: "new-1", worker_id: "new-worker-1", timestamp: "2026-06-22T00:00:00.000Z" })),
      JSON.stringify(record({ task_id: "new-2", worker_id: "new-worker-2", timestamp: "2026-06-23T00:00:00.000Z" })),
    ].join("\n"));

    const result = pruneOrchestrationTelemetry({
      logPath,
      now: new Date("2026-06-24T00:00:00.000Z"),
      maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
      maxRecords: 1,
    });
    const read = readOrchestrationTelemetry(logPath);

    expect(result).toEqual({ kept: 1, removed: 2, skippedLines: 1 });
    expect(read.records.map((entry) => entry.task_id)).toEqual(["new-2"]);
    expect(read.skippedLines).toBe(0);
  });

  it("treats missing telemetry logs as a prune no-op", () => {
    expect(pruneOrchestrationTelemetry({ logPath: path.join(tmpDir, "missing.jsonl") }))
      .toEqual({ kept: 0, removed: 0, skippedLines: 0 });
  });

  it("counts changed files and test files without exposing paths", () => {
    const counts = telemetryCountsFromDiff([
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      "diff --git a/src/a.test.ts b/src/a.test.ts",
      "+++ b/src/a.test.ts",
      "Untracked files:",
      "  docs/readme.md",
      "",
    ].join("\n"));

    expect(counts).toEqual({ filesChanged: 3, testsAdded: 1 });
  });
});

function record(overrides: Partial<OrchestrationRunTelemetryRecord> = {}): OrchestrationRunTelemetryRecord {
  return {
    task_id: "task-1",
    coordinator_id: "coord-1",
    session_id: "session-1",
    lease_id: "lease-1",
    worker_id: "worker-1",
    provider: "mock",
    family: "local",
    model: null,
    role: "implementer",
    mode: "single_worker",
    source: "orchestration",
    cost: null,
    latency_ms: 100,
    tokens: 1000,
    files_changed: null,
    tests_added: null,
    tests_passed: null,
    review_blockers: null,
    human_edits: null,
    regressions: null,
    disposition: "completed",
    timestamp: "2026-06-24T00:00:00.000Z",
    ...overrides,
  };
}
