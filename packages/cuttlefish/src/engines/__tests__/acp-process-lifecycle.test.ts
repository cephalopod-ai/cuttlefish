import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HermesAcpEngine } from "../hermes-acp.js";
import { HermesRpc } from "../hermes-jsonrpc.js";
import { VibeAcpEngine } from "../vibe-acp.js";

interface FakeProc { alive: boolean; loaded: string[]; killed: number }

/** ACP host that answers the handshake. A prompt of "hang" never finishes. */
function fakeHost(procs: FakeProc[]) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const rpc = new HermesRpc(toServer, fromServer);
  const proc: FakeProc = { alive: true, loaded: [], killed: 0 };
  procs.push(proc);
  let exited = () => {};
  toServer.on("data", (bytes: Buffer) => {
    for (const line of bytes.toString().split("\n").filter(Boolean)) {
      const msg = JSON.parse(line) as { id: number; method: string; params?: { sessionId?: string; prompt?: unknown } };
      if (msg.method === "session/prompt" && JSON.stringify(msg.params?.prompt).includes("hang")) continue;
      if (msg.method === "session/load") proc.loaded.push(msg.params!.sessionId!);
      const result = msg.method === "session/new" ? { sessionId: "S1" } : msg.method === "session/prompt" ? { stopReason: "end_turn" } : {};
      fromServer.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
    }
  });
  return {
    rpc,
    killProc: () => { proc.alive = false; proc.killed += 1; queueMicrotask(() => exited()); },
    isAliveProc: () => proc.alive,
    onExit: (cb: () => void) => { exited = cb; },
    onError: () => {},
  };
}

const engines = [
  ["hermes", (procs: FakeProc[], idleMs?: number) => new (class extends HermesAcpEngine {
    protected idleProcessMs = idleMs ?? 60_000;
    protected spawnProc() { return fakeHost(procs); }
  })()],
  ["vibe", (procs: FakeProc[], idleMs?: number) => new (class extends VibeAcpEngine {
    protected idleProcessMs = idleMs ?? 60_000;
    protected spawnProc() { return fakeHost(procs); }
  })()],
] as const;

describe.each(engines)("%s ACP process lifecycle", (_name, create) => {
  afterEach(() => { vi.useRealTimers(); });

  it("reports the caller's reason when a turn is interrupted", async () => {
    const engine = create([]);
    const turn = engine.run({ prompt: "hang", cwd: "/tmp", sessionId: "c1" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    engine.kill("c1", "Interrupted: engine switched");
    expect((await turn).error).toBe("Interrupted: engine switched");
  });

  it("ends an idle process and resumes the conversation in a new one", async () => {
    vi.useFakeTimers();
    const procs: FakeProc[] = [];
    const engine = create(procs, 1_000);
    const first = await engine.run({ prompt: "hi", cwd: "/tmp", sessionId: "c1" });
    expect(engine.isAlive("c1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(procs[0]).toMatchObject({ alive: false, killed: 1 });
    expect(engine.isAlive("c1")).toBe(false);

    const second = await engine.run({ prompt: "again", cwd: "/tmp", sessionId: "c1", resumeSessionId: first.sessionId });
    expect(second).toMatchObject({ sessionId: "S1", error: undefined });
    expect(procs[1]?.loaded).toEqual(["S1"]);
    engine.killAll();
  });

  it("never ends a process while its turn is running", async () => {
    vi.useFakeTimers();
    const procs: FakeProc[] = [];
    const engine = create(procs, 1_000);
    await engine.run({ prompt: "hi", cwd: "/tmp", sessionId: "c1" });
    const turn = engine.run({ prompt: "hang", cwd: "/tmp", sessionId: "c1" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(procs[0]?.alive).toBe(true);
    engine.kill("c1", "Interrupted");
    await turn;
  });
});

describe("HermesRpc", () => {
  it("rejects pending requests instead of raising an unhandled stream error", async () => {
    const stdin = new PassThrough();
    const rpc = new HermesRpc(stdin, new PassThrough());
    const pending = rpc.request("initialize");
    stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(pending).rejects.toThrow("write EPIPE");
  });
});
