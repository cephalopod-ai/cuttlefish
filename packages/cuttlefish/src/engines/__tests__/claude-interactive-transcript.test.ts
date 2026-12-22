import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { computeInteractiveTurnStats, computeInteractiveTurnStatsSinceAnchor } from "../claude-interactive-transcript.js";

/** Append one assistant usage line to a transcript, mirroring how the Claude
 *  interactive .jsonl grows: every turn appends more lines to the SAME
 *  session-long file, so usage read from it is cumulative for the whole
 *  session, not just the newest turn. */
function appendAssistantUsage(file: string, usage: { input_tokens: number; output_tokens: number }): void {
  const line = JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage },
  });
  fs.appendFileSync(file, line + "\n");
}

describe("computeInteractiveTurnStats — cumulative totals for the whole transcript", () => {
  it("sums cost/turns across every assistant line, not just the newest one", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });

    const stats = computeInteractiveTurnStats(file, "sonnet");
    expect(stats?.cost?.turns).toBe(2);
    expect(stats?.cost?.cost).toBeCloseTo(6, 5); // 2 * ($3/M input tokens)
  });

  it("prices the bare `opus` alias as the current Opus tier, not the unknown-model default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-alias-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });

    // The shipped setup template registers `opus` as a literal registry id, so
    // the session's model reaches the price table unexpanded. Falling through
    // to DEFAULT_PRICE would report $15 for this turn instead of $5.
    expect(computeInteractiveTurnStats(file, "opus")?.cost?.cost).toBeCloseTo(5, 5);
    expect(computeInteractiveTurnStats(file, "sonnet")?.cost?.cost).toBeCloseTo(3, 5);
    expect(computeInteractiveTurnStats(file, "haiku")?.cost?.cost).toBeCloseTo(1, 5);
    expect(computeInteractiveTurnStats(file, "fable")?.cost?.cost).toBeCloseTo(10, 5);
  });

  it("prices Opus 5.5 at its own rate, not the unknown-model default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-opus55-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 1_000_000 });

    // $4/M in + $20/M out. DEFAULT_PRICE would report $90 and trip cost caps early.
    expect(computeInteractiveTurnStats(file, "claude-opus-5-5")?.cost?.cost).toBeCloseTo(24, 5);
  });
});

describe("computeInteractiveTurnStatsSinceAnchor — per-turn delta, not session-cumulative total", () => {
  it("reports only the new turn's cost/turns across consecutive turns, not the running total", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-anchor-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");

    // Turn 1: first usage line lands in the transcript.
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });
    const turn1 = computeInteractiveTurnStatsSinceAnchor(file, "sonnet", undefined);
    expect(turn1?.cost).toEqual({ cost: 3, turns: 1 });
    expect(turn1?.cumulative).toEqual({ cost: 3, turns: 1 });

    // Turn 2: more usage is appended to the SAME (session-cumulative) transcript.
    // Without anchoring, computeInteractiveTurnStats would now read cost:6, turns:2
    // for the whole file — the bug this guards against is reporting that running
    // total as if it were turn 2's own cost.
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });
    const turn2 = computeInteractiveTurnStatsSinceAnchor(file, "sonnet", turn1?.cumulative);
    expect(turn2?.cost).toEqual({ cost: 3, turns: 1 }); // delta only, not the cumulative 6/2
    expect(turn2?.cumulative).toEqual({ cost: 6, turns: 2 });

    // Turn 3: a bigger turn, anchored off turn 2's cumulative snapshot.
    appendAssistantUsage(file, { input_tokens: 2_000_000, output_tokens: 0 });
    const turn3 = computeInteractiveTurnStatsSinceAnchor(file, "sonnet", turn2?.cumulative);
    expect(turn3?.cost).toEqual({ cost: 6, turns: 1 });
    expect(turn3?.cumulative).toEqual({ cost: 12, turns: 3 });
  });

  it("treats a missing anchor (first turn / unknown session) as a 0 baseline, so the delta equals the raw cumulative total", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-anchor-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 1_000_000 });

    const stats = computeInteractiveTurnStatsSinceAnchor(file, "sonnet", undefined);
    expect(stats?.cost).toEqual({ cost: 18, turns: 1 }); // $3 in + $15 out
  });

  it("clamps to 0 instead of going negative when the anchor is stale/ahead of the transcript", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-anchor-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 0 });

    const stats = computeInteractiveTurnStatsSinceAnchor(file, "sonnet", { cost: 999, turns: 999 });
    expect(stats?.cost).toEqual({ cost: 0, turns: 0 });
  });

  it("returns null for a missing transcript file", () => {
    expect(computeInteractiveTurnStatsSinceAnchor("/nonexistent/path.jsonl", "sonnet", undefined)).toBeNull();
  });

  it("prices Fable 5.2, Sonnet 5.5 and Haiku 5.5 at their own rates, and retired models at the default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-stats-current-"));
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, "");
    appendAssistantUsage(file, { input_tokens: 1_000_000, output_tokens: 1_000_000 });

    expect(computeInteractiveTurnStats(file, "claude-fable-5-2")?.cost?.cost).toBeCloseTo(48, 5); // $8 + $40
    expect(computeInteractiveTurnStats(file, "claude-sonnet-5-5")?.cost?.cost).toBeCloseTo(12, 5); // $2 + $10
    expect(computeInteractiveTurnStats(file, "claude-haiku-5-5")?.cost?.cost).toBeCloseTo(0.6, 5); // $0.10 + $0.50
    // A retired id has no row, so the conservative default applies.
    expect(computeInteractiveTurnStats(file, "claude-opus-4-8")?.cost?.cost).toBeCloseTo(90, 5);
  });
});
