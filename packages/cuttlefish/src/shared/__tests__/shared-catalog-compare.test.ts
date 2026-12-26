/**
 * Read-only comparison of fresh-setup models and the escalation ladder with the
 * control-hooks model catalog. It changes nothing: user config, live discovery
 * and Cuttlefish's own budgets stay authoritative. A seeded context window is
 * compared with the catalog's limit for that CLI route where one is recorded,
 * and with the provider's API figure otherwise.
 *
 * A model the catalog does not know, or a different context window, fails unless
 * ACCEPTED says why it is right. A maintained model that setup leaves out is
 * only reported: seeding it is a product choice.
 *
 * The catalog is read from a local checkout and is deliberately not copied here:
 *
 *   CONTROL_HOOKS_CATALOG=/path/to/control-hooks/catalog/models.source.json \
 *     pnpm --filter cuttlefish-cli exec vitest run src/shared/__tests__/shared-catalog-compare.test.ts
 *
 * Without the variable only the comparison logic is tested.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { seedCatalog } from "../catalog-seed.js";
import { load } from "js-yaml";
import { DEFAULT_MODEL_LADDER, type ModelLadder } from "../model-escalation.js";

/** Cuttlefish engine -> catalog adapter. Other engines are outside the roster. */
const ADAPTERS: Record<string, string> = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" };

/** Differences that are intended, with the reason. An entry that no longer applies fails too. */
const ACCEPTED: Record<string, string> = {
  "antigravity::gpt-oss-120b-medium": "agy lists it; the control-hooks roster only covers Gemini on that route",
};

interface CatalogRecord {
  id: string;
  status: string;
  context_window?: number | null;
  aliases?: string[];
  roster?: { adapters: string[]; wire_id?: string };
  route_limits?: Record<string, { context_window: number; max_context_window?: number; usable_percent?: number }>;
}

interface SetupConfig {
  engines: Record<string, { model?: string } | string>;
  models: Record<string, { default?: string; models: { id: string; contextWindow?: number }[] }>;
}

function compareCatalog(config: SetupConfig, ladder: ModelLadder, records: CatalogRecord[]) {
  const unknown = new Set<string>();
  const unrecorded: string[] = [];
  const notSeeded: string[] = [];
  const contextDiffers: string[] = [];

  for (const [engine, adapter] of Object.entries(ADAPTERS)) {
    const roster = records.filter((r) => r.status === "maintained" && r.roster?.adapters.includes(adapter));
    const find = (name: string) =>
      roster.find((r) => [r.id, r.roster?.wire_id, ...(r.aliases ?? [])].includes(name));
    const block = config.models[engine];
    const seeded = block?.models ?? [];
    const engineEntry = config.engines[engine];
    const named = [
      ...seeded.map((m) => m.id),
      block?.default,
      typeof engineEntry === "object" ? engineEntry.model : undefined,
      ...ladder.flat().filter((r) => r.engine === engine).map((r) => r.model),
    ];
    for (const name of named) if (name && !find(name)) unknown.add(`${engine}::${name}`);

    const covered = new Set(seeded.map((m) => m.id));
    for (const r of roster) if (!covered.has(r.roster?.wire_id ?? r.id)) notSeeded.push(`${engine}::${r.roster?.wire_id ?? r.id}`);

    for (const m of seeded) {
      const record = find(m.id);
      const route = record?.route_limits?.[adapter]?.context_window;
      if (record && route == null) unrecorded.push(`${engine}/${record.id}`);
      const shared = route ?? record?.context_window;
      if (m.contextWindow && shared && m.contextWindow !== shared) {
        const basis = route ? "route" : "provider";
        contextDiffers.push(`${engine}::${m.id} setup=${m.contextWindow} ${basis}=${shared}`);
      }
    }
  }
  return { unknown: [...unknown], unrecorded, notSeeded, contextDiffers };
}

/** Splits the enforced findings into undocumented ones and exceptions nothing needs any more. */
function enforce(report: ReturnType<typeof compareCatalog>, accepted: Record<string, string>) {
  const found = [...report.unknown, ...report.contextDiffers];
  return {
    undocumented: found.filter((finding) => !(finding in accepted)),
    obsolete: Object.keys(accepted).filter((key) => !found.includes(key)),
  };
}

function freshConfig(): SetupConfig {
  const setup = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "setup.ts");
  const raw = readFileSync(setup, "utf-8").match(/const DEFAULT_CONFIG = `([\s\S]*?)`;/)?.[1];
  expect(raw).toBeDefined();
  return load(seedCatalog(raw!)) as SetupConfig;
}

describe("shared catalog comparison", () => {
  it("seeds explicit versions once and keeps native model capabilities and defaults", () => {
    const block = freshConfig().models.claude;
    const ids = block.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["claude-opus-5-6", "claude-sonnet-5-6", "opus"]));
    expect(block.default).toBe("claude-fable-5-2");
    expect(block.models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ supportsEffort: true });
  });

  it("resolves aliases per route and reports each kind of difference", () => {
    const record = (id: string, adapter: string, extra: Partial<CatalogRecord> = {}): CatalogRecord => ({
      id,
      status: "maintained",
      context_window: 100,
      roster: { adapters: [adapter] },
      ...extra,
    });
    const report = compareCatalog(
      {
        engines: { default: "claude", claude: { model: "big" } },
        models: {
          claude: { default: "big", models: [{ id: "big", contextWindow: 50 }] },
          codex: { default: "big", models: [{ id: "big" }, { id: "capped", contextWindow: 40 }] },
        },
      },
      [[{ engine: "claude", model: "gone" }], [{ engine: "pi", model: "local" }]],
      [
        record("big-1.0", "claude", { aliases: ["big"] }),
        record("small", "claude"),
        record("retired", "claude", { status: "catalog_only" }),
        record("capped", "codex", { route_limits: { codex: { context_window: 30 } } }),
      ],
    );
    expect(report).toEqual({
      // "big" is a Claude alias only, so the Codex route does not resolve it.
      unknown: ["claude::gone", "codex::big"],
      unrecorded: ["claude/big-1.0"],
      notSeeded: ["claude::big-1.0", "claude::small"],
      contextDiffers: ["claude::big setup=50 provider=100", "codex::capped setup=40 route=30"],
    });
  });

  it("fails on undocumented and obsolete differences, not on models left out of setup", () => {
    const report = { unrecorded: [], unknown: ["codex::gone"], notSeeded: ["codex::new"], contextDiffers: ["codex::m setup=2 route=1"] };
    expect(enforce(report, { "codex::gone": "why", "codex::fixed": "why" })).toEqual({
      undocumented: ["codex::m setup=2 route=1"],
      obsolete: ["codex::fixed"],
    });
  });

  const path = process.env.CONTROL_HOOKS_CATALOG;
  const cases = process.env.CONTROL_HOOKS_CASES;
  it.skipIf(!cases)("matches shared route windows and budgets", () => {
    const { models }: { models: CatalogRecord[] } = JSON.parse(readFileSync(path!, "utf8"));
    const scenarios = JSON.parse(readFileSync(cases!, "utf8"));
    expect(scenarios.length).toBeGreaterThan(0);
    for (const c of scenarios) {
      if (c.retired) {
        expect(models.some((m) => m.status === "maintained" && m.id === c.id)).toBe(false);
        continue;
      }
      const model = models.find((m) => m.status === "maintained" && m.id === c.id)!;
      expect(model.roster?.wire_id ?? model.id).toBe(c.wire ?? c.id);
      if (c.alias) expect(model.aliases).toContain(c.alias);
      const route = model.route_limits?.[c.route];
      const initial = route?.context_window ?? null;
      const maximum = route?.max_context_window ?? initial;
      const usable = maximum === null ? null : Math.floor(maximum * (route?.usable_percent ?? 100) / 100);
      const effective = usable === null ? null : Math.min(usable, c.budget);
      expect([model.context_window, initial, maximum, usable, effective]).toEqual([
        c.provider, c.default, c.maximum, c.usable, c.effective,
      ]);
    }
    process.stdout.write(`CONTROL_HOOKS_CASES_PASSED=${scenarios.length}\n`);
  });

  it.skipIf(!path)("a fresh setup agrees with the control-hooks catalog", () => {
    const source = JSON.parse(readFileSync(resolve(path!), "utf-8")) as { models: CatalogRecord[] };
    expect(source.models.some((r) => r.status === "maintained")).toBe(true);
    const report = compareCatalog(freshConfig(), DEFAULT_MODEL_LADDER, source.models);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    expect(enforce(report, ACCEPTED)).toEqual({ undocumented: [], obsolete: [] });
  });
});
