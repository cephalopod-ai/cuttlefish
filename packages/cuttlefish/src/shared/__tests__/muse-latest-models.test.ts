import { describe, expect, it } from "vitest";
import { knownMuseModels, latestMuseModels } from "../muse-models.js";

const ids = (models: Array<{ id: string }>) => models.map((m) => m.id);
const rows = (...list: string[]) => list.map((id) => ({ id }));

describe("latestMuseModels", () => {
  it("keeps only the newest version of each family", () => {
    expect(ids(latestMuseModels(rows("muse-spark-1.0", "muse-spark-1.3", "muse-spark-1.2", "muse-wonder-1.0", "muse-ember-1.0", "muse-ember-1.1"))))
      .toEqual(["muse-spark-1.3", "muse-wonder-1.0", "muse-ember-1.1"]);
  });

  it("compares versions numerically, so 1.10 is newer than 1.9", () => {
    expect(ids(latestMuseModels(rows("muse-spark-1.9", "muse-spark-1.10")))).toEqual(["muse-spark-1.10"]);
  });

  it("keeps a variant alongside the plain id and compares each on its own", () => {
    expect(ids(latestMuseModels(rows("muse-spark-1.2", "muse-spark-1.3", "muse-spark-1.2-fast", "muse-spark-1.3-fast", "muse-spark-1.1-fast"))))
      .toEqual(["muse-spark-1.3", "muse-spark-1.3-fast"]);
  });

  it("leaves ids that do not follow the versioned shape alone", () => {
    expect(ids(latestMuseModels(rows("muse-live-1", "custom", "muse-spark-1.3")))).toEqual(["muse-live-1", "custom", "muse-spark-1.3"]);
  });

  it("the fallback catalog already carries only the newest of each family", () => {
    const known = knownMuseModels();
    expect(ids(latestMuseModels(known))).toEqual(ids(known));
    expect(ids(known)).not.toContain("muse-spark-1.2");
  });
});
