import { readCatalog, supplement } from "./runtime-catalog.js";
import type {
  CuttlefishConfig,
  ModelInfo,
  ModelRegistry,
  EngineRegistryEntry,
  EffortMechanism,
  EngineModelsConfig,
} from "./types.js";
import { logger } from "./logger.js";
import { resolveBin, isInstalled } from "./resolve-bin.js";
import { discoverPiModels } from "./pi-models.js";
import {
  discoverGrokModels,
  GROK_EFFORT_LEVELS,
  knownGrokModels,
  type GrokModelDiscovery,
} from "./grok-models.js";
import {
  discoverHermesModels,
  knownHermesModels,
  HERMES_EFFORT_LEVELS,
  type HermesModelDiscovery,
} from "./hermes-models.js";
import { discoverAiderModels, knownAiderModels, type AiderModelDiscovery } from "./aider-models.js";
import { discoverCodexModels, type CodexModelDiscovery } from "./codex-models.js";
import { discoverMuseModels, knownMuseModels, MUSE_DEFAULT_MODEL, MUSE_EFFORT_LEVELS } from "./muse-models.js";
import { MUSE_VERSION_PATTERN, museEnvironment } from "../engines/muse-host.js";
import { knownVibeModels, VIBE_EFFORT_LEVELS } from "./vibe-models.js";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  discoverAntigravityModels,
  knownAntigravityModels,
  type AntigravityModelDiscovery,
} from "./antigravity-models.js";
import { discoverOllamaModels, type OllamaModelDiscovery } from "./ollama-models.js";

/**
 * Model + capability registry — the single source of truth for which engines and
 * models exist and what they support (effort levels, availability).
 *
 * Sources, in precedence order per engine:
 *   1. Dynamic discovery (codex/antigravity/pi/grok/hermes/ollama/aider), refreshed at boot and on
 *      config reload into
 *      snapshots that the (synchronous) registry reads.
 *   2. The optional `models:` block in config.yaml.
 *   3. Synthesis from `engines.<name>.model` (back-compat default).
 *
 * `available` reflects whether the engine CLI resolves and can complete a
 * bounded version probe, so the UI can hide missing or broken engines.
 */

/** Engines registered in this build (mirrors server.ts engine map). */
export const ENGINE_NAMES = ["claude", "codex", "antigravity", "grok", "pi", "kiro", "hermes", "ollama", "kilo", "aider", "vibe", "muse"] as const;
export type EngineName = (typeof ENGINE_NAMES)[number];

/** Binary name probed for each engine's availability (override via engines.<name>.bin). */
const ENGINE_BIN: Record<EngineName, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
  grok: "grok",
  pi: "pi",
  kiro: "kiro-cli",
  hermes: "hermes",
  ollama: "ollama",
  kilo: "kilo",
  aider: "aider",
  // Vibe ships a dedicated ACP-over-stdio entrypoint distinct from the
  // interactive `vibe` binary; that's the one this engine actually spawns.
  vibe: "vibe-acp",
  muse: "muse",
};

const EFFORT_MECHANISM: Record<EngineName, EffortMechanism> = {
  claude: "claude-flag",
  codex: "codex-config",
  antigravity: "none",
  grok: "grok-flag",
  pi: "pi-flag",
  kiro: "kiro-flag",
  hermes: "none",
  ollama: "none",
  kilo: "none",
  aider: "none",
  vibe: "none",
  muse: "muse-msp",
};

export const CODEX_DEFAULT_MODEL = "gpt-6-astra";

/** Conservative per-engine defaults used when synthesizing (no `models:` block). */
const SYNTH_DEFAULTS: Record<EngineName, { supportsEffort: boolean; effortLevels: string[]; fallbackModel: string }> = {
  // Mirrors the `claude --effort` choices (low|medium|high|xhigh|max).
  claude: { supportsEffort: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], fallbackModel: "opus" },
  codex: { supportsEffort: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], fallbackModel: CODEX_DEFAULT_MODEL },
  antigravity: { supportsEffort: false, effortLevels: [], fallbackModel: ANTIGRAVITY_DEFAULT_MODEL },
  grok: { supportsEffort: true, effortLevels: GROK_EFFORT_LEVELS, fallbackModel: "grok-4.6" },
  // Placeholder shown only in the brief window before pi discovery completes; the
  // provider/id form keeps it well-typed for the engine's split.
  pi: { supportsEffort: false, effortLevels: [], fallbackModel: "ollama/gemma4:12b" },
  kiro: { supportsEffort: true, effortLevels: ["low", "medium", "high"], fallbackModel: "auto" },
  hermes: { supportsEffort: false, effortLevels: HERMES_EFFORT_LEVELS, fallbackModel: "openai-codex:gpt-6-astra" },
  ollama: { supportsEffort: false, effortLevels: [], fallbackModel: "gemma4:26b" },
  kilo: { supportsEffort: false, effortLevels: [], fallbackModel: "default" },
  // Aider auto-detects its model from whichever API key is in env; "default" is a
  // sentinel meaning "don't pass --model" (the engine omits the flag for it).
  aider: { supportsEffort: false, effortLevels: [], fallbackModel: "default" },
  vibe: { supportsEffort: false, effortLevels: VIBE_EFFORT_LEVELS, fallbackModel: "mistral-medium-3.5" },
  muse: { supportsEffort: true, effortLevels: MUSE_EFFORT_LEVELS, fallbackModel: MUSE_DEFAULT_MODEL },
};

/** Optional per-engine `bin` override from config. */
function engineBinOverride(config: CuttlefishConfig, name: EngineName): string | undefined {
  return (config.engines as unknown as Record<string, { bin?: string } | undefined>)[name]?.bin;
}

/** Whether an engine's CLI is usable enough to advertise (gates UI visibility). */
export function engineAvailable(config: CuttlefishConfig, name: EngineName): boolean {
  const bin = ENGINE_BIN[name];
  // Unknown engine name (e.g. a typo in config.sessions.fallbackEngine) → not available.
  if (!bin) return false;
  const override = engineBinOverride(config, name);
  return name === "muse" ? isInstalled(bin, override, MUSE_VERSION_PATTERN, museEnvironment()) : isInstalled(bin, override);
}

/** Type guard: is `name` one of the known engines? */
export function isKnownEngine(name: string): name is EngineName {
  return (ENGINE_NAMES as readonly string[]).includes(name);
}

/** Install hint per engine, surfaced when a missing CLI blocks a session. */
const ENGINE_INSTALL_HINT: Record<EngineName, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  antigravity: "install the Antigravity CLI (agy)",
  grok: "curl -fsSL https://x.ai/cli/install.sh | bash (or npm install -g @xai-official/grok), then run grok once to authenticate",
  pi: "install the Pi CLI",
  kiro: "install kiro-cli, then authenticate it or set KIRO_API_KEY",
  hermes: "install the Hermes CLI: curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
  ollama: "install Ollama from https://ollama.com/download and pull a model, e.g. `ollama pull gemma4:26b`",
  kilo: "npm install -g @kilocode/cli, then run `kilo` and use /connect to add a provider",
  aider: "install Aider (`python -m pip install aider-install && aider-install`, or `pipx install aider-chat`), then set an API key (e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY)",
  vibe: "install the Mistral Vibe CLI (see https://mistral.ai for install instructions), then run `vibe --setup` to authenticate",
  muse: "install the qualified Meta Muse Code CLI and run muse login with a subscribed account",
};

/** Actionable error message for a session blocked by a missing or broken engine CLI. */
export function engineUnavailableMessage(config: CuttlefishConfig, name: EngineName): string {
  const bin = engineBinOverride(config, name) || ENGINE_BIN[name];
  return `Engine "${name}" is not available — the "${bin}" CLI was not found or could not start. Install or repair it (${ENGINE_INSTALL_HINT[name]}) or set engines.${name}.bin in config.yaml to its full path, then retry.`;
}

/** Snapshot of dynamically-discovered Pi models (null until first discovery). */
let discoveredPiModels: ModelInfo[] | null = null;
/** Snapshot of dynamically-discovered Codex models (null until first discovery). */
let discoveredCodexModels: CodexModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Antigravity models (null until first discovery). */
let discoveredAntigravityModels: AntigravityModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Grok models (null until first discovery). */
let discoveredGrokModels: GrokModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Hermes models (null until first discovery). */
let discoveredHermesModels: HermesModelDiscovery | null = null;
/** Snapshot of locally installed completion-capable Ollama models. */
let discoveredOllamaModels: OllamaModelDiscovery | null = null;
/** Snapshot of env-derived Aider models (null until first discovery). */
let discoveredAiderModels: AiderModelDiscovery | null = null;

const MUSE_CATALOG_TTL_MS = 5 * 60_000;
let museCatalog: { bin?: string; result: Awaited<ReturnType<typeof discoverMuseModels>>; expiresAt: number } | undefined;
let museCatalogGeneration = 0;
let museCatalogRevalidation: Promise<void> | undefined;

export async function refreshMuseModels(config: CuttlefishConfig): Promise<void> {
  const bin = config.engines.muse?.bin;
  // Only the newest refresh may publish, so a slow older discovery cannot
  // overwrite a newer catalog or a newer "unavailable" result.
  const generation = ++museCatalogGeneration;
  let next: typeof museCatalog;
  try {
    if (engineAvailable(config, "muse")) {
      const result = await discoverMuseModels(bin);
      next = { bin, result, expiresAt: Date.now() + MUSE_CATALOG_TTL_MS };
    }
  } catch {
    // Offline discovery leaves the labeled static catalog available.
  } finally {
    if (generation === museCatalogGeneration) {
      museCatalog = next;
      invalidateModelRegistry();
    }
  }
}

export interface ModelRefreshOptions {
  quiet?: boolean;
}

/**
 * Discover Codex's available models via `codex app-server --stdio` `model/list`.
 * Never throws; on failure the registry falls back to config/synthesized entries.
 */
export async function refreshCodexModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "codex")) {
    discoveredCodexModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const discovered = await discoverCodexModels(config);
    discoveredCodexModels = discovered.models.length > 0 ? discovered : null;
    if (!options.quiet) logger.info(`Codex model discovery: ${discovered.models.length} model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Codex model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredCodexModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/** Discover the canonical model ids exposed by the installed Antigravity CLI. */
export async function refreshAntigravityModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "antigravity")) {
    discoveredAntigravityModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("agy", engineBinOverride(config, "antigravity"));
    discoveredAntigravityModels = await discoverAntigravityModels(bin);
    if (!options.quiet) logger.info(`Antigravity model discovery: ${discoveredAntigravityModels.models.length} model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Antigravity model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredAntigravityModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Pi's local/custom models (`pi --list-models`) and refresh the registry.
 * Async — populates a snapshot the synchronous registry reads. Never throws;
 * degrades to the config/synthesized fallback when Pi is absent or discovery fails.
 */
export async function refreshPiModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "pi")) {
    discoveredPiModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("pi", engineBinOverride(config, "pi"));
    discoveredPiModels = await discoverPiModels(bin);
    if (!options.quiet) logger.info(`Pi model discovery: ${discoveredPiModels.length} local model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Pi model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredPiModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Grok's authenticated model list (`grok models`) and refresh the registry.
 * Never throws; until discovery succeeds the registry uses Cuttlefish's known Grok model
 * catalog so the UI still shows the public Grok choices.
 */
export async function refreshGrokModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "grok")) {
    discoveredGrokModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("grok", engineBinOverride(config, "grok"));
    discoveredGrokModels = await discoverGrokModels(bin);
    if (!options.quiet) logger.info(`Grok model discovery: ${discoveredGrokModels.models.length} model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Grok model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredGrokModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Hermes's available model list and refresh the registry.
 * Never throws; until discovery succeeds the registry uses Cuttlefish's known Hermes model
 * catalog so the UI still shows the public Hermes choices.
 */
export async function refreshHermesModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "hermes")) {
    discoveredHermesModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("hermes", engineBinOverride(config, "hermes"));
    discoveredHermesModels = await discoverHermesModels(bin);
    if (!options.quiet) logger.info(`Hermes model discovery: ${discoveredHermesModels.models.length} model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Hermes model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredHermesModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/** Discover exact local Ollama tags and exclude embedding-only models. */
export async function refreshOllamaModels(config: CuttlefishConfig, options: ModelRefreshOptions = {}): Promise<void> {
  if (!engineAvailable(config, "ollama")) {
    discoveredOllamaModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("ollama", engineBinOverride(config, "ollama"));
    discoveredOllamaModels = await discoverOllamaModels(bin);
    if (!options.quiet) logger.info(`Ollama model discovery: ${discoveredOllamaModels.models.length} completion model(s)`);
  } catch (err) {
    if (!options.quiet) logger.warn(`Ollama model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredOllamaModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Refresh the Aider model list from the gateway's provider API keys and refresh the
 * registry. Env-driven (no subprocess) — `aider --list-models` only filters litellm's
 * full catalog by substring, so it is unusable as a real "what can I run" probe.
 */
export async function refreshAiderModels(config: CuttlefishConfig): Promise<void> {
  if (!engineAvailable(config, "aider")) {
    discoveredAiderModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    discoveredAiderModels = discoverAiderModels(process.env);
    logger.info(`Aider model discovery: ${discoveredAiderModels.models.length} model(s) from provider env keys`);
  } catch (err) {
    logger.warn(`Aider model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredAiderModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

let cached: ModelRegistry | null = null;
let cachedCatalog = "";

/** Read only a previously resolved registry. No binary probes or discovery. */
export function peekModelRegistry(): Readonly<ModelRegistry> | null {
  return cached;
}

/** Clear the cached registry. Call on config reload / PUT /api/config. */
export function invalidateModelRegistry(): void {
  cached = null;
}

/** Resolve the registry (cached). Pass the current config; cache is keyed by
 *  invalidation, not by config identity — call invalidateModelRegistry() to refresh. */
export function getModelRegistry(config: CuttlefishConfig): ModelRegistry {
  if (museCatalog && museCatalog.expiresAt <= Date.now() && !museCatalogRevalidation) {
    // Revalidate in the background and keep serving the last verified catalog.
    // Dropping it at expiry made live-only Muse model ids fail session and
    // employee validation until an operator refreshed engines by hand.
    museCatalogRevalidation = refreshMuseModels(config).finally(() => { museCatalogRevalidation = undefined; });
  }
  const catalog = readCatalog();
  if (!cached || catalog !== cachedCatalog) {
    cached = buildRegistry(config, catalog);
    cachedCatalog = catalog;
  }
  return cached;
}

/**
 * Valid effort levels for a session's engine+model, from the registry.
 * Returns [] when the engine/model doesn't support effort (e.g. antigravity) or
 * the engine is unknown. `modelId` defaults to the engine's default model.
 */
export function effortLevelsForModel(config: CuttlefishConfig, engine: string, modelId?: string): string[] {
  const entry = getModelRegistry(config)[engine];
  if (!entry) return [];
  const model =
    (modelId ? entry.models.find((m) => m.id === modelId) : undefined) ??
    entry.models.find((m) => m.id === entry.defaultModel) ??
    entry.models[0];
  return model?.supportsEffort ? model.effortLevels : [];
}

/**
 * Does this install's registry actually advertise `modelId` for `engine`?
 *
 * Answers "may a model-fallback ladder dispatch this rung", which is NOT the
 * same question as `engineAvailable`. A rung names a specific model id, and
 * handing the CLI a `--model` the install never advertised turns an automatic
 * fallback into a hard failure — precisely when the session is already degraded.
 *
 * Returns true when config declares no `models:` block for the engine. In that
 * case `getModelRegistry` back-fills a single synthesized entry from
 * `engines.<name>.model`; that is a default, not a statement of what the engine
 * can run, so enforcing it would reject every rung except the configured
 * default. Only an operator-declared (or discovery-backed) registry is treated
 * as authoritative enough to exclude a rung.
 */
export function registryAdvertisesModel(config: CuttlefishConfig, engine: string, modelId: string): boolean {
  if (!config.models?.[engine]) return true;
  const models = getModelRegistry(config)[engine]?.models;
  if (!models || models.length === 0) return true;
  return models.some((m) => m.id === modelId);
}

/** Context window (tokens) for a session's engine+model, or undefined if unknown. */
export function contextWindowForModel(config: CuttlefishConfig, engine: string, modelId?: string): number | undefined {
  const entry = getModelRegistry(config)[engine];
  if (!entry) return undefined;
  const model =
    (modelId ? entry.models.find((m) => m.id === modelId) : undefined) ??
    entry.models.find((m) => m.id === entry.defaultModel) ??
    entry.models[0];
  return model?.contextWindow;
}

/** Build the registry without touching the cache (used by getModelRegistry + tests). */
export function buildRegistry(config: CuttlefishConfig, catalog = readCatalog()): ModelRegistry {
  const synthesized = synthesizeFromEngineConfig(config);
  const block = config.models;

  const registry: ModelRegistry = {};
  for (const name of ENGINE_NAMES) {
    const available = engineAvailable(config, name);
    // Dynamic engine model discovery overrides
    // both the config block and synthesis.
    if (name === "codex") {
      registry[name] = buildCodexEntry(config, block?.codex, synthesized[name], available);
      continue;
    }
    if (name === "antigravity") {
      registry[name] = buildAntigravityEntry(config, block?.antigravity, synthesized[name], available);
      continue;
    }
    if (name === "pi") {
      registry[name] = buildPiEntry(config, block?.pi, synthesized[name], available);
      continue;
    }
    if (name === "grok") {
      registry[name] = buildGrokEntry(config, block?.grok, synthesized[name], available);
      continue;
    }
    if (name === "hermes") {
      registry[name] = buildHermesEntry(config, block?.hermes, synthesized[name], available);
      continue;
    }
    if (name === "ollama") {
      registry[name] = buildOllamaEntry(config, block?.ollama, synthesized[name], available);
      continue;
    }
    if (name === "aider") {
      registry[name] = buildAiderEntry(config, block?.aider, synthesized[name], available);
      continue;
    }
    if (name === "vibe") {
      registry[name] = buildVibeEntry(config, block?.vibe, synthesized[name], available);
      continue;
    }
    if (name === "muse") {
      registry[name] = buildMuseEntry(config, available);
      continue;
    }
    const engineBlock = block?.[name];
    registry[name] = engineBlock
      ? fromEngineModelsConfig(name, engineBlock, available)
      : synthesized[name]; // engine omitted from the block → keep the synthesized entry
  }
  const live = new Set<string>();
  if (discoveredCodexModels) live.add("codex");
  if (discoveredAntigravityModels) live.add("antigravity");
  if (discoveredGrokModels) live.add("grok");
  supplement(registry, catalog, live);
  return registry;
}

function buildMuseEntry(config: CuttlefishConfig, available: boolean): EngineRegistryEntry {
  const cached = museCatalog;
  // An expired catalog is still served while getModelRegistry revalidates it.
  const live = cached && cached.bin === config.engines.muse?.bin ? cached.result : undefined;
  const configured = config.models?.muse;
  const models = new Map((live?.models.length ? live.models : knownMuseModels()).map((entry) => [entry.id, entry]));
  for (const row of configured?.models ?? []) {
    if (!models.has(row.id)) models.set(row.id, modelInfoFromConfigEntry(row));
  }
  const defaultModel = config.engines.muse?.model ?? configured?.default ?? live?.defaultModel ?? MUSE_DEFAULT_MODEL;
  if (!models.has(defaultModel)) {
    models.set(defaultModel, { id: defaultModel, label: defaultModel, supportsEffort: false, effortLevels: [] });
  }
  return { name: "muse", available, defaultModel, effortMechanism: "muse-msp", models: [...models.values()] };
}

/** Ollama registry entry: exact locally installed completion models > config > synthesized. */
function buildOllamaEntry(
  config: CuttlefishConfig,
  ollamaBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.ollama?.model;
  if (discoveredOllamaModels && discoveredOllamaModels.models.length > 0) {
    const configured = new Map(ollamaBlock?.models.map((model) => [model.id, model]) ?? []);
    const models = discoveredOllamaModels.models.map((model) => {
      const contextWindow = configured.get(model.id)?.contextWindow ?? model.contextWindow;
      return typeof contextWindow === "number" ? { ...model, contextWindow } : model;
    });
    const valid = (id?: string) => (id && models.some((model) => model.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(ollamaBlock?.default) ?? models[0].id;
    return { name: "ollama", available, defaultModel, effortMechanism: "none", models };
  }
  if (ollamaBlock) return fromEngineModelsConfig("ollama", ollamaBlock, available, pinned);
  return { ...synthEntry, available };
}

/** Antigravity registry entry: discovered models > config block > known catalog. */
function buildAntigravityEntry(
  config: CuttlefishConfig,
  antigravityBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.antigravity?.model;
  if (discoveredAntigravityModels && discoveredAntigravityModels.models.length > 0) {
    const configured = new Map(antigravityBlock?.models.map((model) => [model.id, model]) ?? []);
    const models = discoveredAntigravityModels.models.map((model) => {
      const contextWindow = configured.get(model.id)?.contextWindow;
      return typeof contextWindow === "number" ? { ...model, contextWindow } : model;
    });
    const valid = (id?: string) => (id && models.some((model) => model.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(antigravityBlock?.default) ?? valid(ANTIGRAVITY_DEFAULT_MODEL) ?? models[0].id;
    return { name: "antigravity", available, defaultModel, effortMechanism: "none", models };
  }
  if (antigravityBlock) return fromEngineModelsConfig("antigravity", antigravityBlock, available, pinned);
  const known = knownAntigravityModels(pinned);
  const validDefault = (id?: string) => (id && known.models.some((model) => model.id === id) ? id : undefined);
  return {
    name: "antigravity",
    available,
    defaultModel: validDefault(pinned) ?? validDefault(ANTIGRAVITY_DEFAULT_MODEL) ?? synthEntry.defaultModel,
    effortMechanism: "none",
    models: known.models,
  };
}

/** Codex registry entry: discovered models > config `models.codex` block > synthesized. */
function buildCodexEntry(
  config: CuttlefishConfig,
  codexBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.codex?.model;
  if (discoveredCodexModels && discoveredCodexModels.models.length > 0) {
    const models = mergeDiscoveredCodexModels(discoveredCodexModels.models, codexBlock);
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel =
      valid(pinned) ??
      valid(codexBlock?.default) ??
      valid(CODEX_DEFAULT_MODEL) ??
      valid(discoveredCodexModels.defaultModel) ??
      models[0].id;
    return { name: "codex", available, defaultModel, effortMechanism: "codex-config", models };
  }
  if (codexBlock) return fromEngineModelsConfig("codex", codexBlock, available, pinned);
  return { ...synthEntry, available };
}

/** Grok registry entry: discovered models > config `models.grok` block > known catalog. */
function buildGrokEntry(
  config: CuttlefishConfig,
  grokBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredGrokModels && discoveredGrokModels.models.length > 0) {
    const models = mergeDiscoveredGrokModels(discoveredGrokModels.models, grokBlock);
    const pinned = config.engines.grok?.model;
    const configuredDefault = grokBlock?.default;
    const discoveredDefault = discoveredGrokModels.defaultModel;
    const validDefault = (id: string | undefined) => id && models.some((m) => m.id === id) ? id : undefined;
    const defaultModel =
      validDefault(pinned) ??
      validDefault(configuredDefault) ??
      validDefault(discoveredDefault) ??
      models[0].id;
    return { name: "grok", available, defaultModel, effortMechanism: "grok-flag", models };
  }
  if (grokBlock) return fromEngineModelsConfig("grok", grokBlock, available, config.engines.grok?.model);

  const known = knownGrokModels(config.engines.grok?.model);
  const defaultModel = known.defaultModel || synthEntry.defaultModel;
  return {
    name: "grok",
    available,
    defaultModel,
    effortMechanism: "grok-flag",
    models: known.models,
  };
}

/** Hermes registry entry: discovered models > config `models.hermes` block > known catalog. */
function buildHermesEntry(
  config: CuttlefishConfig,
  hermesBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.hermes?.model;
  if (discoveredHermesModels && discoveredHermesModels.models.length > 0) {
    const models = discoveredHermesModels.models;
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(discoveredHermesModels.defaultModel) ?? models[0].id;
    return { name: "hermes", available, defaultModel, effortMechanism: "none", models };
  }
  if (hermesBlock) return fromEngineModelsConfig("hermes", hermesBlock, available, pinned);
  const known = knownHermesModels(pinned);
  return { name: "hermes", available, defaultModel: known.defaultModel || synthEntry.defaultModel, effortMechanism: "none", models: known.models };
}

/** Vibe registry entry: config `models.vibe` block > known catalog (no live discovery). */
function buildVibeEntry(
  config: CuttlefishConfig,
  vibeBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.vibe?.model;
  if (vibeBlock) return fromEngineModelsConfig("vibe", vibeBlock, available, pinned);
  const known = knownVibeModels(pinned);
  return { name: "vibe", available, defaultModel: known.defaultModel || synthEntry.defaultModel, effortMechanism: "none", models: known.models };
}

/** Aider registry entry: env-discovered models > config `models.aider` block > known catalog. */
function buildAiderEntry(
  config: CuttlefishConfig,
  aiderBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.aider?.model;
  if (discoveredAiderModels && discoveredAiderModels.models.length > 0) {
    const models = mergeDiscoveredAiderModels(discoveredAiderModels.models, aiderBlock, pinned);
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(aiderBlock?.default) ?? discoveredAiderModels.defaultModel ?? models[0].id;
    return { name: "aider", available, defaultModel, effortMechanism: "none", models };
  }
  if (aiderBlock) return fromEngineModelsConfig("aider", aiderBlock, available, pinned);
  const known = knownAiderModels(pinned);
  return { name: "aider", available, defaultModel: known.defaultModel || synthEntry.defaultModel, effortMechanism: "none", models: known.models };
}

/** Union the discovered aider models with any `models.aider` block entries and a pinned id. */
function mergeDiscoveredAiderModels(
  discovered: ModelInfo[],
  block: EngineModelsConfig | undefined,
  pinned: string | undefined,
): ModelInfo[] {
  const seen = new Set(discovered.map((m) => m.id));
  const models = [...discovered];
  if (block) {
    for (const m of block.models) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      models.push(modelInfoFromConfigEntry(m));
    }
  }
  if (pinned && pinned !== "default" && !seen.has(pinned)) {
    models.push({ id: pinned, label: pinned, supportsEffort: false, effortLevels: [] });
  }
  return models;
}

/**
 * Enrich discovered Codex models with matching configured context windows.
 * Discovery stays authoritative for model availability, label, and effort support — the
 * app-server protocol has no context-window field, so a matching configured entry's
 * `contextWindow` is overlaid onto the discovered model to keep Cuttlefish's own context
 * budget from under-packing configured Codex models.
 */
function mergeDiscoveredCodexModels(
  discovered: ModelInfo[],
  block: EngineModelsConfig | undefined,
): ModelInfo[] {
  const configured = new Map(block?.models.map((m) => [m.id, m]) ?? []);
  return discovered.map((model) => {
    const contextWindow = configured.get(model.id)?.contextWindow;
    return typeof contextWindow === "number" ? { ...model, contextWindow } : model;
  });
}

/** Pi registry entry: discovered models > config `models.pi` block > synthesized. */
function buildPiEntry(
  config: CuttlefishConfig,
  piBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredPiModels && discoveredPiModels.length > 0) {
    let models = discoveredPiModels;
    const pinned = config.engines.pi?.model;
    if (pinned && !models.some((m) => m.id === pinned)) {
      models = [{
        id: pinned,
        label: pinned,
        supportsEffort: false,
        effortLevels: [],
      }, ...models];
    }
    const defaultModel = pinned || models[0].id;
    return { name: "pi", available, defaultModel, effortMechanism: "pi-flag", models };
  }
  if (piBlock) return fromEngineModelsConfig("pi", piBlock, available, config.engines.pi?.model);
  return { ...synthEntry, available };
}

/** Backward-compat: synthesize a minimal registry from engines.<name>.model. */
export function synthesizeFromEngineConfig(config: CuttlefishConfig): ModelRegistry {
  const registry: ModelRegistry = {};
  for (const name of ENGINE_NAMES) {
    const defaults = SYNTH_DEFAULTS[name];
    const engineCfg = (config.engines as unknown as Record<string, { model?: string } | undefined>)[name];
    const modelId = engineCfg?.model || defaults.fallbackModel;
    if (name === "antigravity") {
      const known = knownAntigravityModels(modelId);
      registry[name] = {
        name,
        available: engineAvailable(config, name),
        defaultModel: modelId,
        effortMechanism: EFFORT_MECHANISM[name],
        models: known.models,
      };
      continue;
    }
    if (name === "grok") {
      const known = knownGrokModels(modelId);
      registry[name] = {
        name,
        available: engineAvailable(config, name),
        defaultModel: known.defaultModel || modelId,
        effortMechanism: EFFORT_MECHANISM[name],
        models: known.models,
      };
      continue;
    }
    const model: ModelInfo = {
      id: modelId,
      label: modelId,
      supportsEffort: defaults.supportsEffort,
      effortLevels: defaults.supportsEffort ? [...defaults.effortLevels] : [],
    };
    registry[name] = {
      name,
      available: engineAvailable(config, name),
      defaultModel: modelId,
      effortMechanism: EFFORT_MECHANISM[name],
      models: [model],
    };
  }
  return registry;
}

function modelInfoFromConfigEntry(m: EngineModelsConfig["models"][number]): ModelInfo {
  const supportsEffort = m.supportsEffort ?? false;
  return {
    id: m.id,
    label: m.label || m.id,
    supportsEffort,
    effortLevels: supportsEffort ? (m.effortLevels ?? []) : [],
    ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
  };
}

function fromEngineModelsConfig(
  name: EngineName,
  block: EngineModelsConfig,
  available: boolean,
  pinnedModel?: string,
): EngineRegistryEntry {
  const models: ModelInfo[] = (block.models ?? []).map((m) => {
    return modelInfoFromConfigEntry(m);
  });
  const validDefault = (id: string | undefined) => id && models.some((m) => m.id === id) ? id : undefined;
  const defaultModel = validDefault(pinnedModel) ?? validDefault(block.default) ?? models[0]?.id ?? SYNTH_DEFAULTS[name].fallbackModel;
  return {
    name,
    available,
    defaultModel,
    effortMechanism: block.effortMechanism ?? EFFORT_MECHANISM[name],
    models,
  };
}

function mergeDiscoveredGrokModels(discovered: ModelInfo[], block: EngineModelsConfig | undefined): ModelInfo[] {
  if (!block) return discovered;

  const configured = new Map(block.models.map((m) => [m.id, m]));
  return discovered.map((model) => {
    const configuredModel = configured.get(model.id);
    if (!configuredModel) return model;

    const supportsEffort = configuredModel.supportsEffort ?? model.supportsEffort;
    return {
      id: model.id,
      label: configuredModel.label || model.label,
      supportsEffort,
      effortLevels: supportsEffort ? (configuredModel.effortLevels ?? model.effortLevels) : [],
      ...(typeof configuredModel.contextWindow === "number"
        ? { contextWindow: configuredModel.contextWindow }
        : typeof model.contextWindow === "number"
          ? { contextWindow: model.contextWindow }
          : {}),
    };
  });

}
