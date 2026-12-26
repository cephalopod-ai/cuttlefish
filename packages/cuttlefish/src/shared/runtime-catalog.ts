import type { ModelRegistry } from "./types.js"
import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

function catalogPath(): string {
  return process.env.CONTROL_HOOKS_MODEL_FILE ?? join(homedir(), ".control-hooks", "models-v1.json")
}

export function readCatalog(): string {
  try {
    const file = catalogPath()
    if (!isAbsolute(file)) return ""
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 262144) return ""
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

const prefixes = { claude: "claude-", codex: "gpt-", agy: "gemini-", grok: "grok-" } as const
type Adapter = keyof typeof prefixes
type Row = { id: string; adapter: Adapter; context: number; window: number; output?: number | null }

function decodeCatalog(text: string): Row[] {
  if (!text || text.length > 262144) return []
  try {
    const { schema, models } = JSON.parse(text)
    if (schema !== 1 || !Array.isArray(models) || models.length > 1024) return []
    const rows: Row[] = []
    const seen = new Set<string>()
    for (const item of models) {
      const { id, adapter, context, window, output } = item as Row
      if (typeof adapter !== "string" || !Object.hasOwn(prefixes, adapter) ||
        typeof id !== "string" || !id.startsWith(prefixes[adapter]) || !/^[a-z][a-z0-9.-]{1,95}$/.test(id) ||
        seen.has(id) || !Number.isSafeInteger(context) || context > 100000000 ||
        !Number.isSafeInteger(window) || window < 1 || window > context ||
        (output != null && (!Number.isSafeInteger(output) || output < 1 || output > context))) return []
      rows.push({ id, adapter, context, window, output })
      seen.add(id)
    }
    return rows
  } catch {
    return []
  }
}

// Dynamic discovery retains authority for engines with a live inventory.
export function supplement(registry: ModelRegistry, text: string, live: Set<string>): void {
  for (const { id, adapter, window } of decodeCatalog(text)) {
    const name = adapter === "agy" ? "antigravity" : adapter
    const engine = registry[name]
    if (!engine || live.has(name) || engine.models.some(model => model.id === id)) continue
    engine.models = [...engine.models, {
      id, label: id, contextWindow: window, supportsEffort: false, effortLevels: [],
    }]
  }
}
