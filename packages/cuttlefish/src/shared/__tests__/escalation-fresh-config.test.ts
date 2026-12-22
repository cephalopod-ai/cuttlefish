import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { load } from "js-yaml";
import type { CuttlefishConfig } from "../types.js";
import { invalidateModelRegistry, registryAdvertisesModel } from "../models.js";
import { DEFAULT_MODEL_LADDER, rungKey } from "../model-escalation.js";

const SETUP = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "setup.ts");

/**
 * Ladder rungs a fresh `cuttlefish setup` config does NOT advertise, and why.
 * `registryAdvertisesModel` rejects them, so model escalation silently skips
 * them until an operator adds them to `models:`. Each entry is a known gap, not
 * an endorsement: remove it when the model is added to the setup template.
 */
const DOCUMENTED_EXCLUSIONS: Record<string, string> = {
  [rungKey("claude", "claude-fable-5-2")]: "not in the setup template; Claude has no discovery to supply it",
  [rungKey("claude", "claude-fable-5")]: "superseded by claude-fable-5-1, which the template lists",
  [rungKey("claude", "fable")]: "bare alias; the template lists the pinned claude-fable-5-1 instead",
};

function freshConfig(): CuttlefishConfig {
  const raw = readFileSync(SETUP, "utf-8").match(/const DEFAULT_CONFIG = `([\s\S]*?)`;/)?.[1];
  expect(raw).toBeDefined();
  return load(raw!) as CuttlefishConfig;
}

beforeEach(() => invalidateModelRegistry());

describe("fresh setup config vs the default escalation ladder", () => {
  it("advertises every ladder rung or documents why not", () => {
    const config = freshConfig();
    const unexplained: string[] = [];
    const stale: string[] = [];
    for (const tier of DEFAULT_MODEL_LADDER) {
      for (const { engine, model } of tier) {
        const key = rungKey(engine, model);
        const advertised = registryAdvertisesModel(config, engine, model);
        if (!advertised && !(key in DOCUMENTED_EXCLUSIONS)) unexplained.push(key);
        if (advertised && key in DOCUMENTED_EXCLUSIONS) stale.push(key);
      }
    }
    expect(unexplained, "ladder rungs a fresh config cannot reach").toEqual([]);
    expect(stale, "exclusions that are now advertised; delete them").toEqual([]);
  });

  it("lists the Sonnet 5.5 rung the mid tier names", () => {
    expect(registryAdvertisesModel(freshConfig(), "claude", "claude-sonnet-5-5")).toBe(true);
  });
});
