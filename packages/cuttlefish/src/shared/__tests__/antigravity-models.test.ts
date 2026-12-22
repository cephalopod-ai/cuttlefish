import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_DEFAULT_MODEL, knownAntigravityModels, parseAntigravityModels } from "../antigravity-models.js";

describe("parseAntigravityModels", () => {
  it("parses canonical ids and display labels from `agy models`", () => {
    const parsed = parseAntigravityModels(`
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`);

    expect(parsed.models).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", supportsEffort: false, effortLevels: [] },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", supportsEffort: false, effortLevels: [] },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", supportsEffort: false, effortLevels: [] },
    ]);
  });
});

describe("knownAntigravityModels", () => {
  it("uses Gemini 4 Neon Medium as the pre-discovery default catalog", () => {
    const known = knownAntigravityModels();
    expect(ANTIGRAVITY_DEFAULT_MODEL).toBe("gemini-4-neon-medium");
    expect(known.models.map((model) => model.id)).toContain(ANTIGRAVITY_DEFAULT_MODEL);
    expect(known.models.map((model) => model.id)).not.toContain("Gemini 3.5 Flash (Medium)");
  });
});
