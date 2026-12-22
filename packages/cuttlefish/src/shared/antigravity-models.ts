import { logger } from "./logger.js";
import type { ModelInfo } from "./types.js";
import { killChildTree, spawnCompat } from "./windows-exec.js";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon-medium";

const ANTIGRAVITY_MODEL_LABELS: Record<string, string> = {
  "gemini-4-neon-xhigh": "Gemini 4 Neon (XHigh)",
  "gemini-4-neon-high": "Gemini 4 Neon (High)",
  "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
  "gemini-4-neon-low": "Gemini 4 Neon (Low)",
  "gemini-helium-xhigh": "Gemini Helium (XHigh)",
  "gemini-helium-high": "Gemini Helium (High)",
  "gemini-helium-medium": "Gemini Helium (Medium)",
  "gemini-helium-low": "Gemini Helium (Low)",
  "gemini-4-hydrogen-xhigh": "Gemini 4 Hydrogen (XHigh)",
  "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
  "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
  "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
  "gemini-4-carbon-low": "Gemini 4 Carbon (Low)",
  "gpt-oss-120b-medium": "GPT-OSS 120B (Medium)",
};

const ANTIGRAVITY_MODEL_IDS = Object.keys(ANTIGRAVITY_MODEL_LABELS);

export interface AntigravityModelDiscovery {
  models: ModelInfo[];
}

function antigravityModelInfo(id: string, label = ANTIGRAVITY_MODEL_LABELS[id] ?? id): ModelInfo {
  return { id, label, supportsEffort: false, effortLevels: [] };
}

/** Known catalog used only until the installed CLI can answer `agy models`. */
export function knownAntigravityModels(pinned?: string): AntigravityModelDiscovery {
  const ids = [...ANTIGRAVITY_MODEL_IDS];
  if (pinned && !ids.includes(pinned)) ids.unshift(pinned);
  return { models: ids.map((id) => antigravityModelInfo(id)) };
}

/** Parse Antigravity's tab-separated `agy models` output. */
export function parseAntigravityModels(output: string): AntigravityModelDiscovery {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const raw of output.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim();
    if (!line || /^Fetching available models/i.test(line)) continue;
    const columns = line.split(/\t+/);
    if (columns.length < 2) continue;
    const id = columns[0].trim();
    const label = columns.slice(1).join(" ").trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    models.push(antigravityModelInfo(id, label));
  }

  return { models };
}

/** Run `agy models` and return exactly the models exposed by the installed CLI. */
export async function discoverAntigravityModels(bin: string): Promise<AntigravityModelDiscovery> {
  const output = await new Promise<string>((resolve) => {
    let out = "";
    let done = false;
    const finish = (value: string) => {
      if (done) return;
      done = true;
      resolve(value);
    };

    try {
      const proc = spawnCompat(bin, ["models"], { stdio: ["ignore", "pipe", "pipe"] });
      proc.stdout.on("data", (data: Buffer) => (out += data.toString()));
      proc.stderr.on("data", (data: Buffer) => (out += data.toString()));

      let killTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        try {
          killChildTree(proc, "SIGTERM");
        } catch {
          /* ignore */
        }
        killTimer = setTimeout(() => {
          try {
            killChildTree(proc, "SIGKILL");
          } catch {
            /* ignore */
          }
        }, 1000);
        finish(out);
      }, 14000);

      proc.on("close", () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        finish(out);
      });
      proc.on("error", (error) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        logger.warn(`agy models failed: ${error.message}`);
        finish("");
      });
    } catch (error) {
      logger.warn(`agy models spawn failed: ${error instanceof Error ? error.message : error}`);
      finish("");
    }
  });

  return parseAntigravityModels(output);
}
