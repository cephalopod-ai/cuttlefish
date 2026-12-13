import { describe, expect, it, vi } from "vitest";
import { withStaticTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";
import type {
  Connector,
  Engine,
  IncomingMessage,
  Target,
} from "../../shared/types.js";

withStaticTempCuttlefishHome("cuttlefish-manager-meta-race-");

vi.mock("../../shared/resolve-bin.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/resolve-bin.js")>(),
  isInstalled: () => true,
}));

const reg = await import("../registry.js");
const { SessionManager } = await import("../manager.js");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("SessionManager transport metadata concurrency", () => {
  it.each(["off", "on"])("preserves an interleaved writer and screened prompt with context manager %s", async mode => {
    reg.initDb();
    const session = reg.createSession({
      engine: "ollama",
      source: "slack",
      sourceRef: "race-source",
      sessionKey: "race-session-" + mode,
      transportMeta: { existing: "kept" },
    });

    const { buildOllamaPrompt } = await import("../../engines/ollama.js");
    let delivered = "";
    const engine: Engine = {
      name: "ollama",
      async run(turn) {
        delivered = buildOllamaPrompt(turn, turn.historyMessages ?? reg.getMessages(session.id));
        return { sessionId: "engine-session", result: "done" };
      },
    };
    const connector = {
      name: "fixture",
      getCapabilities: () => ({
        threading: false,
        messageEdits: false,
        reactions: false,
        attachments: false,
      }),
      replyMessage: vi.fn().mockResolvedValue(undefined),
    } as unknown as Connector;
    const manager = new SessionManager({
      gateway: { port: 8888, host: "127.0.0.1" },
      engines: { default: "ollama", ollama: { model: "local" } },
      connectors: {},
      mcp: {},
      context: { managerMode: mode },
    } as any, new Map([[engine.name, engine]]));

    const gateEntered = deferred();
    const releaseGate = deferred();
    manager.setUntrustedContentGate(async () => {
      gateEntered.resolve();
      await releaseGate.promise;
      return {
        action: "allow",
        prompt: "screened prompt",
        screening: {
          source: "connector_message",
          verdict: "benign",
          action: "allow",
          screener: "fixture",
          summary: "allowed",
          suspiciousSpans: [],
          sanitizedText: null,
          occurredAt: "2026-07-16T00:00:00.000Z",
        },
      };
    });

    const message: IncomingMessage = {
      connector: "fixture",
      source: "slack",
      sessionKey: session.sessionKey,
      replyContext: {},
      channel: "channel",
      user: "user",
      userId: "user-id",
      text: "external text",
      attachments: [],
      raw: null,
      transportMeta: { incoming: "kept" },
    };
    const target: Target = { channel: "channel" };

    const run = (manager as unknown as {
      runSession: (
        current: typeof session,
        incoming: IncomingMessage,
        attachments: string[],
        replyConnector: Connector,
        replyTarget: Target,
      ) => Promise<void>;
    }).runSession(session, message, [], connector, target);

    await gateEntered.promise;
    reg.patchSessionTransportMeta(session.id, { concurrent: "kept" });
    releaseGate.resolve();
    await run;

    expect(delivered).toContain("screened prompt");
    expect(delivered).not.toContain("external text");
    expect(reg.getSession(session.id)?.transportMeta).toMatchObject({
      existing: "kept",
      incoming: "kept",
      concurrent: "kept",
      latestUntrustedContentScreening: {
        verdict: "benign",
        action: "allow",
      },
    });
  });

  it("clears a dead engine session without deleting an interleaved metadata write", async () => {
    const session = reg.createSession({
      engine: "fixture",
      source: "web",
      sourceRef: "dead-race-source",
      sessionKey: "dead-race-session",
      transportMeta: {
        engineSessions: { fixture: "stale-engine-session" },
        engineOverride: "fixture",
        existing: "kept",
      },
    });
    reg.updateSession(session.id, { engineSessionId: "stale-engine-session" });

    const engineEntered = deferred();
    const releaseEngine = deferred();
    const engine: Engine = {
      name: "fixture",
      run: vi.fn().mockImplementation(async () => {
        engineEntered.resolve();
        await releaseEngine.promise;
        return {
          sessionId: "stale-engine-session",
          result: "",
          error: "session not found",
          cost: 0,
          numTurns: 0,
        };
      }),
    };
    const connector = {
      name: "fixture",
      getCapabilities: () => ({
        threading: false,
        messageEdits: false,
        reactions: false,
        attachments: false,
      }),
      replyMessage: vi.fn().mockResolvedValue(undefined),
    } as unknown as Connector;
    const manager = new SessionManager({
      gateway: { port: 8888, host: "127.0.0.1" },
      engines: { default: "fixture" },
      connectors: {},
      mcp: {},
      contextManager: { mode: "off" },
    } as any, new Map([[engine.name, engine]]));
    const message: IncomingMessage = {
      connector: "fixture",
      source: "web",
      sessionKey: session.sessionKey,
      replyContext: {},
      channel: "channel",
      user: "user",
      userId: "user-id",
      text: "resume",
      attachments: [],
      raw: null,
    };

    const run = (manager as unknown as {
      runSession: (
        current: typeof session,
        incoming: IncomingMessage,
        attachments: string[],
        replyConnector: Connector,
        replyTarget: Target,
      ) => Promise<void>;
    }).runSession(session, message, [], connector, { channel: "channel" });

    await engineEntered.promise;
    reg.patchSessionTransportMeta(session.id, { concurrent: "kept" });
    releaseEngine.resolve();
    await run;

    const updated = reg.getSession(session.id);
    expect(updated?.engineSessionId).toBeNull();
    expect(updated?.transportMeta).toMatchObject({
      existing: "kept",
      concurrent: "kept",
    });
    expect(updated?.transportMeta).not.toHaveProperty("engineSessions");
    expect(updated?.transportMeta).not.toHaveProperty("engineOverride");
  });
});

it.each(["waiting", "paused"])("refuses a %s connector turn without replacing the active reply route", async state => {
  const { SessionDispatcher } = await import("../session-dispatcher.js");
  const { SessionQueue } = await import("../queue.js");
  const key = "decline-" + state;
  const session = reg.createSession({ engine: "fixture", source: "slack", sourceRef: key,
    sessionKey: key, replyContext: { thread: "original" }, messageId: "old", model: "current" });
  const queue = new SessionQueue();
  if (state === "paused") queue.pauseQueue(key);
  else reg.updateSession(session.id, { status: "waiting", lastError: "Human decision pending" });
  const runTurn = vi.fn();
  const dispatcher = new SessionDispatcher({ queue, runTurn, config: { engines: { default: "fixture" } } as any });
  const replyMessage = vi.fn();
  try {
    await dispatcher.route({
      source: "slack", connector: "fixture", sessionKey: key, replyContext: { thread: "new" },
      messageId: "new", text: "follow up", channel: "test", user: "test", userId: "test",
      attachments: [], raw: null,
    }, { reconstructTarget: () => ({}), replyMessage } as unknown as Connector, { model: "alternate" });
    expect(replyMessage).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("resend"));
    expect(runTurn).not.toHaveBeenCalled();
    expect(reg.getSession(session.id)).toMatchObject({ messageId: "old", replyContext: { thread: "original" }, model: "current" });
  } finally {
    if (state === "paused") queue.resumeQueue(key);
  }
});
