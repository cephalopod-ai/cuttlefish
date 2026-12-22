/**
 * Read-only comparison of fresh-setup models and the escalation ladder with the
 * control-hooks model catalog. It reports differences and changes nothing: user
 * config, live discovery and Cuttlefish's own budgets stay authoritative.
 * A seeded context window is compared with the catalog's limit for that CLI
 * route where one is recorded, and with the provider's API figure otherwise.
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
import { load } from "js-yaml";
import { DEFAULT_MODEL_LADDER, type ModelLadder } from "../model-escalation.js";

/** Cuttlefish engine -> catalog adapter. Other engines are outside the roster. */
const ADAPTERS: Record<string, string> = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" };

interface CatalogRecord {
  id: string;
  status: string;
  context_window?: number | null;
  aliases?: string[];
  roster?: { adapters: string[]; wire_id?: string };
  route_limits?: Record<string, { context_window: number }>;
}

interface SetupConfig {
  engines: Record<string, { model?: string } | string>;
  models: Record<string, { default?: string; models: { id: string; contextWindow?: number }[] }>;
}

function compareCatalog(config: SetupConfig, ladder: ModelLadder, records: CatalogRecord[]) {
  const unknown = new Set<string>();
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

    const covered = new Set(seeded.map((m) => find(m.id)?.id));
    for (const r of roster) if (!covered.has(r.id)) notSeeded.push(`${engine}::${r.roster?.wire_id ?? r.id}`);

    for (const m of seeded) {
      const record = find(m.id);
      const route = record?.route_limits?.[adapter]?.context_window;
      const shared = route ?? record?.context_window;
      if (m.contextWindow && shared && m.contextWindow !== shared) {
        const basis = route ? "route" : "provider";
        contextDiffers.push(`${engine}::${m.id} setup=${m.contextWindow} ${basis}=${shared}`);
      }
    }
  }
  return { unknown: [...unknown], notSeeded, contextDiffers };
}

function freshConfig(): SetupConfig {
  const setup = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "setup.ts");
  const raw = readFileSync(setup, "utf-8").match(/const DEFAULT_CONFIG = `([\s\S]*?)`;/)?.[1];
  expect(raw).toBeDefined();
  return load(raw!) as SetupConfig;
}

describe("shared catalog comparison", () => {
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
      notSeeded: ["claude::small"],
      contextDiffers: ["claude::big setup=50 provider=100", "codex::capped setup=40 route=30"],
    });
  });

  const path = process.env.CONTROL_HOOKS_CATALOG;
  it.skipIf(!path)("reports how a fresh setup differs from the control-hooks catalog", () => {
    const source = JSON.parse(readFileSync(resolve(path!), "utf-8")) as { models: CatalogRecord[] };
    expect(source.models.some((r) => r.status === "maintained")).toBe(true);
    const report = compareCatalog(freshConfig(), DEFAULT_MODEL_LADDER, source.models);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  });
});
