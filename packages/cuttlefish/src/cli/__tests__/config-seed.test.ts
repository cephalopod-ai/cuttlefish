import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { load } from "js-yaml";
import { CODEX_DEFAULT_MODEL } from "../../shared/models.js";
import { knownVibeModels } from "../../shared/vibe-models.js";
import type { CuttlefishConfig } from "../../shared/types.js";

// Resolve packages/cuttlefish/ from this test file (…/src/cli/__tests__/) — never touch
// the real ~/.cuttlefish; assert against the shipped sources statically.
const PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEMPLATE = join(PKG, "template");
const SETUP = join(PKG, "src", "cli", "setup.ts");

describe("fresh-install: talk seeding + config guidance", () => {
  it("defaults to Astra and lists both Sol models with their Codex route windows", () => {
    const source = readFileSync(SETUP, "utf-8");
    const raw = source.match(/const DEFAULT_CONFIG = `([\s\S]*?)`;/)?.[1];
    expect(raw).toBeDefined();
    const config = load(raw!) as CuttlefishConfig;
    expect(CODEX_DEFAULT_MODEL).toBe("gpt-6-astra");
    expect(config.engines.codex.model).toBe(CODEX_DEFAULT_MODEL);
    expect(config.models?.codex.default).toBe(CODEX_DEFAULT_MODEL);
    expect(config.models?.codex.models.map((m) => [m.id, m.contextWindow])).toEqual([
      ["gpt-6-astra", 272000],
      ["gpt-6.1-sol", 500000],
      ["gpt-6-sol", 272000],
    ]);
    for (const model of config.models?.codex.models ?? []) {
      expect(model.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    }
  });

  it("ships the AURA voice persona + card-reference sidecar in the template", () => {
    expect(existsSync(join(TEMPLATE, "talk", "orchestrator-persona.md"))).toBe(true);
    expect(existsSync(join(TEMPLATE, "talk", "card-reference.md"))).toBe(true);
  });

  it("seeds template/talk/ into the home during setup", () => {
    expect(readFileSync(SETUP, "utf-8")).toMatch(/copyTemplateDir\(\s*path\.join\(TEMPLATE_DIR, "talk"\)/);
  });

  it("documents the mcp block in the default config so new users can enable it", () => {
    expect(readFileSync(SETUP, "utf-8")).toMatch(/#\s*mcp:/);
  });

  it("seeds no retired model: GPT before 6, Claude before 5.2, Gemini outside the 4 family", () => {
    const config = load(readFileSync(SETUP, "utf-8").match(/const DEFAULT_CONFIG = `([\s\S]*?)`;/)![1]) as CuttlefishConfig;
    const retired = /^(gpt-[0-5]|o[134]-|claude-(3|4|opus-5$|sonnet-5$|fable-5($|-1)|haiku-4)|gemini-[123])/;
    const ids = Object.values(config.models ?? {}).flatMap((entry) => entry.models.map((m) => m.id));
    expect(ids.filter((id) => retired.test(id))).toEqual([]);
    expect(Object.values(config.engines).map((e) => (e as { model?: string }).model).filter((m) => m && retired.test(m))).toEqual([]);
  });

  it("seeds the COO on Fable 5.2 Medium with Opus 5.5 Max as its fallback", () => {
    const setup = readFileSync(SETUP, "utf-8");
    expect(setup).toMatch(/claude:\s+bin: claude\s+model: claude-fable-5-2\s+effortLevel: medium/s);
    expect(setup).toMatch(/claude:\s+default: claude-fable-5-2/s);
    expect(setup).toMatch(/id: claude-opus-5-5, label: "Opus 5\.5".*effortLevels: \[low, medium, high, xhigh, max\]/);
    // The alias row is advertised as the latest Opus, so its effort ladder must
    // match the pinned row — `resolveModelAlias` preserves the literal `opus`
    // against this registry, and effort validation then reads THIS row.
    expect(setup).toMatch(/id: opus, label: "Opus \(latest alias\)".*effortLevels: \[low, medium, high, xhigh, max\]/);
    expect(setup).toMatch(/globalChain:\s+- \{ engine: claude, model: claude-opus-5-5, effortLevel: max/s);
  });

  it("seeds Fable 5.2, Opus 5.5, Sonnet 5.5 and the full `claude --effort` ladder on every current non-Haiku row", () => {
    const setup = readFileSync(SETUP, "utf-8");
    for (const [id, label] of [
      ["claude-fable-5-2", "Fable 5\\.2"],
      ["claude-opus-5-5", "Opus 5\\.5"],
      ["claude-sonnet-5-5", "Sonnet 5\\.5"],
    ]) {
      expect(setup).toMatch(new RegExp(`id: ${id}, label: "${label}".*effortLevels: \\[low, medium, high, xhigh, max\\], contextWindow: 1000000`));
    }
  });

  it("seeds every registered engine and canonical Antigravity model ids", () => {
    const setup = readFileSync(SETUP, "utf-8");
    for (const engine of ["claude", "codex", "antigravity", "grok", "pi", "kiro", "hermes", "ollama", "kilo", "aider", "vibe"]) {
      expect(setup).toMatch(new RegExp(`\\n  ${engine}:`));
    }
    expect(setup).toMatch(/antigravity:\s+bin: agy\s+model: gemini-4-neon-medium/s);
    expect(setup).toMatch(/id: gemini-4-neon-high, label: "Gemini 4 Neon \(High\)"/);
    expect(setup).not.toMatch(/gemini-3/);
  });

  it("seeds only Vibe models that Vibe advertises, without changing the default", () => {
    const setup = readFileSync(SETUP, "utf-8");
    for (const id of ["mistral-5-0-flash", "mistral-5-0-nano"]) {
      expect(setup).toMatch(new RegExp(`id: ${id}, label: "Mistral 5 (Flash|Nano) \\(Preview\\)"`));
    }
    expect(knownVibeModels().models.map((m) => m.id)).toEqual(["mistral-medium-3.5", "mistral-5-0-flash", "mistral-5-0-nano"]);
    expect(setup).not.toMatch(/mistral-large-2|codestral|mistral-small/);
    expect(setup).toMatch(/vibe:\s+default: mistral-medium-3\.5/);
    expect(knownVibeModels().defaultModel).toBe("mistral-medium-3.5");
  });

  it("guides engine authentication after the version probe", () => {
    expect(readFileSync(SETUP, "utf-8")).toMatch(/does NOT mean the engine is logged in/);
  });

  it("the generic persona carries no maintainer-personal PII", () => {
    const persona = readFileSync(join(TEMPLATE, "talk", "orchestrator-persona.md"), "utf-8");
    const maintainerPattern = new RegExp(
      [
        ["hris", "to"].join(""),
        ["kiwi", "labs"].join(""),
        ["tucker", "@"].join(""),
        ["Kiwi", " Labs"].join(""),
      ].join("|"),
      "i",
    );
    expect(persona).not.toMatch(maintainerPattern);
  });

  it("ships an HR steward seed that knows onboarding and team-formation workflow", () => {
    const steward = readFileSync(join(TEMPLATE, "org", "personnel", "hr-manager.yaml"), "utf-8");
    expect(steward).toMatch(/skills\/onboarding\/SKILL\.md/);
    expect(steward).toMatch(/skills\/management\/SKILL\.md/);
    expect(steward).toMatch(/build a team|create a team/);
  });

  it("seeds first-run departments and reporting lines without over-attaching everyone to Parliamentarian", () => {
    const hr = readFileSync(join(TEMPLATE, "org", "personnel", "hr-manager.yaml"), "utf-8");
    const parliamentarian = readFileSync(join(TEMPLATE, "org", "compliance", "parliamentarian.yaml"), "utf-8");
    const security = readFileSync(join(TEMPLATE, "org", "compliance", "senior-security-officer.yaml"), "utf-8");
    const assistant = readFileSync(join(TEMPLATE, "org", "general", "assistant.yaml"), "utf-8");

    expect(existsSync(join(TEMPLATE, "org", "general", "hr-manager.yaml"))).toBe(false);
    expect(existsSync(join(TEMPLATE, "org", "general", "parliamentarian.yaml"))).toBe(false);
    expect(existsSync(join(TEMPLATE, "org", "general", "senior-security-officer.yaml"))).toBe(false);
    expect(hr).toMatch(/department: personnel/);
    expect(hr).not.toMatch(/reportsTo:/);
    expect(parliamentarian).toMatch(/department: compliance/);
    expect(parliamentarian).not.toMatch(/reportsTo:/);
    expect(security).toMatch(/department: compliance/);
    expect(security).toMatch(/reportsTo: parliamentarian/);
    expect(assistant).toMatch(/department: general/);
    expect(assistant).not.toMatch(/reportsTo: parliamentarian/);
  });

  it("instructs HR that new managers report to the COO unless the user says otherwise", () => {
    const managementSkill = readFileSync(join(TEMPLATE, "skills", "management", "SKILL.md"), "utf-8");
    const manual = readFileSync(join(TEMPLATE, "CLAUDE.md"), "utf-8");

    expect(managementSkill).toMatch(/rank` is `manager`, omit `reportsTo`/);
    expect(managementSkill).toMatch(/Smart defaults attach managers to \{\{portalName\}\} \/ COO root/);
    expect(manual).toMatch(/managers → \{\{portalName\}\} \/ COO root unless the user explicitly says otherwise/);
  });
});
