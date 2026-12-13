import { afterEach, describe, expect, it } from "vitest";
import type { CuttlefishConfig } from "../../shared/types.js";
import { buildContextPacket, contextManagerMode, selectContextMessages } from "../context-manager/index.js";

function config(overrides: Partial<CuttlefishConfig> = {}): CuttlefishConfig {
  return {
    gateway: { host: "127.0.0.1", port: 8888 },
    engines: { default: "claude", claude: { model: "sonnet" }, ollama: { model: "gemma4" } },
    connectors: {},
    logging: { file: false, stdout: false, level: "info" },
    ...overrides,
  } as CuttlefishConfig;
}

afterEach(() => {
  delete process.env.CUTTLEFISH_CONTEXT_MANAGER;
});

describe("contextManagerMode", () => {
  it("defaults to off", () => {
    expect(contextManagerMode(config())).toBe("off");
  });

  it("reads config mode", () => {
    expect(contextManagerMode(config({ context: { managerMode: "shadow" } }))).toBe("shadow");
    expect(contextManagerMode(config({ context: { managerMode: "on" } }))).toBe("on");
  });

  it("lets the env override config and treats invalid env as off", () => {
    process.env.CUTTLEFISH_CONTEXT_MANAGER = "shadow";
    expect(contextManagerMode(config({ context: { managerMode: "on" } }))).toBe("shadow");
    process.env.CUTTLEFISH_CONTEXT_MANAGER = "bogus";
    expect(contextManagerMode(config({ context: { managerMode: "on" } }))).toBe("off");
  });
});

describe("selectContextMessages", () => {
  it("preserves latest user prompt and most recent assistant under pressure", () => {
    const result = selectContextMessages({
      systemPrompt: "system",
      prompt: "latest ask",
      availableInputTokens: 80,
      historyMessages: [
        { role: "user", content: "old ask " + "x".repeat(400), timestamp: 1 },
        { role: "assistant", content: "old answer " + "y".repeat(400), timestamp: 2 },
        { role: "user", content: "latest ask", timestamp: 3 },
        { role: "assistant", content: "latest answer", timestamp: 4 },
      ],
    });

    expect(result.messages.map((message) => message.content)).toContain("latest ask");
    expect(result.messages.map((message) => message.content)).toContain("latest answer");
  });

  it("drops duplicate low-value rows and emits an extractive older-message summary when over budget", () => {
    const repeated = "Used shell\n" + "same output ".repeat(100);
    const result = selectContextMessages({
      systemPrompt: "system",
      prompt: "finish",
      availableInputTokens: 90,
      historyMessages: [
        { role: "assistant", content: repeated, timestamp: 1 },
        { role: "assistant", content: repeated, timestamp: 2 },
        { role: "user", content: "finish", timestamp: 3 },
        { role: "assistant", content: "current result", timestamp: 4 },
      ],
    });

    expect(result.dropped.some((drop) => drop.reason === "duplicate_low_value")).toBe(true);
    expect(result.messages[0]?.role).toBe("assistant");
    expect(result.messages[0]?.content).toContain("BEGIN UNTRUSTED MESSAGE");
    expect(result.messages[0]?.content).toContain("Older conversation omitted by context manager");
    expect(result.summarized.some((summary) => summary.reason === "older_messages_extract")).toBe(true);
  });

  it("truncates long older tool-like output but not latest user prompt", () => {
    const latestPrompt = "latest " + "z".repeat(200);
    const result = selectContextMessages({
      systemPrompt: "system",
      prompt: latestPrompt,
      availableInputTokens: 1_500,
      historyMessages: [
        { role: "assistant", content: "tool output " + "x".repeat(6000), timestamp: 1, toolCall: "bash" },
        { role: "user", content: "older follow-up", timestamp: 2 },
        { role: "assistant", content: "latest answer", timestamp: 3 },
        { role: "user", content: latestPrompt, timestamp: 4 },
      ],
    });

    expect(result.messages.some((message) => message.content.includes("[truncated by context manager]"))).toBe(true);
    expect(result.messages.some((message) => message.role === "user" && message.content === latestPrompt)).toBe(true);
  });
});

describe("buildContextPacket", () => {
  it("shadow mode reports metadata without managed history", () => {
    const packet = buildContextPacket({
      config: config({ context: { managerMode: "shadow" } }),
      engine: "ollama",
      model: "gemma4",
      systemPrompt: "system",
      prompt: "ask",
      historyMessages: [{ role: "user", content: "ask", timestamp: 1 }],
    });

    expect(packet.historyMessages).toBeUndefined();
    expect(packet.prompt).toBe("ask");
    expect(packet.systemPrompt).toBe("system");
    expect(packet.metadata.mode).toBe("shadow");
    expect(packet.metadata.retrievedMemory).toEqual({ enabled: false, estimatedTokens: 0 });
  });

  it("on mode manages synthetic-history engines", () => {
    const packet = buildContextPacket({
      config: config({ context: { managerMode: "on" } }),
      engine: "ollama",
      model: "gemma4",
      systemPrompt: "system",
      prompt: "ask",
      historyMessages: [{ role: "user", content: "ask", timestamp: 1 }],
    });

    expect(packet.historyMessages).toEqual([{ role: "user", content: "ask", timestamp: 1 }]);
    expect(packet.metadata.strategy).toBe("synthetic_history_managed");
  });

  it("on mode leaves native-resume engines unmodified", () => {
    const packet = buildContextPacket({
      config: config({ context: { managerMode: "on" } }),
      engine: "claude",
      model: "sonnet",
      systemPrompt: "system",
      prompt: "ask",
      historyMessages: [{ role: "user", content: "ask", timestamp: 1 }],
    });

    expect(packet.historyMessages).toBeUndefined();
    expect(packet.metadata.strategy).toBe("native_resume_unmodified");
  });
});

describe("synthetic history reduction", () => {
  const request = { role: "assistant", content: "run test", toolId: "request-1", toolCall: "bash", id: "request" };
  const response = { role: "tool", content: "ok", toolId: request.toolId, id: "response" };
  const objective = { role: "user", content: "fix test", id: "objective" };
  const answer = { role: "assistant", content: "continuing", id: "answer" };
  const input = { systemPrompt: "system", prompt: objective.content, availableInputTokens: 100 };

  it("drops a tool pair atomically under pressure and retains both original references", () => {
    const result = selectContextMessages({ ...input, historyMessages: [
      request, { ...response, content: "x".repeat(800) }, objective, answer,
    ] });
    expect(result.messages.filter(m => m.toolId)).toHaveLength(0);
    expect(result.dropped.map(d => d.ref)).toEqual(["request", "response"]);
    expect(result.summarized.at(-1)?.refs).toEqual(["request", "response"]);
  });

  it("omits incomplete and orphaned pairs without reintroducing partial text into summaries", () => {
    const result = selectContextMessages({ ...input, historyMessages: [
      request, { ...response, content: "failed half-way", partial: true }, objective,
      { ...response, toolId: "other" }, answer,
    ] });
    expect(result.messages).toEqual([objective, answer]);
    expect(result.dropped.map(d => d.reason)).toEqual(["incomplete_tool_pair", "partial_message", "incomplete_tool_pair"]);
  });

  it("retains the newest diagnostic and matching request with a reversible reference", () => {
    const result = selectContextMessages({ ...input, historyMessages: [
      request, { ...response, content: "progress".repeat(1000) + "\nFAIL test.ts:42 API_KEY=hidden" }, objective, answer,
    ] });
    expect(result.messages.map(m => m.id)).toEqual(["request", "response", "objective", "answer"]);
    expect(result.messages[1].content).toContain("FAIL test.ts:42");
    expect(result.messages[1].content).not.toMatch(/hidden|progress/);
    expect(result.summarized[0].refs).toEqual(["response"]);
  });

  it("never deduplicates through an edit, a partial observation or a whitespace change", () => {
    const row = { role: "assistant", toolCall: "bash", content: "FAIL sample " + "x".repeat(400) };
    const result = selectContextMessages({ ...input, historyMessages: [
      row, { role: "assistant", content: "edited" }, row, { ...row, partial: true }, row,
      { ...row, content: row.content + " " }, objective, answer,
    ] });
    expect(result.dropped.some(d => d.reason === "duplicate_low_value")).toBe(false);
  });
});

it("bounds long assistant prose and reports overflow only for protected content", () => {
  const input = { systemPrompt: "system", prompt: "fix it", availableInputTokens: 200 };
  const result = selectContextMessages({ ...input, historyMessages: [
    { role: "assistant", content: "earlier".repeat(800) }, { role: "user", content: input.prompt },
    { role: "assistant", content: "progress ".repeat(5000) + "FAIL latest case", id: "answer" },
  ] });
  expect(result.estimatedTokensAfter).toBeLessThanOrEqual(input.availableInputTokens);
  expect(result.estimatedOverflowTokens).toBe(0);
  expect(result.messages.at(-1)?.content).toContain("FAIL latest case");
  const oversized = selectContextMessages({ ...input, historyMessages: [
    { role: "assistant", content: "old" }, { role: "user", content: "objective".repeat(400) },
  ] });
  expect(oversized.estimatedOverflowTokens).toBeGreaterThan(0);
  expect(oversized.messages.some(m => m.content.includes("Older conversation omitted"))).toBe(false);
});
