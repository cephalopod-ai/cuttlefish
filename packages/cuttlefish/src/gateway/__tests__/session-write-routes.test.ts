import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import { HR_SESSION_KEY } from "../org-policy.js";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";

const hoisted = vi.hoisted(() => ({
  scheduleOnLoadTailSync: vi.fn(),
  scheduleTranscriptBackfill: vi.fn(),
  loadRawTranscript: vi.fn(),
  dispatchWebSessionRun: vi.fn(async () => {}),
  dispatchEmployeeSessionRun: vi.fn(async () => {}),
  dispatchPendingWebQueueHeadForSessionKey: vi.fn(async () => 0),
  killSessionEngines: vi.fn(() => ({ interruptible: 0 })),
}));

vi.mock("../external-turns.js", () => ({
  scheduleOnLoadTailSync: hoisted.scheduleOnLoadTailSync,
}));

vi.mock("../transcript-backfill.js", () => ({
  loadRawTranscript: hoisted.loadRawTranscript,
  scheduleTranscriptBackfill: hoisted.scheduleTranscriptBackfill,
}));

vi.mock("../api/session-dispatch.js", () => ({
  dispatchWebSessionRun: hoisted.dispatchWebSessionRun,
  dispatchPendingWebQueueHeadForSessionKey: hoisted.dispatchPendingWebQueueHeadForSessionKey,
  killSessionEngines: hoisted.killSessionEngines,
  maybeRevertEngineOverride: <T>(session: T) => session,
  redispatchPendingWebQueueItemsForSessionKey: vi.fn(() => 0),
}));

vi.mock("../mid-pair-orchestrator.js", () => ({
  dispatchEmployeeSessionRun: hoisted.dispatchEmployeeSessionRun,
}));

function makeRes() {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(s: number) {
      status = s;
      return this;
    },
    end(buf?: Buffer | string) {
      if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() {
      return status;
    },
    get body() {
      const raw = Buffer.concat(chunks).toString("utf-8");
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    },
  };
}

function makeReq(method: string, urlPath: string) {
  return {
    method,
    url: urlPath,
    headers: { host: "localhost" },
  } as any;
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

async function setup() {
  vi.resetModules();
  const api = await import("../api.js");
  const reg = await import("../../sessions/registry.js");
  reg.initDb();
  return { api, reg };
}

function makeCtx(api: Awaited<ReturnType<typeof setup>>["api"]) {
  const queue = {
    getPendingCount: () => 0,
    getTransportState: (_key: string, status: string) => status,
    resumeQueue: vi.fn(),
    clearQueue: vi.fn(),
    clearCancelled: vi.fn(),
    hasScheduled: vi.fn(() => false),
  };
  return {
    getConfig: () => ({ gateway: {}, engines: {}, portal: {} }),
    connectors: new Map(),
    startTime: Date.now(),
    emit: vi.fn(),
    sessionManager: {
      getEngine: () => undefined,
      getQueue: () => queue,
    },
  } as unknown as import("../api.js").ApiContext;
}

const testHome = withTempCuttlefishHome("cuttlefish-session-write-");

beforeEach(() => {
  testHome.home();
  hoisted.scheduleOnLoadTailSync.mockReset();
  hoisted.scheduleTranscriptBackfill.mockReset();
  hoisted.loadRawTranscript.mockReset();
  hoisted.dispatchWebSessionRun.mockReset();
  hoisted.dispatchEmployeeSessionRun.mockReset();
  hoisted.killSessionEngines.mockReset();
  hoisted.killSessionEngines.mockReturnValue({ interruptible: 0 });
  vi.resetModules();
});

afterEach(() => {
  vi.clearAllMocks();
});

// Cold gateway imports and per-case SQLite setup can exceed 5s on busy workers.
describe("POST /api/sessions prompt validation (I-1)", { timeout: 15_000 }, () => {
  it("rejects a whitespace-only prompt instead of dispatching a real engine turn", async () => {
    const { api } = await setup();
    const ctx = makeCtx(api);

    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", { prompt: "   " }), cap.res, ctx);

    expect(cap.status).toBe(400);
    expect(cap.body).toEqual(expect.objectContaining({ error: expect.stringContaining("prompt or message is required") }));
    expect(hoisted.dispatchWebSessionRun).not.toHaveBeenCalled();
  });

  it("rejects array JSON bodies on create instead of coercing them into an empty object", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } }, portal: {} }) as any;

    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", [{ prompt: "hello" }]), cap.res, ctx);

    expect(cap.status).toBe(400);
    expect(cap.body).toEqual({ error: "Invalid JSON body: expected an object" });
    expect(reg.listSessions()).toHaveLength(0);
  });

  it("uses random UUID-backed web session keys instead of timestamp-only keys", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } }, portal: {} }) as any;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1234567890);
    try {
      await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", { prompt: "first" }), makeRes().res, ctx);
      await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", { prompt: "second" }), makeRes().res, ctx);
    } finally {
      nowSpy.mockRestore();
    }

    const keys = reg.listSessions().map((session) => session.sessionKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((key) => typeof key === "string" && /^web:[0-9a-f-]{36}$/.test(key))).toBe(true);
  });

  it("rolls back a newly created session when resource validation fails", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } }, portal: {} }) as any;

    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", {
      prompt: "use this missing resource",
      resources: [{ artifactId: "missing-artifact" }],
    }), cap.res, ctx);

    expect(cap.status).toBe(400);
    expect(cap.body.error).toMatch(/Attachment artifact not found/);
    expect(reg.listSessions()).toHaveLength(0);
    expect(hoisted.dispatchWebSessionRun).not.toHaveBeenCalled();
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it("fails fast with 429 (no session created) when the concurrent-run cap is already exhausted (Ledger-0007 Finding 2)", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } }, portal: {}, sessions: { maxConcurrentRuns: 1 } }) as any;
    const { Semaphore } = await import("../../shared/async-lock.js");
    const runSemaphore = new Semaphore(1);
    const held = runSemaphore.tryAcquire(1);
    expect(held).not.toBeNull();
    (ctx as any).runSemaphore = runSemaphore;

    const before = reg.listSessions().length;
    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", { prompt: "hello" }), cap.res, ctx);

    expect(cap.status).toBe(429);
    expect(reg.listSessions()).toHaveLength(before);
    expect(hoisted.dispatchWebSessionRun).not.toHaveBeenCalled();
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it("still accepts a real prompt with surrounding whitespace", async () => {
    const { api } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } }, portal: {} }) as any;

    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", "/api/sessions", { prompt: "  hello  " }), cap.res, ctx);

    expect(cap.status, JSON.stringify(cap.body)).toBe(201);
  });

  it("records an explicit turn-scoped COO grant only on an allowed model", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: { userHeader: "x-operator" },
      engines: { default: "codex", codex: { bin: "codex", model: "gpt-6-astra" } },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "codex" }) as any;
    const req = makeJsonReq("POST", "/api/sessions", {
      prompt: "/delegate-authority approve,decide,plan,act\nResolve the release gate.",
    });
    req.cuttlefishPrincipal = { kind: "admin" };
    req.headers["x-operator"] = "human@example.test";
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);

    expect(cap.status, JSON.stringify(cap.body)).toBe(201);
    expect(reg.getSession(String(cap.body.id))?.transportMeta?.operatorDelegation).toMatchObject({
      state: "active",
      scopes: ["approve", "decide", "plan", "act"],
      grantedBy: "human@example.test",
    });
  });

  it("rejects delegated authority from an agent or on a model outside the allowlist", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: {},
      engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const disallowedModel = makeRes();
    const disallowedModelReq = makeJsonReq("POST", "/api/sessions", {
      prompt: "/delegate-authority all\nResolve the release gate.",
    });
    disallowedModelReq.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(disallowedModelReq, disallowedModel.res, ctx);
    expect(disallowedModel.status).toBe(403);
    expect(disallowedModel.body).toMatchObject({ code: "operator_delegation_model_forbidden" });

    ctx.getConfig = () => ({
      gateway: {},
      engines: { default: "codex", codex: { bin: "codex", model: "gpt-6-astra" } },
      portal: {},
    }) as any;
    const agentReq = makeJsonReq("POST", "/api/sessions", {
      prompt: "/delegate-authority all\nResolve the release gate.",
    });
    const worker = reg.createSession({ engine: "codex", source: "web", sourceRef: "worker-run", prompt: "ordinary task" });
    agentReq.cuttlefishPrincipal = { kind: "session", sessionId: worker.id };
    const agent = makeRes();
    await api.handleApiRequest(agentReq, agent.res, ctx);
    expect(agent.status).toBe(403);
    expect(agent.body).toMatchObject({ code: "operator_delegation_human_only" });
  });

  it("requires an authenticated admin to delegate authority on a continued session", async () => {
    const { api, reg } = await setup();
    const managementDir = path.join(testHome.home(), "org", "management");
    fs.mkdirSync(managementDir, { recursive: true });
    fs.writeFileSync(path.join(managementDir, "program-manager.yaml"), "name: program-manager\nrank: program-manager\nengine: codex\nmodel: gpt-6-astra\n");
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: { userHeader: "x-operator" },
      engines: { default: "codex", codex: { bin: "codex", model: "gpt-6-astra" } },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "codex" }) as any;
    const session = reg.createSession({
      engine: "codex",
      model: "gpt-6-astra",
      source: "web",
      sourceRef: "web:program-manager",
      employee: "program-manager",
      prompt: "coordinate",
    });
    const prompt = "/delegate-authority all\nResolve the release gate.";

    const unauthenticated = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: prompt }),
      unauthenticated.res,
      ctx,
    );
    expect(unauthenticated.status).toBe(403);
    expect(unauthenticated.body).toMatchObject({ code: "operator_delegation_human_only" });
    expect(reg.getSession(session.id)?.transportMeta?.operatorDelegation).toBeUndefined();

    const req = makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: prompt });
    req.cuttlefishPrincipal = { kind: "admin" };
    req.headers["x-operator"] = "human@example.test";
    const authenticated = makeRes();
    await api.handleApiRequest(req, authenticated.res, ctx);

    expect(authenticated.status, JSON.stringify(authenticated.body)).toBe(200);
    expect(reg.getSession(session.id)?.transportMeta?.operatorDelegation).toMatchObject({
      state: "active",
      scopes: ["approve", "decide", "plan", "act"],
      grantedBy: "human@example.test",
    });
  });

  it("rejects a whitespace-only message on POST /api/sessions/:id/message", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:msg", prompt: "seed" });

    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: "   " }), cap.res, ctx);

    expect(cap.status).toBe(400);
    expect(cap.body).toEqual(expect.objectContaining({ error: expect.stringContaining("message is required") }));
  });

  it.each([
    "Waiting on human checkpoint: Review the attachment",
    "Codex usage limit reached",
    null,
  ])("reports the actual waiting reason without inventing a Claude limit: %s", async (lastError) => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.sessionManager.getEngine = () => ({ name: "codex" }) as any;
    const session = reg.createSession({ engine: "codex", source: "web", sourceRef: "waiting-notice", prompt: "Initial task" });
    reg.updateSession(session.id, { status: "waiting", lastError });
    const cap = makeRes();
    await api.handleApiRequest(makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: "A followup" }), cap.res, ctx);
    expect(cap.status).toBe(200);
    const notice = reg.getMessages(session.id).find((message) => message.role === "notification")?.content;
    expect(notice).toContain(lastError || "This session is paused.");
    expect(notice).toContain("queued until the session resumes");
    expect(notice).not.toContain("Claude usage limit");
    expect(notice).not.toContain("automatically");
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
    expect(hoisted.dispatchPendingWebQueueHeadForSessionKey).not.toHaveBeenCalled();
    expect(reg.listPendingQueueItems(session.sessionKey)).toHaveLength(1);
    expect(reg.getSession(session.id)?.status).toBe("waiting");
  });

  it("applies a workspace profile cwd and instructions to a new session", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const repoDir = path.join(testHome.home(), "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const expectedRepoDir = fs.realpathSync(repoDir);
    ctx.getConfig = () => ({
      gateway: {},
      engines: { default: "claude", claude: { bin: "claude", model: "sonnet" } },
      portal: {},
      workspaces: {
        roots: [testHome.home()],
        profiles: {
          billing: {
            label: "Billing",
            cwd: repoDir,
            instructions: ["Use the billing repo conventions.", "Read AGENTS.md first."],
          },
        },
      },
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/sessions", { prompt: "Implement invoices.", workspaceProfile: "billing" }),
      cap.res,
      ctx,
    );

    expect(cap.status).toBe(201);
    const session = reg.getSession(String(cap.body.id));
    expect(session?.cwd).toBe(expectedRepoDir);
    expect(session?.promptExcerpt).toBe("Implement invoices.");
    expect(session?.transportMeta?.workspaceProfile).toMatchObject({ id: "billing", label: "Billing", cwd: expectedRepoDir });
    expect(reg.getMessages(session!.id)[0]?.content).toBe("Implement invoices.");
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
    const dispatchedPrompt = (hoisted.dispatchEmployeeSessionRun.mock.calls as unknown[][])[0][1] as string;
    expect(dispatchedPrompt).toContain("Use the billing repo conventions.");
    expect(dispatchedPrompt).toContain("### Operator request\nImplement invoices.");
  });

  it("refuses to append an explicit Grok profile request to a legacy HR singleton", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: {},
      engines: {
        default: "claude",
        claude: { bin: "node", model: "sonnet" },
        grok: { bin: "node", model: "grok-4.5" },
      },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = (name: string) => ({ name }) as any;

    const existing = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:legacy-hr",
      employee: "hr-manager",
      model: "sonnet",
      prompt: "existing HR work",
    });
    reg.insertMessage(existing.id, "user", "existing HR work");

    const cap = makeRes();
    const req = makeJsonReq("POST", "/api/sessions", {
      employee: "hr-manager",
      engine: "grok",
      model: "grok-4.5",
      effortLevel: "high",
      prompt: "new isolated HR request",
    });
    req.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(
      req,
      cap.res,
      ctx,
    );

    expect(cap.status).toBe(409);
    expect(cap.body).toMatchObject({ code: "hr_singleton_profile_conflict", sessionId: existing.id, field: "engine" });
    expect(reg.getMessages(existing.id).map((message) => message.content)).toEqual(["existing HR work"]);
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it("allows an explicit same-engine HR model and effort update", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: {},
      engines: {
        default: "claude",
        claude: { bin: "node", model: "opus" },
      },
      models: {
        claude: {
          default: "opus",
          models: [
            { id: "opus", label: "Opus 4.8", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
            { id: "claude-sonnet-5", label: "Sonnet 5", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
          ],
        },
      },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    // Simulate a pre-existing singleton whose `model` column still holds the
    // literal alias from before "claude-sonnet-5" was a distinct registry id.
    const existing = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:legacy-hr",
      sessionKey: HR_SESSION_KEY,
      employee: "hr-manager",
      model: "sonnet",
      prompt: "existing HR work",
    });
    reg.insertMessage(existing.id, "user", "existing HR work");

    const sameModel = makeRes();
    const sameModelReq = makeJsonReq("POST", "/api/sessions", {
      employee: "hr-manager",
      model: "claude-sonnet-5",
      prompt: "continue the thread",
    });
    sameModelReq.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(
      sameModelReq,
      sameModel.res,
      ctx,
    );
    expect(sameModel.status).toBe(201);
    expect(sameModel.body.id).toBe(existing.id);

    const differentModel = makeRes();
    const differentModelReq = makeJsonReq("POST", "/api/sessions", {
      employee: "hr-manager",
      model: "opus",
      effortLevel: "medium",
      prompt: "switch models",
    });
    differentModelReq.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(
      differentModelReq,
      differentModel.res,
      ctx,
    );
    expect(differentModel.status).toBe(201);
    expect(differentModel.body.id).toBe(existing.id);
    expect(reg.getSession(existing.id)).toMatchObject({ model: "opus", effortLevel: "medium" });
  });

  it("reserves HR for direct human top-level sessions", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({
      gateway: {},
      engines: { default: "claude", claude: { bin: "node", model: "sonnet" } },
      portal: {},
    }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const direct = makeRes();
    const directReq = makeJsonReq("POST", "/api/sessions", { employee: "hr-manager", prompt: "Direct operator request" });
    directReq.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(
      directReq,
      direct.res,
      ctx,
    );
    expect(direct.status).toBe(201);
    const hrSession = reg.getSession(String(direct.body.id));
    expect(hrSession?.employee).toBe("hr-manager");

    const sender = reg.createSession({ engine: "claude", source: "web", sourceRef: "program-manager-session", prompt: "coordinate" });
    const agentRequest = makeJsonReq("POST", "/api/sessions", { employee: "hr-manager", prompt: "Agent request" });
    agentRequest.cuttlefishPrincipal = { kind: "session", sessionId: sender.id };
    const agent = makeRes();
    await api.handleApiRequest(agentRequest, agent.res, ctx);
    expect(agent.status).toBe(403);
    expect(agent.body).toMatchObject({ code: "hr_human_only" });

    const parented = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/sessions", {
        employee: "hr-manager",
        parentSessionId: sender.id,
        prompt: "Delegated HR request",
      }),
      parented.res,
      ctx,
    );
    expect(parented.status).toBe(403);
    expect(parented.body).toMatchObject({ code: "hr_human_only" });
    expect(reg.getMessages(hrSession!.id).map((message) => message.content)).toEqual(["Direct operator request"]);
  });
});

describe("session-scoped child parent admission", () => {
  async function parentFixture() {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;
    const caller = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:caller", prompt: "caller" });
    const other = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:other", prompt: "other" });
    return { api, reg, ctx, caller, other };
  }

  it("rejects a different parent before persistence or dispatch", async () => {
    const { api, reg, ctx, caller, other } = await parentFixture();
    const req = makeJsonReq("POST", "/api/sessions", { prompt: "benign child task", parentSessionId: other.id });
    req.cuttlefishPrincipal = { kind: "session", sessionId: caller.id };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);
    expect(cap.status).toBe(403);
    expect(cap.body).toMatchObject({ code: "session_child_parent_forbidden" });
    expect(reg.listSessions()).toHaveLength(2);
    expect(ctx.emit).not.toHaveBeenCalled();
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "   ", "own"])("derives the caller parent for %j", async (parent) => {
    const { api, reg, ctx, caller } = await parentFixture();
    const req = makeJsonReq("POST", "/api/sessions", {
      prompt: "benign child task",
      parentSessionId: parent === "own" ? caller.id : parent,
    });
    req.cuttlefishPrincipal = { kind: "session", sessionId: caller.id };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);
    expect(cap.status, JSON.stringify(cap.body)).toBe(201);
    expect(reg.getSession(String(cap.body.id))?.parentSessionId).toBe(caller.id);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledOnce();
    expect(hoisted.dispatchEmployeeSessionRun.mock.calls).toEqual([
      expect.arrayContaining([expect.objectContaining({ id: cap.body.id, parentSessionId: caller.id })]),
    ]);
  });

  it("rejects a missing caller instead of creating an orphan", async () => {
    const { api, reg, ctx } = await parentFixture();
    const req = makeJsonReq("POST", "/api/sessions", { prompt: "benign child task" });
    req.cuttlefishPrincipal = { kind: "session", sessionId: "missing-caller" };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);
    expect(cap.status).toBe(403);
    expect(reg.listSessions()).toHaveLength(2);
    expect(ctx.emit).not.toHaveBeenCalled();
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it("retains operator-selected parenting", async () => {
    const { api, reg, ctx, other } = await parentFixture();
    const req = makeJsonReq("POST", "/api/sessions", { prompt: "benign child task", parentSessionId: other.id });
    req.cuttlefishPrincipal = { kind: "admin" };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);
    expect(cap.status, JSON.stringify(cap.body)).toBe(201);
    expect(reg.getSession(String(cap.body.id))?.parentSessionId).toBe(other.id);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledOnce();
  });

  it.each(["create", "resources", "continue"])("threads the principal through %s artifact admission", async (operation) => {
    const { api, reg, ctx, caller, other } = await parentFixture();
    const { saveFile } = await import("../files/uploads.js");
    const foreign = await saveFile({
      id: "benign-foreign-upload", filename: "benign.txt", buffer: Buffer.from("ordinary fixture text"),
      customPath: null, open: false, sessionId: other.id,
    }, ctx);
    vi.mocked(ctx.emit).mockClear();
    const before = reg.getSession(caller.id);
    const messages = reg.getMessages(caller.id);
    const endpoint = operation === "create" ? "/api/sessions"
      : `/api/sessions/${caller.id}/${operation === "continue" ? "message" : "resources"}`;
    const req = makeJsonReq("POST", endpoint, { prompt: "benign task", resources: [{ artifactId: foreign.id }] });
    req.cuttlefishPrincipal = { kind: "session", sessionId: caller.id };
    const cap = makeRes();
    await api.handleApiRequest(req, cap.res, ctx);
    expect(cap.status, JSON.stringify(cap.body)).toBe(403);
    expect(cap.body).toMatchObject({ code: "artifact_scope_forbidden" });
    expect(reg.listSessions()).toHaveLength(2);
    expect(reg.getSession(caller.id)).toEqual(before);
    expect(reg.getMessages(caller.id)).toEqual(messages);
    expect(reg.getFile(foreign.id)?.path).toBe(foreign.path);
    expect(ctx.emit).not.toHaveBeenCalled();
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });
});

describe("POST /api/sessions/bulk-delete duplicate ids (I-2)", () => {
  it("reports a full success, not a partial failure, when the same id is submitted twice", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:bulk", prompt: "seed" });

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/sessions/bulk-delete", { ids: [session.id, session.id] }),
      cap.res,
      ctx,
    );

    expect(cap.status).toBe(200);
    expect(cap.body).toEqual(
      expect.objectContaining({ status: "deleted", count: 1, requested: 1, deletedIds: [session.id] }),
    );
    expect(reg.getSession(session.id)).toBeUndefined();
  });

  it("archives board tickets for every deleted session", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const first = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:bulk-board-a", prompt: "first" });
    const second = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:bulk-board-b", prompt: "second" });
    const boardDir = path.join(testHome.home(), "org", "qa");
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, "board.json"), JSON.stringify([
      { id: `session-${first.id}`, title: "First", description: "", status: "done", priority: "medium", assignee: "qa", source: "session", sessionId: first.id, createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
      { id: `session-${second.id}`, title: "Second", description: "", status: "done", priority: "medium", assignee: "qa", source: "session", sessionId: second.id, createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
      { id: "keep", title: "Keep", description: "", status: "todo", priority: "medium", assignee: "qa", createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
    ]));

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/sessions/bulk-delete", { ids: [first.id, second.id] }),
      cap.res,
      ctx,
    );

    expect(cap.status).toBe(200);
    const board = JSON.parse(fs.readFileSync(path.join(boardDir, "board.json"), "utf-8"));
    expect(board.tickets.map((ticket: { id: string }) => ticket.id)).toEqual(["keep"]);
    expect(board.deletedTickets.map((ticket: { id: string }) => ticket.id).sort()).toEqual([`session-${first.id}`, `session-${second.id}`].sort());
    expect(ctx.emit).toHaveBeenCalledWith("board:updated", { department: "qa" });
  });

  it("does not interrupt or clear sessions when board archival rejects the batch", async () => {
    const { api, reg } = await setup();
    const { boardLock, boardPath } = await import("../board-service.js");
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:bulk-board-locked", prompt: "keep running" });
    const boardDir = path.join(testHome.home(), "org", "qa");
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, "board.json"), JSON.stringify([
      { id: `session-${session.id}`, title: "Active", description: "", status: "in_progress", priority: "medium", assignee: "qa", source: "session", sessionId: session.id, createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
    ]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const held = boardLock.withLock(boardPath(path.join(testHome.home(), "org"), "qa"), async () => {
      entered();
      await gate;
    });
    await locked;

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", "/api/sessions/bulk-delete", { ids: [session.id] }),
      cap.res,
      ctx,
    );
    release();
    await held;

    expect(cap.status).toBe(500);
    expect(reg.getSession(session.id)).toBeDefined();
    expect(hoisted.killSessionEngines).not.toHaveBeenCalled();
    expect(ctx.sessionManager.getQueue().clearQueue).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/sessions/:id board cleanup", () => {
  it("archives the deleted session's ticket without touching other board work", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:single-board", prompt: "single" });
    const boardDir = path.join(testHome.home(), "org", "qa");
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, "board.json"), JSON.stringify([
      { id: `session-${session.id}`, title: "Session work", description: "", status: "blocked", priority: "medium", assignee: "qa", source: "session", sessionId: session.id, createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
      { id: "keep", title: "Keep", description: "", status: "todo", priority: "medium", assignee: "qa", createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
    ]));

    const cap = makeRes();
    await api.handleApiRequest(makeReq("DELETE", `/api/sessions/${session.id}`), cap.res, ctx);

    expect(cap.status).toBe(200);
    const board = JSON.parse(fs.readFileSync(path.join(boardDir, "board.json"), "utf-8"));
    expect(board.tickets.map((ticket: { id: string }) => ticket.id)).toEqual(["keep"]);
    expect(board.deletedTickets.map((ticket: { id: string }) => ticket.id)).toEqual([`session-${session.id}`]);
    expect(ctx.emit).toHaveBeenCalledWith("session:deleted", { sessionId: session.id });
  });

  it("does not interrupt or clear a session when board archival fails", async () => {
    const { api, reg } = await setup();
    const { boardLock, boardPath } = await import("../board-service.js");
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:single-board-locked", prompt: "keep running" });
    const boardDir = path.join(testHome.home(), "org", "qa");
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, "board.json"), JSON.stringify([
      { id: `session-${session.id}`, title: "Active", description: "", status: "in_progress", priority: "medium", assignee: "qa", source: "session", sessionId: session.id, createdAt: "2026-07-13T00:00:00.000Z", updatedAt: "2026-07-13T00:00:00.000Z" },
    ]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const held = boardLock.withLock(boardPath(path.join(testHome.home(), "org"), "qa"), async () => {
      entered();
      await gate;
    });
    await locked;

    const cap = makeRes();
    await api.handleApiRequest(makeReq("DELETE", `/api/sessions/${session.id}`), cap.res, ctx);
    release();
    await held;

    expect(cap.status).toBe(500);
    expect(reg.getSession(session.id)).toBeDefined();
    expect(hoisted.killSessionEngines).not.toHaveBeenCalled();
    expect(ctx.sessionManager.getQueue().clearQueue).not.toHaveBeenCalled();
  });
});

describe("POST /api/sessions/:id/stop on an idle session (I-4)", () => {
  it("reports wasRunning: false when there was no live turn to interrupt", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:stop", prompt: "seed" });
    expect(reg.getSession(session.id)?.status).not.toBe("running");

    const cap = makeRes();
    await api.handleApiRequest(makeReq("POST", `/api/sessions/${session.id}/stop`), cap.res, ctx);

    expect(cap.status).toBe(200);
    expect(cap.body).toEqual(expect.objectContaining({ status: "stopped", stopped: true, wasRunning: false }));
  });

  it("reports wasRunning: true when a live turn was actually interrupted", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:stop-live",
      prompt: "seed",
    });
    reg.updateSession(session.id, { status: "running", engineSessionId: "claude-resume-id" });
    hoisted.killSessionEngines.mockReturnValue({ interruptible: 1 });

    const cap = makeRes();
    await api.handleApiRequest(makeReq("POST", `/api/sessions/${session.id}/stop`), cap.res, ctx);

    expect(cap.status).toBe(200);
    expect(cap.body).toEqual(expect.objectContaining({ status: "stopped", stopped: true, wasRunning: true }));
    expect(reg.getSession(session.id)?.engineSessionId).toBe("claude-resume-id");
  });

  it("clears a stopped Grok resume id and requires operator renewal for a fresh turn", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "grok", grok: { bin: "grok", model: "grok-4.5" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "grok" }) as any;
    const session = reg.createSession({
      engine: "grok",
      source: "web",
      sourceRef: "web:stop-grok",
      prompt: "seed",
    });
    reg.updateSession(session.id, { status: "running", engineSessionId: "stale-grok-session" });
    hoisted.killSessionEngines.mockReturnValue({ interruptible: 1 });

    const stop = makeRes();
    await api.handleApiRequest(makeReq("POST", `/api/sessions/${session.id}/stop`), stop.res, ctx);

    expect(stop.status).toBe(200);
    expect(reg.getSession(session.id)).toMatchObject({ status: "idle", engineSessionId: null });

    const cancelledGeneration = reg.getSession(session.id)?.executionBoundary?.generation;
    const staleFollowUp = makeRes();
    const staleReq = makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: "continue freshly" });
    staleReq.cuttlefishPrincipal = { kind: "session", sessionId: session.id };
    await api.handleApiRequest(staleReq, staleFollowUp.res, ctx);
    expect(staleFollowUp.status).toBe(403);
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
    expect(reg.getSession(session.id)?.executionBoundary?.generation).toBe(cancelledGeneration);

    const followUp = makeRes();
    const operatorReq = makeJsonReq("POST", `/api/sessions/${session.id}/message`, { message: "continue freshly" });
    operatorReq.cuttlefishPrincipal = { kind: "admin" };
    await api.handleApiRequest(
      operatorReq,
      followUp.res,
      ctx,
    );

    expect(followUp.status).toBe(200);
    expect(reg.getSession(session.id)?.executionBoundary).toMatchObject({ cancelled: false, origin: "operator" });
    expect(reg.getSession(session.id)?.executionBoundary?.generation).not.toBe(cancelledGeneration);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
    const dispatched = hoisted.dispatchEmployeeSessionRun.mock.calls as unknown[][];
    expect(dispatched[0]?.[0]).toMatchObject({ engine: "grok", engineSessionId: null });
  });

  it("reports wasRunning: false even if the engine reports interruptible > 0 for an already-idle session", async () => {
    // killResult.interruptible only reflects "an interruptible engine type is
    // attached", not "a live process existed for this session" (e.g. a
    // Codex-backed session where kill() no-ops because no live process is
    // tracked). wasRunning must not be derived from it.
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    const session = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:stop-stale", prompt: "seed" });
    expect(reg.getSession(session.id)?.status).not.toBe("running");
    hoisted.killSessionEngines.mockReturnValue({ interruptible: 1 });

    const cap = makeRes();
    await api.handleApiRequest(makeReq("POST", `/api/sessions/${session.id}/stop`), cap.res, ctx);

    expect(cap.status).toBe(200);
    expect(cap.body).toEqual(expect.objectContaining({ status: "stopped", stopped: true, wasRunning: false }));
  });
});

describe("session notification aggregation", () => {
  it("waits for all enforced manager children and dispatches exactly one synthesis", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent", prompt: "parent" });
    const firstChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-a", parentSessionId: parent.id, prompt: "child a" });
    const secondChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-b", parentSessionId: parent.id, prompt: "child b" });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [firstChild.id, secondChild.id],
          completedChildSessionIds: [firstChild.id],
          synthesisDispatched: false,
        },
      } as any,
    });
    const firstNotification = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "first child complete", role: "notification" }),
      firstNotification.res,
      ctx,
    );
    expect(firstNotification.status).toBe(200);
    expect(firstNotification.body).toMatchObject({ status: "notification_recorded", pendingChildSessionIds: [secondChild.id] });
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();

    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [firstChild.id, secondChild.id],
          completedChildSessionIds: [firstChild.id, secondChild.id],
          synthesisDispatched: false,
        },
      } as any,
    });
    const finalNotification = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "second child complete", role: "notification" }),
      finalNotification.res,
      ctx,
    );
    expect(finalNotification.status).toBe(200);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
    expect((reg.getSession(parent.id)?.transportMeta as any)?.managerDelegationEnforcement?.synthesisDispatched).toBe(true);

    const duplicateNotification = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "duplicate child callback", role: "notification" }),
      duplicateNotification.res,
      ctx,
    );
    expect(duplicateNotification.status).toBe(200);
    expect(duplicateNotification.body).toMatchObject({ status: "notification_recorded" });
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
  });

  it("wakes the manager for a late child report delivered over HTTP after synthesis ran", async () => {
    // The sink path passes the reporting child as an argument; the HTTP path
    // carries it in the body. Without it, a post-synthesis callback is
    // indistinguishable from a stale duplicate and is swallowed forever — the
    // child's result never reaches the manager.
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent-late", prompt: "parent" });
    const batchChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-batch", parentSessionId: parent.id, prompt: "child a" });
    const lateChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-late", parentSessionId: parent.id, prompt: "later work" });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [batchChild.id],
          completedChildSessionIds: [batchChild.id],
          synthesisDispatched: true,
          synthesisDispatchedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      } as any,
    });

    const withoutSource = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "late report", role: "notification" }),
      withoutSource.res,
      ctx,
    );
    expect(withoutSource.body).toMatchObject({ status: "notification_recorded" });
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();

    const withSource = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, {
        message: "late report",
        role: "notification",
        sourceChildSessionId: lateChild.id,
      }),
      withSource.res,
      ctx,
    );
    expect(withSource.status).toBe(200);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
  });

  it("denies a claimed source child that is not a child of the target session before storing it", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent-forge", prompt: "parent" });
    const batchChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-forge", parentSessionId: parent.id, prompt: "child a" });
    const stranger = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:stranger", prompt: "unrelated" });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [batchChild.id],
          completedChildSessionIds: [batchChild.id],
          synthesisDispatched: true,
          synthesisDispatchedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      } as any,
    });

    const cap = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, {
        message: "forged report",
        role: "notification",
        sourceChildSessionId: stranger.id,
      }),
      cap.res,
      ctx,
    );

    expect(cap.status).toBe(403);
    expect(cap.body).toMatchObject({ code: "stale_callback" });
    expect(reg.getMessages(parent.id).some((message) => message.content.includes("forged report"))).toBe(false);
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });

  it("claims a fully completed manager synthesis once when notification requests overlap", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent-overlap", prompt: "parent" });
    const firstChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-overlap-a", parentSessionId: parent.id, prompt: "child a" });
    const secondChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-overlap-b", parentSessionId: parent.id, prompt: "child b" });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [firstChild.id, secondChild.id],
          completedChildSessionIds: [firstChild.id, secondChild.id],
          synthesisDispatched: false,
        },
      } as any,
    });

    const firstNotification = makeRes();
    const secondNotification = makeRes();
    await Promise.all([
      api.handleApiRequest(
        makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "child a callback", role: "notification" }),
        firstNotification.res,
        ctx,
      ),
      api.handleApiRequest(
        makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "child b callback", role: "notification" }),
        secondNotification.res,
        ctx,
      ),
    ]);

    expect(firstNotification.status).toBe(200);
    expect(secondNotification.status).toBe(200);
    expect(hoisted.dispatchEmployeeSessionRun).toHaveBeenCalledTimes(1);
    expect((reg.getSession(parent.id)?.transportMeta as any)?.managerDelegationEnforcement?.synthesisDispatched).toBe(true);
    expect([firstNotification.body?.status, secondNotification.body?.status]).toContain("notification_recorded");
  });

  it("waits for a child still running even if a stale callback ledger says every child completed", async () => {
    const { api, reg } = await setup();
    const ctx = makeCtx(api);
    ctx.getConfig = () => ({ gateway: {}, engines: { default: "claude", claude: { bin: "node", model: "sonnet" } }, portal: {} }) as any;
    ctx.sessionManager.getEngine = () => ({ name: "claude" }) as any;

    const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:parent-live-barrier", prompt: "parent" });
    const firstChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-live-a", parentSessionId: parent.id, prompt: "child a" });
    const secondChild = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child-live-b", parentSessionId: parent.id, prompt: "child b" });
    reg.updateSession(firstChild.id, {
      status: "idle",
      transportMeta: { activeRunId: "child-a-run", latestRunId: "child-a-run" } as any,
    });
    reg.updateSession(secondChild.id, {
      status: "running",
      transportMeta: { activeRunId: "child-b-run", latestRunId: "child-b-run" } as any,
    });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          childSessionIds: [firstChild.id, secondChild.id],
          completedChildSessionIds: [firstChild.id, secondChild.id],
          synthesisDispatched: false,
        },
      } as any,
    });

    const notification = makeRes();
    await api.handleApiRequest(
      makeJsonReq("POST", `/api/sessions/${parent.id}/message`, { message: "first child callback", role: "notification" }),
      notification.res,
      ctx,
    );

    expect(notification.status).toBe(200);
    expect(notification.body).toMatchObject({ status: "notification_recorded", pendingChildSessionIds: [secondChild.id] });
    expect(hoisted.dispatchEmployeeSessionRun).not.toHaveBeenCalled();
  });
});
