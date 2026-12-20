import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityEngine } from "../antigravity.js";
import { ANTIGRAVITY_BRAIN_DIR, fullTranscriptPathFor, transcriptPathFor } from "../antigravity-protocol.js";
import { PtyLifecycleManager } from "../pty-lifecycle.js";
import { spawnPty } from "../pty-stream.js";

// Keep both workspace trust and the real transcript tailer in a disposable home.
const sandbox = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  sandbox.home = mkdtempSync(join(os.tmpdir(), "agy-turns-"));
  const homedir = () => sandbox.home;
  return { ...os, homedir, default: { ...os, homedir } };
});
vi.mock("../pty-stream.js", async (original) => ({
  ...await original<typeof import("../pty-stream.js")>(), spawnPty: vi.fn(),
}));

function fakePty() {
  const exits: Array<() => void> = [];
  return {
    pid: 1234, write: vi.fn(), kill: vi.fn(),
    onData: () => ({ dispose: vi.fn() }),
    onExit: (cb: () => void) => exits.push(cb),
    exit: () => exits.forEach(cb => cb()),
  };
}

const input = (text: string) => ({
  source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>`,
});
const answer = (content: string) => ({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content });
const tool = (status: string) => ({ source: "MODEL", type: "RUN_COMMAND", status });

function append(id: string, ...rows: object[]) {
  const file = transcriptPathFor(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
}

describe("Antigravity turns", () => {
  let engine: AntigravityEngine;
  let lifecycle: PtyLifecycleManager;
  let procs: ReturnType<typeof fakePty>[];
  const sessionId = "session";
  const onStream = vi.fn();
  const opts = { sessionId, prompt: "hi", cwd: sandbox.home, onStream };
  const resume = { ...opts, resumeSessionId: "known" };
  const warm = (engineSessionId?: string) => engine.ensureIdleSpawn(sessionId, { cwd: sandbox.home, engineSessionId });
  const streamed = (content: string) => vi.waitFor(() =>
    expect(onStream).toHaveBeenCalledWith({ type: "text", content }), { interval: 10 });

  beforeEach(() => {
    expect(ANTIGRAVITY_BRAIN_DIR).toBe(path.join(sandbox.home, ".gemini", "antigravity-cli", "brain"));
    vi.useFakeTimers();
    onStream.mockClear();
    procs = [];
    vi.mocked(spawnPty).mockImplementation(() => {
      const proc = fakePty();
      procs.push(proc);
      return proc as unknown as ReturnType<typeof spawnPty>;
    });
    lifecycle = new PtyLifecycleManager({ maxLivePtys: 3 });
    engine = new AntigravityEngine(lifecycle);
  });
  afterEach(() => {
    engine.killAll();
    lifecycle.dispose();
    vi.useRealTimers();
    fs.rmSync(path.join(sandbox.home, ".gemini"), { recursive: true, force: true });
  });
  afterAll(() => fs.rmSync(sandbox.home, { recursive: true, force: true }));

  it("REL-CUT-001 discards a candidate through a slow tool and requires a fresh answer", async () => {
    append("known", input("history"));
    warm("known");
    const run = engine.run(resume);
    append("known", answer("early"));
    await streamed("early");
    append("known", tool("RUNNING"));
    await vi.waitFor(() => expect(onStream).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_use" })));
    vi.advanceTimersByTime(7000);
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    append("known", answer("still running"));
    await streamed("still running");
    vi.advanceTimersByTime(1500);
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    append("known", tool("DONE"));
    await vi.waitFor(() => expect(onStream).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_result" })));
    vi.advanceTimersByTime(7000);
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    append("known", answer("fresh"));
    await streamed("fresh");
    vi.advanceTimersByTime(1200);
    expect(await run).toMatchObject({ result: "fresh", sessionId: "known" });
  });

  it("REL-CUT-001 cancels the candidate even for a content-free progress row", async () => {
    append("known", input("history"));
    warm("known");
    const run = engine.run(resume);
    append("known", answer("early"), { ...answer(""), status: "IN_PROGRESS" });
    await streamed("early");
    vi.advanceTimersByTime(7000);
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    append("known", answer("final"));
    await streamed("final");
    vi.advanceTimersByTime(1200);
    expect((await run).result).toBe("final");
  });

  it("REL-CUT-001 keeps display-only planner calls from blocking a later answer", async () => {
    append("known", input("history"));
    warm("known");
    const run = engine.run(resume);
    append("known", answer("early"), { ...answer("checking"), tool_calls: [{ name: "read" }] });
    await streamed("checking");
    vi.advanceTimersByTime(7000);
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    append("known", answer("done"));
    await streamed("done");
    vi.advanceTimersByTime(1200);
    expect((await run).result).toBe("done");
  });

  it("REL-CUT-002 interrupts immediately on exit of the reused terminal", async () => {
    warm("known");
    const run = engine.run(resume);
    expect(procs[0].write).toHaveBeenCalledOnce();
    procs[0].exit();
    expect(engine.isTurnRunning(sessionId)).toBe(false);
    expect(await run).toMatchObject({ sessionId: "known", error: "Interrupted: agy process exited" });
  });

  it("REL-CUT-002 ignores a replaced terminal's late exit and resumes from EOF", async () => {
    append("known", answer("history"));
    warm("old");
    warm("known");
    const run = engine.run(resume);
    procs[0].exit();
    expect(engine.isTurnRunning(sessionId)).toBe(true);
    expect(engine.hasWarmPty(sessionId)).toBe(true);
    append("known", answer("only"));
    await streamed("only");
    expect(onStream).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1200);
    expect((await run).result).toBe("only");
  });

  it("REL-CUT-002 stops a pending cold paste on exit", async () => {
    const run = engine.run(opts);
    procs[0].exit();
    expect((await run).error).toMatch(/^Interrupted/);
    vi.advanceTimersByTime(13000);
    expect(procs[0].write).not.toHaveBeenCalled();
  });

  it("REL-CUT-003 ignores pre-submit and unrelated conversations, then matches the entire paste", async () => {
    const run = engine.run({ ...opts, systemPrompt: "rules", attachments: ["a.txt"] });
    const payload = "rules\n\n---\n\nhi\n\nAttached files:\n- a.txt";
    append("before", input(payload), answer("stale"));
    vi.advanceTimersByTime(13000);
    expect(procs[0].write).toHaveBeenCalledWith(`\x1b[200~${payload}\x1b[201~\r`);
    append("other", input("hi"), answer("wrong"));
    vi.advanceTimersByTime(500);
    append("right", input(payload), answer("mine"));
    await streamed("mine");
    expect(onStream).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1200);
    expect(await run).toMatchObject({ sessionId: "right", result: "mine" });
  });

  it.each([true, false])("REL-CUT-003 matches the entire long prompt (truncated stream = %s)", async (truncated) => {
    warm();
    const prompt = "x".repeat(70000);
    const run = engine.run({ ...opts, prompt });
    for (const id of ["right", "other"]) {
      const header = input(id === "right" ? prompt : prompt + "!");
      append(id, truncated ? { ...header, content: "<USER_REQUEST>\n<truncated>" } : header, answer(id));
      if (truncated) fs.writeFileSync(fullTranscriptPathFor(id), JSON.stringify(header) + "\n");
    }
    await streamed("right");
    vi.advanceTimersByTime(1200);
    expect((await run).sessionId).toBe("right");
  });

  it("REL-CUT-003 waits for a second header and refuses duplicate matches without publishing", async () => {
    warm();
    const run = engine.run(opts);
    append("one", input("hi"), answer("one"));
    append("two");
    vi.advanceTimersByTime(500);
    append("two", input("hi"), answer("two"));
    vi.advanceTimersByTime(31000);
    expect(engine.isTurnRunning(sessionId)).toBe(false);
    expect((await run).error).toMatch(/ambiguous/);
    expect(onStream).not.toHaveBeenCalled();
    expect(engine.hasWarmPty(sessionId)).toBe(false);
  });

  it("REL-CUT-003 never publishes an unrelated answer while waiting for a match", async () => {
    warm();
    const run = engine.run(opts);
    append("other", input("hi there"), answer("hi"));
    vi.advanceTimersByTime(31000);
    expect(engine.isTurnRunning(sessionId)).toBe(false);
    expect(await run).toMatchObject({ sessionId: "", error: expect.stringMatching(/no unique matching/) });
    expect(onStream).not.toHaveBeenCalled();
    expect(engine.hasWarmPty(sessionId)).toBe(false);
  });

  it("REL-CUT-003 rejects an identical concurrent paste before sending it", async () => {
    warm();
    engine.ensureIdleSpawn("second", { cwd: sandbox.home });
    const first = engine.run(opts);
    const second = await engine.run({ ...opts, sessionId: "second" });
    expect(second.error).toMatch(/ambiguous/);
    expect(procs[1].write).not.toHaveBeenCalled();
    append("first", input("hi"), answer("first reply"));
    await streamed("first reply");
    vi.advanceTimersByTime(1200);
    expect((await first).sessionId).toBe("first");
  });

  it("REL-CUT-003 refuses to paste without a reliable baseline", async () => {
    warm();
    fs.writeFileSync(ANTIGRAVITY_BRAIN_DIR, "not a directory");
    expect((await engine.run(opts)).error).toMatch(/cannot list/);
    expect(procs[0].write).not.toHaveBeenCalled();
    expect(engine.hasWarmPty(sessionId)).toBe(false);
  });

  it("REL-CUT-003 clears pending discovery when a terminal write fails", async () => {
    warm();
    procs[0].write.mockImplementationOnce(() => { throw new Error("closed"); });
    expect((await engine.run(opts)).error).toMatch(/failed to submit/);
    expect(engine.isAlive(sessionId)).toBe(false);
  });
});
