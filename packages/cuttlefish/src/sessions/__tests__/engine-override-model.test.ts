import { describe, expect, it } from "vitest";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

withTempCuttlefishHome("cuttlefish-override-model-");

const EXPIRED = "2000-01-01T00:00:00.000Z";

// Two copies of this function exist, one per dispatch path.
const implementations = [
  ["connector path", async () => (await import("../manager-helpers.js")).maybeRevertEngineOverride],
  ["web path", async () => (await import("../../gateway/api/session-dispatch.js")).maybeRevertEngineOverride],
] as const;

describe.each(implementations)("expired engine override, %s", (_name, load) => {
  async function fallbackSession(override: Record<string, string | null>) {
    const registry = await import("../registry.js");
    registry.initDb();
    const created = registry.createSession({ engine: "grok", model: "grok-build", source: "web", sourceRef: "web:o" });
    return registry.updateSession(created.id, {
      transportMeta: { engineOverride: { originalEngine: "claude", originalEngineSessionId: "c1", until: EXPIRED, ...override } },
    })!;
  }

  it("restores the original model with the original engine", async () => {
    const revert = await load();
    expect(revert(await fallbackSession({ originalModel: "opus" }))).toMatchObject({ engine: "claude", model: "opus" });
  });

  it("restores an unset model as unset", async () => {
    const revert = await load();
    expect(revert(await fallbackSession({ originalModel: null })).model).toBeNull();
  });

  it("leaves the model alone for an override saved before models were recorded", async () => {
    const revert = await load();
    expect(revert(await fallbackSession({})).model).toBe("grok-build");
  });
});
