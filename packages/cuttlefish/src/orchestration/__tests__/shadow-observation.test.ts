import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiContext } from "../../gateway/api/context.js";
import { canonicalSha256 } from "../../shared/canonical-json.js";
import * as models from "../../shared/models.js";
import { statusFromInputs } from "../../shared/usage-status.js";
import type { CuttlefishConfig, ModelRegistry } from "../../shared/types.js";
import { comparisonKey } from "../contracts/comparison.js";
import { compileStageGraph } from "../contracts/compiler.js";
import type { PatchOutcomes } from "../contracts/metrics.js";
import { runContractV1Schema } from "../contracts/schema.js";
import { OrchestrationRuntime } from "../runtime.js";
import { observeShadowRoute } from "../shadow-observation.js";
import type { Worker } from "../types.js";

const workers: Worker[] = ["codex", "claude"].map((provider, index) => ({
  id: index ? "b" : "a", provider, family: provider, capabilities: ["coding"], tools: ["git"],
  tier: "test", costClass: "low", maxConcurrentTasks: 1, workspacePolicy: "isolated_worktree",
}));
const contract = runContractV1Schema.parse({
  schemaVersion: "1", taskClass: "multi_file", estimatedContextTokens: 300, taskId: "current", coordinatorId: "c",
  mode: "single_worker", prompt: "task", routing: { requiredRoles: ["coder"] },
  sourceDriftPolicy: "block", completionPolicy: "evidence_required",
  successCriteria: [{ id: "x", statement: "checks pass", evidence: [{ kind: "validation_step", stepId: "s" }] }],
  validation: { steps: [{ id: "s", argv: ["true"], timeoutMs: 1000, environment: "minimal", network: "inherit" }] },
});
const bound = { project: "project", routingConfig: "config", contract, graph: compileStageGraph(contract), digest: "digest",
  repositoryKind: "clean", revision: 1, runId: "run", id: "contract" };

it("compares similar cases without weakening the exact verification policy", () => {
  const sample = (value: string) => {
    const task = structuredClone(contract);
    task.validation!.steps[0].argv = ["wasm-i32", "answer.wasm", "answer", value];
    return task;
  };
  const a = sample("42"), b = sample("21");
  const key = comparisonKey(a, "project", "config");
  expect(canonicalSha256(a.validation)).not.toBe(canonicalSha256(b.validation));
  expect(comparisonKey(b, "project", "config")).toBe(key);
  expect(comparisonKey(b, "other", "config")).not.toBe(key);
  expect(comparisonKey(b, "project", "other")).not.toBe(key);
  b.estimatedContextTokens = 100;
  expect(comparisonKey(b, "project", "config")).not.toBe(key);
});

function evidence(telemetryLogPath: string, reversal = false) {
  const outcomes: PatchOutcomes = new Map();
  const rows = workers.flatMap(({ id, provider }) => Array.from({ length: reversal ? 40 : 5 }, (_, i) => {
    const taskId = id + i;
    const submitted = !reversal || id === "a" || i < 10;
    const passed = reversal ? submitted && (id === "b" || i < 20) : id === "b";
    outcomes.set(taskId, {
      provenance: {
        sessionId: taskId, workerId: id, role: "coder", requestedProvider: provider, requestedModel: id, family: null,
        turns: [{ sessionId: taskId, provider, host: provider, requestedModel: id, model: id, modelRevision: id + "-1", reason: "initial",
          started: new Date().toISOString(), finished: new Date().toISOString(), outcome: "completed",
          input: 20, output: 10, cached: null, reasoning: null, calls: null, turns: 1, cost: null, duration: 50, reset: null }],
      },
      comparison: comparisonKey(contract, bound.project, bound.routingConfig),
      policy: canonicalSha256([contract.validation, contract.review, contract.humanGates]),
      turn: { sessionId: taskId, contractId: taskId, taskId, coordinatorId: "c", workerId: id, leaseId: taskId },
      taskHash: taskId, taskClass: contract.taskClass, mode: contract.mode, observedAt: Date.now() - 10,
      repository: "clean", submitted, revision: 1, status: passed ? "passed" : submitted ? "failed" : "unknown",
      latency: 50, blocker: false,
    });
    return {
      session_id: taskId, contract_id: taskId, task_id: taskId, coordinator_id: "c", worker_id: id, lease_id: taskId,
      role: "coder", task_class: contract.taskClass, provider, family: provider, source: "orchestration", mode: contract.mode,
      timestamp: new Date().toISOString(), disposition: "completed", effective_engine: provider, host: provider,
      provider_transitions: 0, model_revision: id + "-1", resolved_model: id, billing_route: "unknown",
      input_tokens: 20, output_tokens: 10, usage_partial: false,
    };
  }));
  fs.writeFileSync(telemetryLogPath, rows.map(row => JSON.stringify(row)).join("\n"));
  return outcomes;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("observes real leases and persisted telemetry without probing, rerouting or granting access", async () => {
  vi.stubEnv("CUTTLEFISH_SHADOW_ROUTING", "1");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-shadow-"));
  const telemetryLogPath = path.join(dir, "test.jsonl");
  const config = { engines: { codex: { model: "a" }, claude: { model: "b" } } } as CuttlefishConfig;
  const headroomFilter = vi.fn(async (allowed: Worker[]) => ({
    allowed, rejected: [], observed: new Map(allowed.map(w => [w.id, {
      engine: w.provider, state: "ok" as const, remainingPercent: 65, source: "live" as const,
    }])),
  }));
  const runtime = new OrchestrationRuntime({
    dbPath: path.join(dir, "test.db"), startReaper: false, headroomFilter, cuttlefishConfig: config,
    config: { workers: [...workers, { ...workers[1], id: "no-tools", tools: [] }],
      roles: [{ id: "coder", requiredCapabilities: ["coding"], requiredTools: ["git"] }],
      coordinatorTemplates: [], quotas: { providers: {}, families: {} } },
  });
  try {
    const allocated = await runtime.requestAllocationWithLiveHeadroom({
      taskId: contract.taskId, coordinatorId: "c", requiredRoles: ["coder"], optionalRoles: [],
      priority: "normal", leaseDurationMs: 60_000,
    });
    if (!allocated.ok) throw Error("unexpected test allocation failure");
    const [lease] = allocated.allocation.leases;
    expect(lease.workerId).toBe("a");
    const before = runtime.listAllocations();
    const context = { orchestration: { runtime, telemetryLogPath }, getConfig: () => config,
      sessionManager: { getEngine: (name: string) => ({ name }) } } as unknown as ApiContext;
    const registry: ModelRegistry = Object.fromEntries(workers.map(({ provider, id }) => [provider, {
      available: true, defaultModel: id, name: provider, effortMechanism: "none",
      models: [{ id, label: id, modelRevision: id + "-1", supportsEffort: false, effortLevels: [], contextWindow: 500 }],
    }]));
    const peek = vi.spyOn(models, "peekModelRegistry").mockReturnValue(registry);
    const outcomes = evidence(telemetryLogPath);
    const contracts = runtime.getStore().contracts;
    vi.spyOn(runtime.getStore(), "contracts", "get").mockReturnValue(contracts);
    const read = vi.spyOn(contracts, "outcomes").mockReturnValue(outcomes);
    const recommend = () => observeShadowRoute({ context, lease, worker: workers[0], bound });
    expect(runtime.shadowCandidates(lease.leaseId).map(c => c.worker.id)).toEqual(["a", "b"]);
    expect(runtime.shadowCandidates(lease.leaseId, ["a"]).map(c => c.worker.id)).toEqual(["a"]);
    expect(recommend()).toMatchObject({ actual: "a", recommended: "b", passRate: 1, samples: 5 });
    read.mockReturnValueOnce(evidence(telemetryLogPath, true));
    expect(recommend()).toMatchObject({ recommended: "a", confidence: "insufficient",
      profiles: [
        { workerId: "a", samples: 40, passRate: 0.5, submissionRate: 1, conditionalPassRate: 0.5 },
        { workerId: "b", samples: 40, noPatch: 30, implementationTokens: 1200, assignmentResolution: 0.25, passRate: 0.25, submissionRate: 0.25, conditionalPassRate: 1 },
      ] });
    evidence(telemetryLogPath);
    const row = outcomes.get("b0")!;
    const log = fs.readFileSync(telemetryLogPath, "utf8");
    fs.writeFileSync(telemetryLogPath, log.split("\n").filter(line => !line.includes('"b0"')).join("\n"));
    expect(recommend()).toMatchObject({ recommended: "a", confidence: "insufficient",
      profiles: [{ samples: 5 }, { samples: 5, coverage: 0.8, unknown: 1 }] });
    fs.writeFileSync(telemetryLogPath, log);
    registry.claude.models[0].modelRevision = undefined;
    expect(recommend()?.recommended).toBe("a");
    registry.claude.models[0].modelRevision = "b-2";
    expect(recommend()?.recommended).toBe("a");
    registry.claude.models[0].modelRevision = "b-1";
    row.cancelled = true;
    expect(recommend()).toMatchObject({ recommended: "a", profiles: [{ samples: 5 }, { samples: 5, cancelled: 1 }] });
    row.cancelled = false;
    row.status = "stale";
    expect(recommend()?.recommended).toBe("a");
    row.status = "passed";
    row.executionFailed = true;
    expect(recommend()).toMatchObject({ recommended: "a", profiles: [{ samples: 5 },
      { samples: 5, executionFailed: 0, externalFailure: 1, unknown: 1 }] });
    row.executionFailed = false;
    row.provenance!.turns[0].model = "other";
    expect(recommend()?.recommended).toBe("a");
    row.provenance!.turns[0].model = "b";
    const status = headroomFilter.mock.results[0].value;
    const observed = (await status).observed.get("b")!;
    Object.assign(observed, { estimated: true, source: "estimate" });
    expect(recommend()?.recommended).toBe("a");
    Object.assign(observed, { estimated: false }, statusFromInputs("claude", {
      lowPercent: 15, snapshot: { stale: true, windows: [{ usedPercent: 35 }] },
    }));
    expect(observed.state).toBe("ok");
    expect(recommend()?.recommended).toBe("a");
    Object.assign(observed, { stale: false });
    expect(recommend()?.recommended).toBe("b");
    const records = fs.readFileSync(telemetryLogPath, "utf8");
    fs.writeFileSync(telemetryLogPath, records.replaceAll('"usage_partial":false', '"usage_partial":null'));
    expect(recommend()?.recommended).toBe("a");
    fs.writeFileSync(telemetryLogPath, records);
    registry.claude.models[0].contextWindow = 200;
    expect(recommend()?.recommended).toBe("a");
    registry.claude.models[0].contextWindow = 500;
    peek.mockReturnValueOnce(null);
    expect(recommend()?.recommended).toBe("a");
    read.mockImplementationOnce(() => { throw Error("private path"); });
    expect(recommend()).toMatchObject({ recommended: "a", confidence: "insufficient" });
    runtime.createHold({ managerName: "operator", workerIds: ["b"], reason: "test", ttlMs: 60_000 });
    expect(recommend()?.recommended).toBe("a");
    vi.stubEnv("CUTTLEFISH_SHADOW_ROUTING", "");
    read.mockClear();
    expect(recommend()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(headroomFilter).toHaveBeenCalledTimes(1);
    expect(runtime.listAllocations()).toEqual(before);
    expect(runtime.listQueue()).toEqual([]);
  } finally {
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
