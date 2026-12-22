import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import { buildOperatorDelegationGrant } from "../../sessions/operator-delegation.js";

const { home: tmp } = withStaticTempCuttlefishHome("cuttlefish-checkpoints-");

type Api = typeof import("../api.js");
type Approvals = typeof import("../approvals.js");
type Reg = typeof import("../../sessions/registry.js");
let api: Api;
let store: Approvals;
let reg: Reg;

const approvalsFile = path.join(tmp, "checkpoints.approvals.json");

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, "org", "management"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "org", "management", "program-manager.yaml"), "name: program-manager\nrank: manager\nengine: codex\nmodel: gpt-6-astra\npersona: Coordinate bounded work.\n");
  api = await import("../api.js");
  store = await import("../approvals.js");
  reg = await import("../../sessions/registry.js");
  reg.initDb();
});

beforeEach(() => {
  try { fs.rmSync(approvalsFile, { force: true }); } catch { /* ignore */ }
  store.__setApprovalsStoreForTest(approvalsFile);
});

function makeRes() {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(s: number) { status = s; return this; },
    end(buf?: Buffer | string) { if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return status; },
    get body() {
      const raw = Buffer.concat(chunks).toString("utf-8");
      try { return JSON.parse(raw); } catch { return raw; }
    },
  };
}

function makeReq(method: string, urlPath: string) {
  return { method, url: urlPath, headers: { host: "localhost" } } as unknown as Parameters<Api["handleApiRequest"]>[0];
}

function makeJsonReq(method: string, urlPath: string, body: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as any;
  Object.assign(req, {
    method,
    url: urlPath,
    headers: {
      host: "localhost",
      "content-type": "application/json",
    },
  });
  return req;
}

function makeCtx(over: Record<string, unknown> = {}) {
  return {
    getConfig: () => ({ gateway: {}, engines: { default: "claude" }, portal: {} }),
    emit: vi.fn(),
    connectors: new Map(),
    startTime: Date.now(),
    sessionManager: {
      getEngine: () => undefined,
      getQueue: () => ({
        enqueue: vi.fn(async () => {}),
        isPaused: () => true,
        getPendingCount: () => 0,
        getTransportState: (_key: string, status: string) => status,
      }),
    },
    ...over,
  } as unknown as import("../api.js").ApiContext;
}

describe("checkpoint routes", () => {
  it("binds a scoped agent checkpoint to its own session without requiring a body sessionId", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-own", prompt: "x" });
    const req = makeJsonReq("POST", "/api/checkpoints", {
      decisionNeeded: "Choose the release window",
      why: "The operator did not delegate timing authority.",
    });
    req.cuttlefishPrincipal = { kind: "session", sessionId: session.id };
    const cap = makeRes();

    await api.handleApiRequest(req, cap.res, makeCtx());

    expect(cap.status).toBe(201);
    expect(cap.body.checkpoint.sessionId).toBe(session.id);
    expect(reg.getSession(session.id)?.status).toBe("waiting");
  });

  it("rejects a scoped agent checkpoint forged for another session", async () => {
    const caller = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-caller", prompt: "x" });
    const target = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-target", prompt: "x" });
    const req = makeJsonReq("POST", "/api/checkpoints", {
      sessionId: target.id,
      decisionNeeded: "Approve unrelated work",
      why: "Forged cross-session request.",
    });
    req.cuttlefishPrincipal = { kind: "session", sessionId: caller.id };
    const cap = makeRes();

    await api.handleApiRequest(req, cap.res, makeCtx());

    expect(cap.status).toBe(403);
    expect(store.listApprovals({ state: "pending" }).filter((approval) =>
      approval.sessionId === caller.id || approval.sessionId === target.id)).toEqual([]);
  });

  it("creates a checkpoint, pauses the session, and lists it", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp1", prompt: "x" });
    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/checkpoints", {
        sessionId: session.id,
        decisionNeeded: "Approve deleting generated report",
        why: "This will remove the current draft artifact before rewriting it.",
        affectedArtifacts: ["artifact-1"],
        affectedActions: ["delete artifact-1", "rerun report generation"],
      }),
      cap.res,
      makeCtx(),
    );

    expect(cap.status).toBe(201);
    expect(cap.body.checkpoint).toEqual(expect.objectContaining({
      type: "checkpoint",
      state: "pending",
      payload: expect.objectContaining({
        decisionNeeded: "Approve deleting generated report",
        why: "This will remove the current draft artifact before rewriting it.",
      }),
    }));
    expect(reg.getSession(session.id)?.status).toBe("waiting");

    const listCap = makeRes();
    await api.handleApiRequest(makeReq("GET", "/api/checkpoints"), listCap.res, makeCtx());
    expect(listCap.status).toBe(200);
    expect(listCap.body).toEqual([
      expect.objectContaining({ id: cap.body.checkpoint.id, type: "checkpoint" }),
    ]);
  });

  it("records a delegated Program Manager checkpoint decision with an auditable actor", async () => {
    const prompt = "/delegate-authority decide\nDefer this rollout.";
    const session = reg.createSession({
      engine: "codex",
      model: "gpt-6-astra",
      source: "web",
      sourceRef: "web:delegated-pm",
      employee: "program-manager",
      prompt,
    });
    const grant = buildOperatorDelegationGrant({ session, prompt, scopes: ["decide"] });
    reg.patchSessionTransportMeta(session.id, { operatorDelegation: grant as any });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: { decisionNeeded: "Choose rollout timing", why: "A timing decision is required" },
    });
    const req = makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "deferred", reviewedRevision: (checkpoint.payload.reviewBinding as any).revision });
    req.cuttlefishPrincipal = {
      kind: "session",
      sessionId: session.id,
      delegatedScopes: ["decide"],
      operatorDelegationId: grant.id,
    };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, makeCtx());

    expect(cap.status).toBe(200);
    expect(store.getApproval(checkpoint.id)).toMatchObject({
      state: "deferred",
      actor: `operator-delegate:program-manager:${session.id}`,
    });
  });

  it("defers a checkpoint and records notes plus resulting action", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp2", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: {
        decisionNeeded: "Ship migration",
        why: "Need human timing confirmation",
        options: ["approved", "deferred"],
      },
    });

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, {
        decision: "deferred",
        notes: "Wait until the maintenance window opens.",
      }),
      cap.res,
      makeCtx(),
    );

    expect(cap.status).toBe(200);
    expect(cap.body.checkpoint).toEqual(expect.objectContaining({
      state: "deferred",
      decisionNotes: "Wait until the maintenance window opens.",
      resultingAction: "stay_paused",
    }));
    expect(cap.body.session.transportMeta.humanCheckpoint).toEqual(expect.objectContaining({
      checkpointId: checkpoint.id,
      state: "deferred",
      resultingAction: "stay_paused",
    }));
    expect(reg.getSession(session.id)?.status).toBe("waiting");
  });

  it.each([
    { decision: "rejected", resultingAction: "stop_session", expectedStatus: "error" },
    { decision: "approved", resultingAction: "record_only", expectedStatus: "idle" },
    { decision: "revised", resultingAction: "stay_paused", expectedStatus: "waiting" },
  ] as const)(
    "returns coherent session checkpoint metadata for a $decision decision",
    async ({ decision, resultingAction, expectedStatus }) => {
      const session = reg.createSession({
        engine: "claude",
        source: "web",
        sourceRef: `web:cp-coherent-${decision}`,
        prompt: "x",
      });
      const checkpoint = store.createApproval({
        sessionId: session.id,
        type: "checkpoint",
        payload: { decisionNeeded: "Choose next action", why: "Need a coherent first response" },
      });
      const cap = makeRes();

      await api.handleApiRequest(
        makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision }),
        cap.res,
        makeCtx(),
      );

      expect(cap.status).toBe(200);
      expect(cap.body.checkpoint.state).toBe(decision);
      expect(cap.body.session.status).toBe(expectedStatus);
      expect(cap.body.session.transportMeta.humanCheckpoint).toEqual(expect.objectContaining({
        checkpointId: checkpoint.id,
        state: decision,
        resultingAction,
      }));
    },
  );

  it("marks an identical terminal checkpoint decision as an explicit idempotent replay", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-idempotent", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: { decisionNeeded: "Ship migration", why: "Need human timing confirmation" },
    });

    const first = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "deferred" }),
      first.res,
      makeCtx(),
    );
    const replay = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "deferred" }),
      replay.res,
      makeCtx(),
    );

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(expect.objectContaining({ idempotent: true, checkpoint: expect.objectContaining({ state: "deferred" }) }));
  });

  it("rejects a conflicting terminal checkpoint decision without changing the retained state", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-conflict", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: { decisionNeeded: "Ship migration", why: "Need human timing confirmation" },
    });

    const deferred = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "deferred" }),
      deferred.res,
      makeCtx(),
    );
    const conflicting = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "rejected" }),
      conflicting.res,
      makeCtx(),
    );

    expect(conflicting.status).toBe(409);
    expect(conflicting.body).toEqual(expect.objectContaining({
      code: "checkpoint_decision_conflict",
      requestedDecision: "rejected",
      currentDecision: "deferred",
    }));
    expect(store.getApproval(checkpoint.id)?.state).toBe("deferred");
    expect(reg.getSession(session.id)?.status).toBe("waiting");
  });

  it("serializes simultaneous conflicting checkpoint decisions as one result and one conflict", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-concurrent", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: { decisionNeeded: "Ship migration", why: "Need human timing confirmation" },
    });
    const deferred = makeRes();
    const rejected = makeRes();

    await Promise.all([
      api.handleApiRequest(
        makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "deferred" }),
        deferred.res,
        makeCtx(),
      ),
      api.handleApiRequest(
        makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, { decision: "rejected" }),
        rejected.res,
        makeCtx(),
      ),
    ]);

    expect([deferred.status, rejected.status].sort()).toEqual([200, 409]);
    expect(store.getApproval(checkpoint.id)?.state).toMatch(/deferred|rejected/);
  });

  it("approves a checkpoint with a resume prompt and resumes the session", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp3", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: {
        decisionNeeded: "Approve revision pass",
        why: "Human edits should be incorporated before continuing.",
        resumePrompt: "Continue by incorporating the operator's comments.",
      },
    });
    const enqueue = vi.fn(async (_key: string, _job: () => Promise<void>) => {
      // intentionally not running _job; we only verify dispatch intent
    });
    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, {
        decision: "approved",
      }),
      cap.res,
      makeCtx({
        sessionManager: {
          getEngine: () => ({ run: vi.fn(async () => ({ sessionId: "eng-1", result: "ok" })) }),
          getQueue: () => ({
            enqueue,
            isPaused: () => true,
        getPendingCount: () => 0,
            getTransportState: (_key: string, status: string) => status,
          }),
        },
      }),
    );

    expect(cap.status).toBe(200);
    expect(cap.body.checkpoint).toEqual(expect.objectContaining({
      state: "approved",
      resultingAction: "resume_session",
    }));
    expect(reg.getSession(session.id)?.status).toBe("running");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("rolls back the approval when the session-status flip fails, instead of leaving it approved with the session stuck (REL-003)", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp3-atomic", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: {
        decisionNeeded: "Approve revision pass",
        why: "Human edits should be incorporated before continuing.",
        resumePrompt: "Continue by incorporating the operator's comments.",
      },
    });

    const originalUpdateSession = reg.updateSession;
    const updateSpy = vi.spyOn(reg, "updateSession").mockImplementation((id, updates) => {
      if (id === session.id && updates.status === "running") {
        throw new Error("simulated crash mid-transaction");
      }
      return originalUpdateSession(id, updates);
    });

    const checkpoints = await import("../checkpoints.js");
    try {
      await expect(
        checkpoints.applyCheckpointDecision(
          checkpoint.id,
          { decision: "approved", actor: null, notes: null, resultingAction: null, resumePrompt: null },
          makeCtx({
            sessionManager: {
              getEngine: () => ({ run: vi.fn(async () => ({ sessionId: "eng-1", result: "ok" })) }),
              getQueue: () => ({ enqueue: vi.fn(), getPendingCount: () => 0, getTransportState: (_key: string, status: string) => status }),
            },
          }) as unknown as import("../api/context.js").ApiContext,
        ),
      ).rejects.toThrow("simulated crash mid-transaction");
    } finally {
      updateSpy.mockRestore();
    }

    // The approval commit and the session-status flip are one atomic unit —
    // a failure in the second half must roll back the first, not leave the
    // checkpoint durably "approved" while the session sits at "waiting"
    // forever (the exact defect REL-003 describes).
    expect(store.getApproval(checkpoint.id)?.state).toBe("pending");
    expect(reg.getSession(session.id)?.status).not.toBe("running");
  });

  it("exports checkpoint decisions to the external outbox", async () => {
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp4", prompt: "x" });
    const checkpoint = store.createApproval({
      sessionId: session.id,
      type: "checkpoint",
      payload: {
        decisionNeeded: "Approve cleanup",
        why: "Need operator sign-off",
      },
    });

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/checkpoints/${checkpoint.id}/decision`, {
        decision: "deferred",
        notes: "wait",
      }),
      cap.res,
      makeCtx({
        knowledgeSink: {
          name: "noop",
          emit: vi.fn(async () => ({
            accepted: 1,
            rejected: 0,
            retryable: false,
            results: [{ accepted: true, remoteId: "noop" }],
          })),
          health: vi.fn(async () => ({ ok: true })),
        },
      }),
    );

    expect(cap.status).toBe(200);
    expect(reg.listExternalOutboxItems({ limit: 10 })).toEqual([
      expect.objectContaining({
        topic: "cuttlefish.checkpoint.decision.v1",
        status: "delivered",
      }),
    ]);
  });
});

it("isolates informational decisions and keeps a linked, actionable decision after deferral", async () => {
  const { createCheckpoint, applyCheckpointDecision } = await import("../checkpoints.js");
  const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:cp-linked", prompt: "x" });
  const ctx = makeCtx();
  const input = { sessionId: session.id, payload: { decisionNeeded: "Proceed?", why: "timing" } };
  const a = createCheckpoint(input, ctx).checkpoint;
  expect(() => createCheckpoint(input, ctx)).toThrow(/current wait/);
  const b = createCheckpoint({ ...input, pauseSession: false }, ctx).checkpoint;
  await applyCheckpointDecision(b.id, { decision: "approved", resultingAction: "record_only" }, ctx);
  expect(reg.getSession(session.id)).toMatchObject({ status: "waiting", transportMeta: { humanCheckpoint: { checkpointId: a.id } } });
  await applyCheckpointDecision(a.id, { decision: "deferred" }, ctx);
  const followUp = store.listApprovals({ sessionId: session.id, state: "pending" }).find(c => c.payload.previousCheckpointId === a.id)!;
  expect(followUp.id).not.toBe(a.id);
  await applyCheckpointDecision(followUp.id, { decision: "approved", resultingAction: "record_only" }, ctx);
  expect(reg.getSession(session.id)?.status).toBe("idle");
  expect(store.getApproval(a.id)?.state).toBe("deferred");
});

it.each(["rejected", "approved"] as const)("records an informational %s decision without disturbing the pause owner", async decision => {
  const { createCheckpoint, applyCheckpointDecision } = await import("../checkpoints.js");
  const ctx = makeCtx();
  const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:info-" + decision });
  const input = { sessionId: session.id, payload: { decisionNeeded: "Choose", why: "Operator", resumePrompt: "Follow up" } };
  const owner = createCheckpoint(input, ctx).checkpoint;
  const info = createCheckpoint({ ...input, pauseSession: false }, ctx).checkpoint;
  const result = await applyCheckpointDecision(info.id, { decision }, ctx);
  expect(result.checkpoint.resultingAction).toBe("record_only");
  expect(reg.getSession(session.id)).toMatchObject({ status: "waiting", transportMeta: { humanCheckpoint: { checkpointId: owner.id } } });
});

it.each(["approve", "reject"])("holds a fallback %s decision while a different checkpoint owns the wait", async action => {
  const { approveOrdinaryApproval, rejectOrdinaryApproval } = await import("../approval-decisions.js");
  const { createCheckpoint } = await import("../checkpoints.js");
  const ctx = makeCtx({ sessionManager: { getEngine: () => ({ name: "codex" }), getQueue: () => ({ enqueue: vi.fn(), isPaused: () => true }) } });
  const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:competing-" + action });
  const approval = store.createApproval({ sessionId: session.id, type: "fallback", payload: { to: { engine: "codex" } } });
  const owner = createCheckpoint({ sessionId: session.id, payload: { decisionNeeded: "Choose", why: "Operator" } }, ctx).checkpoint;
  const resolve = action === "approve" ? approveOrdinaryApproval : rejectOrdinaryApproval;
  expect(() => resolve(approval, { actor: "operator" }, ctx)).toThrow(/checkpoint/i);
  expect(reg.getSession(session.id)).toMatchObject({ status: "waiting", engine: "claude", transportMeta: { humanCheckpoint: { checkpointId: owner.id } } });
  expect(store.getApproval(approval.id)?.state).toBe("pending");
});

it.each(["checkpoint", "fallback"])("uses the employee review dispatcher on %s resume", async kind => {
  const { approveOrdinaryApproval } = await import("../approval-decisions.js");
  const { applyCheckpointDecision, createCheckpoint } = await import("../checkpoints.js");
  const paired = await import("../mid-pair-orchestrator.js");
  const dispatch = vi.spyOn(paired, "dispatchEmployeeSessionRun").mockResolvedValue(undefined);
  const ctx = makeCtx({ sessionManager: { getEngine: () => ({ name: "codex" }), getQueue: () => ({ enqueue: vi.fn(), isPaused: () => true }) } });
  const session = reg.createSession({ engine: "codex", source: "web", sourceRef: "web:employee-" + kind, employee: "program-manager" });
  try {
    if (kind === "fallback") {
      const approval = store.createApproval({ sessionId: session.id, type: "fallback", payload: { to: { engine: "codex" } } });
      approveOrdinaryApproval(approval, { actor: "operator" }, ctx);
    } else {
      const { checkpoint } = createCheckpoint({ sessionId: session.id, payload: { decisionNeeded: "Proceed?", why: "Timing", resumePrompt: "Go" } }, ctx);
      await applyCheckpointDecision(checkpoint.id, { decision: "approved" }, ctx);
    }
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }), expect.any(String), expect.anything(),
      expect.anything(), ctx, expect.objectContaining({ name: "program-manager" }), expect.objectContaining({ queueItemId: expect.stringContaining(kind) }));
  } finally {
    dispatch.mockRestore();
  }
});
