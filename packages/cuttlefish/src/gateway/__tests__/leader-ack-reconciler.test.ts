import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

const { home: tmp } = withStaticTempCuttlefishHome("cuttlefish-leader-ack-");

type Rec = typeof import("../leader-ack-reconciler.js");
type Reg = typeof import("../../sessions/registry.js");
type Ack = typeof import("../../sessions/leader-ack.js");
let rec: Rec;
let reg: Reg;
let ack: Ack;

beforeAll(async () => {
  rec = await import("../leader-ack-reconciler.js");
  reg = await import("../../sessions/registry.js");
  ack = await import("../../sessions/leader-ack.js");
  reg.initDb();
});

beforeEach(() => {
  for (const session of reg.listSessions()) reg.deleteSession(session.id);
  const orgDir = path.join(tmp, "org", "general");
  fs.mkdirSync(orgDir, { recursive: true });
  fs.writeFileSync(path.join(orgDir, "hr-manager.yaml"), "name: hr-manager\ndisplayName: HR Manager\ndepartment: general\nrank: manager\nengine: claude\nmodel: opus\npersona: Handle escalations.\n");
  fs.writeFileSync(path.join(orgDir, "coo.yaml"), "name: coo\ndisplayName: COO\ndepartment: general\nrank: executive\nengine: claude\nmodel: opus\npersona: Run the org.\n");
});

describe("leader acknowledgement triage model", () => {
  const config = {
    gateway: { port: 8888, host: "127.0.0.1" },
    engines: { default: "claude", claude: { bin: "claude", model: "claude-fable-5-2" } },
    connectors: {},
    logging: { file: true, stdout: true, level: "info" },
  } as any;

  it("routes routine COO triage to the first configured cheap-tier model at low effort", () => {
    const registry = {
      claude: {
        name: "claude",
        available: true,
        defaultModel: "claude-fable-5-2",
        effortMechanism: "claude-flag",
        models: [
          { id: "claude-fable-5-2", label: "Fable", supportsEffort: true, effortLevels: ["low", "medium"] },
          { id: "claude-haiku-5-5", label: "Haiku", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
        ],
      },
    } as any;

    expect(rec.resolveLeaderAckTriageModel(config, registry)).toEqual({
      engine: "claude",
      model: "claude-haiku-5-5",
      effortLevel: "low",
    });
  });

  it("skips unavailable cheap rungs and preserves the executive fallback when none are configured", () => {
    const unavailableHaiku = {
      claude: {
        name: "claude",
        available: false,
        defaultModel: "claude-fable-5-2",
        effortMechanism: "claude-flag",
        models: [{ id: "claude-haiku-5-5", label: "Haiku", supportsEffort: true, effortLevels: ["low"] }],
      },
      antigravity: {
        name: "antigravity",
        available: true,
        defaultModel: "gemini-4-carbon-high",
        effortMechanism: "none",
        models: [{ id: "gemini-4-carbon-high", label: "Carbon (High)", supportsEffort: false, effortLevels: [] }],
      },
    } as any;
    expect(rec.resolveLeaderAckTriageModel(config, unavailableHaiku)).toEqual({
      engine: "antigravity",
      model: "gemini-4-carbon-high",
    });
    expect(rec.resolveLeaderAckTriageModel(config, {})).toBeNull();
  });
});

describe("leader acknowledgement reconciler", () => {
  it("contacts the direct supervisor twice before marking an executive handoff for manual human review", async () => {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:parent",
      prompt: "parent",
      employee: "coo",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child",
      prompt: "child",
      employee: "assistant",
      parentSessionId: parent.id,
      transportMeta: { boardTicketId: "ticket-1", boardDepartment: "general" } as any,
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "coo",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });

    const dispatchEscalation = vi.fn(async () => {});
    const dispatchParentReminder = vi.fn(async () => {});
    const deps = {
      emit: vi.fn(),
      getConfig: () => ({
        gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
        engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
        connectors: {},
        logging: { file: true, stdout: true, level: "info" },
      } as any),
      now: () => 120_000,
      dispatchEscalation,
      dispatchParentReminder,
    };
    let fixed = rec.sweepLeaderAcknowledgements(deps);

    expect(fixed).toBe(0);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "pending",
      contactAttemptCount: 2,
      lastContactAttemptAt: new Date(120_000).toISOString(),
    });
    expect(dispatchParentReminder).toHaveBeenCalledOnce();
    expect(dispatchParentReminder).toHaveBeenCalledWith(
      parent.id,
      expect.stringContaining(`/api/sessions/${child.id}?last=20`),
      expect.stringContaining("Second notice"),
      expect.objectContaining({ id: child.id }),
    );
    expect(dispatchEscalation).not.toHaveBeenCalled();

    deps.now = () => 240_000;
    fixed = rec.sweepLeaderAcknowledgements(deps);

    expect(fixed).toBe(1);
    const updated = reg.getSession(child.id);
    expect(ack.readLeaderAckMeta(updated)).toMatchObject({
      state: "needs_attention", escalation: "unknown",
      escalatedTo: "manual-review",
    });
    expect(dispatchEscalation).not.toHaveBeenCalled();
    expect(reg.getMessages(child.id).some((message) => message.content.includes("Escalation requested for manual human review"))).toBe(true);
  });

  it("does not escalate after the exact queued report is consumed", async () => {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:parent-reminder-ack",
      prompt: "parent",
      employee: "software-delivery-lead",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child-reminder-ack",
      prompt: "child",
      employee: "engineer",
      parentSessionId: parent.id,
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "software-delivery-lead",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    const dispatchParentReminder = vi.fn(async () => {});
    const getConfig = () => ({
      gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
      engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
      connectors: {},
      logging: { file: true, stdout: true, level: "info" },
    } as any);

    expect(rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 120_000,
      dispatchParentReminder,
    })).toBe(0);
    const { queueParentReport, acknowledgeConsumedReports } = await import("../../sessions/report-queue.js");
    const item = reg.getQueueItem(queueParentReport(parent, "report", reg.getSession(child.id)).id!)!;
    reg.insertMessage(parent.id, "assistant", "I reviewed the report and am handling the follow-up now.");
    acknowledgeConsumedReports(item, reg.getSession(parent.id)!);

    expect(rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 240_000,
      dispatchParentReminder,
    })).toBe(0);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "acknowledged",
      contactAttemptCount: 2,
      acknowledgedBy: "software-delivery-lead",
    });
  });

  it("keeps the report pending after an unrelated no-op", async () => {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:parent-noop",
      prompt: "parent",
      employee: "software-delivery-lead",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child-noop",
      prompt: "child",
      employee: "execution-safety-reviewer",
      parentSessionId: parent.id,
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "software-delivery-lead",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    reg.insertMessage(parent.id, "assistant", "Ignoring this stale acknowledgement loop. Task is closed.");

    const dispatchEscalation = vi.fn(async () => {});
    const fixed = rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig: () => ({
        gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
        engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
        connectors: {},
        logging: { file: true, stdout: true, level: "info" },
      } as any),
      now: () => 120_000,
      dispatchEscalation,
    });

    expect(fixed).toBe(0);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "pending",
      contactAttemptCount: 2,
    });
    expect(dispatchEscalation).not.toHaveBeenCalled();
    expect(reg.getMessages(child.id).some((message) => message.content.includes("Leader acknowledgement timeout"))).toBe(false);
  });

  it("keeps an undelivered report pending despite a later assistant reply", async () => {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:parent-relay",
      prompt: "parent",
      employee: "research-lead",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child-relay",
      prompt: "child",
      employee: "researcher",
      parentSessionId: parent.id,
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "research-lead",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    // Ordinary relay: the leader just tells the user what the worker found —
    // no boilerplate "acknowledged" phrase, no explicit ack API call.
    reg.insertMessage(parent.id, "assistant", "The vampire squid fact came back from research: it lives in the midnight zone.");

    const dispatchEscalation = vi.fn(async () => {});
    const fixed = rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig: () => ({
        gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
        engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
        connectors: {},
        logging: { file: true, stdout: true, level: "info" },
      } as any),
      now: () => 120_000,
      dispatchEscalation,
    });

    expect(fixed).toBe(0);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "pending",
      contactAttemptCount: 2,
    });
    expect(dispatchEscalation).not.toHaveBeenCalled();
  });

  it("marks the leader ack acknowledged when the child receives a real follow-up", () => {
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child-ack",
      prompt: "child",
      employee: "assistant",
      parentSessionId: "parent-ack",
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: "parent-ack",
      leaderName: "boss",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });

    const changed = ack.acknowledgeLeaderAck(child.id, reg.getSession(child.id), {
      acknowledgedBy: "boss",
      now: new Date(30_000).toISOString(),
    });

    expect(changed).toBe(true);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "acknowledged",
      acknowledgedBy: "boss",
    });
  });

  it("suppresses a second escalation on the same session lineage instead of re-paging HR (repro: HR closing-ack loop)", async () => {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:parent-loop",
      prompt: "parent",
      employee: "coo",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: "web:child-loop",
      prompt: "child",
      employee: "scraping-lead",
      parentSessionId: parent.id,
    });

    const getConfig = () => ({
      gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
      engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
      connectors: {},
      logging: { file: true, stdout: true, level: "info" },
    } as any);

    // Round 1: worker reports, the reminder timeout fires, then the second
    // unanswered timeout escalates.
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "coo",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    const dispatchEscalation = vi.fn(async () => {});
    const reminderDeps = {
      emit: vi.fn(),
      getConfig,
      now: () => 120_000,
      dispatchEscalation,
    };
    let escalated = rec.sweepLeaderAcknowledgements(reminderDeps);
    expect(escalated).toBe(0);
    reminderDeps.now = () => 240_000;
    escalated = rec.sweepLeaderAcknowledgements(reminderDeps);
    expect(escalated).toBe(1);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "needs_attention", escalation: "unknown",
      escalationCount: 1,
    });

    // Round 2: HR sends a closing message into the worker session; the worker's
    // reply re-arms a fresh pending cycle via markLeaderAckPending (this is the
    // notifyParentSession path — simulated directly here since that's the exact
    // re-arm this reconciler must dedupe against).
    ack.markLeaderAckPending(reg.getSession(child.id)!, {
      leaderSessionId: parent.id,
      leaderName: "coo",
      reportKind: "result",
      now: new Date(250_000).toISOString(),
    });
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "pending",
      escalationCount: 1, // carried forward, not reset
    });

    escalated = rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 370_000,
      dispatchEscalation,
    });

    expect(escalated).toBe(0);
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "pending",
      contactAttemptCount: 2,
    });

    escalated = rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 490_000,
      dispatchEscalation,
    });

    // Must NOT repeat a manual-review escalation for the same session lineage.
    expect(escalated).toBe(0);
    expect(dispatchEscalation).not.toHaveBeenCalled();
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({
      state: "suppressed",
      escalation: "suppressed",
    });
  });
});

describe("manager delegation barrier interaction", () => {
  const getConfig = () => ({
    gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
    engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
    connectors: {},
    logging: { file: true, stdout: true, level: "info" },
  } as any);

  function buildBatch(label: string) {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: `web:parent-${label}`,
      prompt: "split this",
      employee: "engineering-manager",
    });
    const fast = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: `web:fast-${label}`,
      prompt: "slice one",
      employee: "riley",
      parentSessionId: parent.id,
    });
    const slow = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: `web:slow-${label}`,
      prompt: "slice two",
      employee: "quinn",
      parentSessionId: parent.id,
    });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          promptHash: `hash-${label}`,
          delegatedTo: ["riley", "quinn"],
          childSessionIds: [fast.id, slow.id],
          completedChildSessionIds: [fast.id],
          synthesisDispatched: false,
        },
      },
    });
    // The slow sibling is still working, so the batch barrier is holding.
    reg.updateSession(slow.id, { status: "running", transportMeta: { activeRunId: "run-slow" } });
    reg.updateSession(fast.id, { status: "idle", transportMeta: { latestRunId: "run-fast" } });
    ack.markLeaderAckPending(reg.getSession(fast.id)!, {
      leaderSessionId: parent.id,
      leaderName: "engineering-manager",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    return { parent, fast, slow };
  }

  it("does not wake the manager while an enforced delegation batch is still pending", () => {
    const { fast } = buildBatch("hold");
    const dispatchParentReminder = vi.fn(async () => {});
    const dispatchEscalation = vi.fn(async () => {});

    const escalated = rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 600_000,
      dispatchParentReminder,
      dispatchEscalation,
    });

    // The barrier — not an unresponsive leader — is withholding the ack, so the
    // timeout must not fire: waking the manager here would synthesize on partial
    // results and then synthesize a second time when the slow sibling lands.
    expect(escalated).toBe(0);
    expect(dispatchParentReminder).not.toHaveBeenCalled();
    expect(dispatchEscalation).not.toHaveBeenCalled();
    expect(ack.readLeaderAckMeta(reg.getSession(fast.id))).toMatchObject({
      state: "pending",
      contactAttemptCount: 1,
    });
  });

  it("resumes normal ack timeouts once the batch has settled", () => {
    const { parent, fast, slow } = buildBatch("settled");
    reg.updateSession(slow.id, { status: "idle" });
    reg.updateSession(parent.id, {
      transportMeta: {
        managerDelegationEnforcement: {
          promptHash: "hash-settled",
          delegatedTo: ["riley", "quinn"],
          childSessionIds: [fast.id, slow.id],
          completedChildSessionIds: [fast.id, slow.id],
          synthesisDispatched: false,
        },
      },
    });
    const dispatchParentReminder = vi.fn(async () => {});

    expect(rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 600_000,
      dispatchParentReminder,
    })).toBe(0);
    expect(dispatchParentReminder).toHaveBeenCalledOnce();
  });
});

describe("deferred callback interaction", () => {
  const getConfig = () => ({
    gateway: { port: 8888, host: "127.0.0.1", leaderAckTimeoutMs: 60_000 },
    engines: { default: "claude", claude: { bin: "claude", model: "opus" } },
    connectors: {},
    logging: { file: true, stdout: true, level: "info" },
  } as any);

  function armedChild(label: string) {
    const parent = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: `web:parent-${label}`,
      prompt: "parent",
      employee: "lead",
    });
    const child = reg.createSession({
      engine: "claude",
      source: "web",
      sourceRef: `web:child-${label}`,
      prompt: "child",
      employee: "worker",
      parentSessionId: parent.id,
    });
    ack.markLeaderAckPending(child, {
      leaderSessionId: parent.id,
      leaderName: "lead",
      reportKind: "result",
      now: new Date(0).toISOString(),
    });
    return { parent, child };
  }

  it("does not chase a leader for a callback still parked behind live background work", async () => {
    // A parked callback arms the ack so it has a recovery path, but the leader
    // has not been sent anything yet — chasing it here would escalate against
    // work that is still running.
    const bg = await import("../../sessions/background-activity-state.js");
    const { parent, child } = armedChild("bg-live");
    bg.setSessionBackgroundActivity(child.id, { activeStreams: 1, lastActivityAt: 0 });
    const dispatchParentReminder = vi.fn(async () => {});

    rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 600_000,
      dispatchParentReminder,
    });

    // This session must be untouched. (The sweep's return count covers every
    // session in the shared test DB, so assert on THIS child's state and on the
    // reminders actually sent for it rather than on the aggregate.)
    expect(dispatchParentReminder).not.toHaveBeenCalledWith(parent.id, expect.anything(), expect.anything(), expect.anything());
    expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({ state: "pending", contactAttemptCount: 1 });

    // Background work drains (or the gateway restarted, which empties the
    // process-local map) — the parked callback is now recoverable.
    bg.clearSessionBackgroundActivityForTest();
    rec.sweepLeaderAcknowledgements({
      emit: vi.fn(),
      getConfig,
      now: () => 700_000,
      dispatchParentReminder,
    });
    expect(dispatchParentReminder).toHaveBeenCalledWith(parent.id, expect.anything(), expect.anything(), expect.anything());
  });
});

it("surfaces an interrupted escalation without sending it twice", () => {
  const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:leader" });
  const child = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:worker", parentSessionId: parent.id });
  const start = new Date(0).toISOString();
  ack.markLeaderAckPending(child, { leaderSessionId: parent.id, leaderName: "coo", reportKind: "result", now: start });
  ack.beginLeaderEscalation(child.id, reg.getSession(child.id), { escalatedTo: "hr-manager", now: start });
  const deps = { emit: vi.fn(), getConfig: () => ({ gateway: { leaderAckTimeoutMs: 60_000 } } as any),
    dispatchEscalation: vi.fn(), now: () => 120_000 };
  rec.sweepLeaderAcknowledgements(deps);
  rec.sweepLeaderAcknowledgements(deps);
  expect(ack.readLeaderAckMeta(reg.getSession(child.id))).toMatchObject({ state: "needs_attention", escalation: "unknown" });
  expect(deps.dispatchEscalation).not.toHaveBeenCalled();
});

it("withdraws a queued reminder when the matching report is consumed first", async () => {
  const { queueParentReport, acknowledgeConsumedReports } = await import("../../sessions/report-queue.js");
  const parent = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:delayed-parent" });
  const child = reg.createSession({ engine: "claude", source: "web", sourceRef: "web:child", parentSessionId: parent.id });
  ack.markLeaderAckPending(child, { reportKind: "result" });
  const report = queueParentReport(parent, "report", reg.getSession(child.id)).id!;
  const reminder = queueParentReport(parent, "reminder", reg.getSession(child.id), true).id!;
  const follower = reg.enqueueQueueItem(parent.id, parent.sessionKey, "next task");
  acknowledgeConsumedReports(reg.getQueueItem(report)!, parent);
  expect(ack.readLeaderAckMeta(reg.getSession(child.id))?.consumedBy).toBe(report);
  expect(reg.getQueueItem(reminder)?.status).toBe("cancelled");
  expect(reg.getQueueItem(follower)?.status).toBe("pending");
});
