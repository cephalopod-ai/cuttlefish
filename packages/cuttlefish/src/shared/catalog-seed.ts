import { load } from "js-yaml";
import { catalog } from "./control-hooks.generated.js";

/** Extend the bundled setup template only. Preserve its comments, engine
 * defaults and curated capabilities, and never rewrite a user's config. */
export function seedCatalog(template: string): string {
  const { models } = load(template) as { models: Record<string, { models: { id: string }[] }> };
  for (const [engine, entries] of Object.entries(catalog)) {
    const existing = new Set(models[engine].models.map((m) => m.id));
    const additions: string[] = [];
    for (const { id, contextWindow } of entries) {
      if (existing.has(id)) continue;
      const label = id.replace(/^claude-(\w+)-(\d+)-(\d+)$/, (_, family: string, major, minor) =>
        family[0].toUpperCase() + family.slice(1) + " " + major + "." + minor);
      const row = { id, label, contextWindow, supportsEffort: false, effortLevels: [] };
      additions.push("      - " + JSON.stringify(row) + "\n");
      existing.add(id);
    }
    if (!additions.length) continue;
    const block = new RegExp("^  " + engine + ":\\n(?:    [^\\n]+\\n)*?    models:\\n(?:      - [^\\n]+\\n)+", "m");
    if (!block.test(template)) throw new Error("Missing setup model list for " + engine);
    template = template.replace(block, (current) => current + additions.join(""));
  }
  return template;
}
