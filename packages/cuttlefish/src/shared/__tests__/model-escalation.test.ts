import { describe, it, expect } from "vitest";
import { resolveModelEscalation, rungKey, DEFAULT_MODEL_LADDER } from "../model-escalation.js";

const allAvailable = () => true;

describe("resolveModelEscalation — a rung the install cannot run is skipped", () => {
  it("falls through the pinned claude-opus-5-5 rung to the opus alias when only the alias is registered", () => {
    // Mirrors an upgraded install whose Claude registry still has the old
    // shipped shape: the literal `opus` id, but not the pinned `claude-opus-5-5`.
    // Escalating into tier 2 must not hand the CLI a --model it never
    // advertised; it should keep walking the tier to a rung that works.
    const registered = new Set(["opus", "gpt-6-astra"]);
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-sonnet-5-5",
      triedRungs: new Set([
        rungKey("claude", "claude-sonnet-5-5"),
        rungKey("codex", "gpt-6-astra"),
      ]),
      isAvailable: (_engine, model) => registered.has(model),
    });
    expect(got).toEqual({ engine: "claude", model: "opus", via: "higher" });
  });
});

describe("resolveModelEscalation (default ladder)", () => {
  it("does not downgrade Astra to another Codex model when no peer provider is available", () => {
    expect(resolveModelEscalation({
      fromEngine: "codex", fromModel: "gpt-6-astra",
      triedRungs: new Set([rungKey("codex", "gpt-6-astra")]),
      isAvailable: (engine) => engine === "codex",
    })).toBeNull();
  });

  it("user example: a small model (haiku) climbs to the mid tier (Sonnet)", () => {
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-haiku-5-5",
      triedRungs: new Set([rungKey("claude", "claude-haiku-5-5")]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "claude", model: "claude-sonnet-5-5", via: "higher" });
  });

  it("user example: gemini carbon (small) climbs to the mid tier", () => {
    const got = resolveModelEscalation({
      fromEngine: "antigravity",
      fromModel: "gemini-4-carbon-high",
      triedRungs: new Set([rungKey("antigravity", "gemini-4-carbon-high")]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "claude", model: "claude-sonnet-5-5", via: "higher" });
  });

  it("user example: sonnet (mid) climbs to the large tier (Astra first)", () => {
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-sonnet-5-5",
      triedRungs: new Set([rungKey("claude", "claude-sonnet-5-5")]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "codex", model: "gpt-6-astra", via: "higher" });
  });

  it("usage exhaustion: excluding the current engine forces a higher model on another provider", () => {
    // sonnet on claude is rate-limited → exclude claude → large tier, non-claude → Astra.
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-sonnet-5-5",
      triedRungs: new Set([rungKey("claude", "claude-sonnet-5-5")]),
      excludeEngines: new Set(["claude"]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "codex", model: "gpt-6-astra", via: "higher" });
  });

  it("usage exhaustion from a small gemini model rolls to sonnet (antigravity excluded)", () => {
    const got = resolveModelEscalation({
      fromEngine: "antigravity",
      fromModel: "gemini-4-carbon-high",
      triedRungs: new Set([rungKey("antigravity", "gemini-4-carbon-high")]),
      excludeEngines: new Set(["antigravity"]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "claude", model: "claude-sonnet-5-5", via: "higher" });
  });

  it("top tier whose engine is exhausted falls sideways to a same-tier peer (sibling)", () => {
    // opus on claude is rate-limited; nothing higher exists → sibling on another engine.
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "opus",
      triedRungs: new Set([rungKey("claude", "opus")]),
      excludeEngines: new Set(["claude"]),
      isAvailable: allAvailable,
    });
    expect(got?.via).toBe("sibling");
    expect(["codex", "antigravity"]).toContain(got?.engine);
    expect(got?.engine).not.toBe("claude");
  });

  it("returns null at the top tier when no higher/sibling engine is available", () => {
    const got = resolveModelEscalation({
      fromEngine: "codex",
      fromModel: "gpt-6-astra",
      triedRungs: new Set([rungKey("codex", "gpt-6-astra")]),
      // every other top-tier engine down
      isAvailable: (e) => e === "codex",
    });
    expect(got).toBeNull();
  });

  it("skips already-tried rungs so repeated escalations keep climbing", () => {
    // Haiku and Sonnet are already tried, so the next escalation leaves the mid
    // tier and takes the first large-tier rung.
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-haiku-5-5",
      triedRungs: new Set([rungKey("claude", "claude-haiku-5-5"), rungKey("claude", "claude-sonnet-5-5")]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "codex", model: "gpt-6-astra", via: "higher" });
  });

  it("does not assume a custom model belongs to the lowest tier", () => {
    const got = resolveModelEscalation({
      fromEngine: "codex",
      fromModel: "some-custom-model-not-on-ladder",
      triedRungs: new Set([rungKey("codex", "some-custom-model-not-on-ladder")]),
      isAvailable: allAvailable,
    });
    expect(got).toBeNull();
  });

  it.each([
    ["claude-fable-5-2", "gpt-6-astra", "sibling"],
    ["claude-sonnet-5-5", "gpt-6-astra", "higher"],
    ["claude-haiku-5-5", "claude-sonnet-5-5", "higher"],
  ])("routes %s at its family tier", (fromModel, model, via) => {
    const engine = model.startsWith("gpt-") ? "codex" : "claude";
    expect(resolveModelEscalation({ fromEngine: "claude", fromModel, triedRungs: new Set(), isAvailable: allAvailable }))
      .toEqual({ engine, model, via });
  });

  it("honors a custom ladder override", () => {
    const ladder = [
      [{ engine: "pi", model: "qwen" }],
      [{ engine: "codex", model: "gpt-x" }],
    ];
    const got = resolveModelEscalation({
      fromEngine: "pi",
      fromModel: "qwen",
      ladder,
      triedRungs: new Set([rungKey("pi", "qwen")]),
      isAvailable: allAvailable,
    });
    expect(got).toEqual({ engine: "codex", model: "gpt-x", via: "higher" });
  });

  it.each(["claude-fable-5-2"])(
    "a stalled %s worker never escalates down into the mid tier",
    (fromModel) => {
      // Fable was missing from the ladder, so findTier() returned -1 and the
      // resolver treated the most capable model as tier 0 → Sol/Sonnet.
      const got = resolveModelEscalation({
        fromEngine: "claude",
        fromModel,
        triedRungs: new Set([rungKey("claude", fromModel)]),
        isAvailable: allAvailable,
      });
      expect(got).toEqual({ engine: "codex", model: "gpt-6-astra", via: "sibling" });
    },
  );

  it("escalating into the large tier prefers Opus 5.5 over Fable 5.2 on claude", () => {
    const got = resolveModelEscalation({
      fromEngine: "claude",
      fromModel: "claude-sonnet-5-5",
      triedRungs: new Set([rungKey("claude", "claude-sonnet-5-5")]),
      isAvailable: (engine) => engine === "claude",
    });
    expect(got).toEqual({ engine: "claude", model: "claude-opus-5-5", via: "higher" });
  });

  it("sanity: the default ladder is ordered low → high", () => {
    expect(DEFAULT_MODEL_LADDER).toHaveLength(3);
    expect(DEFAULT_MODEL_LADDER[0].some((r) => r.model === "claude-haiku-5-5")).toBe(true);
    expect(DEFAULT_MODEL_LADDER[2].some((r) => r.model === "gpt-6-astra")).toBe(true);
    // No GPT before 6, Claude before 5.2 or Gemini outside the 4 family.
    const retired = /^(gpt-[0-5]|o[134]-|claude-(3|4|opus-5$|sonnet-5$|fable-5($|-1))|gemini-[123])/;
    expect(DEFAULT_MODEL_LADDER.flat().filter((r) => retired.test(r.model))).toEqual([]);
  });
});
