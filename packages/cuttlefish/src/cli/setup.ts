import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { execFileSyncCompat } from "../shared/windows-exec.js";
import { promisify } from "node:util";
import * as yaml from "js-yaml";
import { isInstalled, resolveBin } from "../shared/resolve-bin.js";
import { safeWriteFile } from "../shared/safe-write.js";
import { describeOwnerOnlyResult, ensureOwnerOnlyDirectory } from "../shared/owner-only.js";
import { buildEngineEnv } from "../shared/engine-env.js";
import {
  CUTTLEFISH_HOME,
  CONFIG_PATH,
  CRON_JOBS,
  CRON_RUNS,
  TMP_DIR,
  TEMPLATE_DIR,
  LOGS_DIR,
  DOCS_DIR,
  SKILLS_DIR,
  ORG_DIR,
  ORCH_CONFIG_DIR,
  CLAUDE_SKILLS_DIR,
  AGENTS_SKILLS_DIR,
} from "../shared/paths.js";
import { initDb } from "../sessions/registry.js";
import { getPackageVersion } from "../shared/version.js";
import { assertSafeDestructiveHome } from "./instances.js";
import { SKILLS_NPX_SPEC } from "./skills.js";
import { MUSE_VERSION, MUSE_VERSION_PATTERN, museEnvironment } from "../engines/muse-host.js";
import { selectSetupEngine, type SetupEngine } from "./setup-engine.js";

const execFileAsync = promisify(execFile);
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

function ok(msg: string) {
  console.log(`  ${GREEN}[ok]${RESET} ${msg}`);
}

function warn(msg: string) {
  console.log(`  ${YELLOW}[warn]${RESET} ${msg}`);
}

async function preCacheSkillsCli(): Promise<void> {
  try {
    // npx is a .cmd shim on Windows; Node refuses to spawn .cmd/.bat without a
    // shell (EINVAL). All args here are fixed literals, so the shell is safe.
    const isWin = process.platform === "win32";
    await execFileAsync(isWin ? "npx.cmd" : "npx", ["--yes", SKILLS_NPX_SPEC, "--version"], {
      env: buildEngineEnv({}),
      timeout: 15_000,
      windowsHide: true,
      ...(isWin ? { shell: true } : {}),
    });
  } catch {
    warn("Skills CLI pre-cache failed (non-fatal)");
  }
}

function fail(msg: string) {
  console.log(`  ${RED}[missing]${RESET} ${msg}`);
}

function info(msg: string) {
  console.log(`  ${DIM}${msg}${RESET}`);
}

function prompt(question: string, defaultValue?: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const suffix = defaultValue ? ` ${DIM}(${defaultValue})${RESET}` : "";
  return new Promise((resolve) => {
    rl.question(`  ${question}${suffix}: `, (answer) => {
      resolve(answer.trim() || defaultValue || "");
      rl.close();
    });
    rl.on("close", () => resolve(defaultValue || ""));
  });
}

function whichBin(name: string): string | null {
  // Match the runtime's resolution (PATH + common bin dirs like ~/.local/bin),
  // not just PATH, so setup doesn't warn about an engine the gateway can find.
  return isInstalled(name) ? resolveBin(name) : null;
}

function runVersion(bin: string, env?: NodeJS.ProcessEnv): string | null {
  try {
    return execFileSyncCompat(bin, ["--version"], { encoding: "utf-8", timeout: 10_000, windowsHide: true, ...(env ? { env } : {}) }).trim();
  } catch {
    return null;
  }
}

function ensureDir(dir: string): boolean {
  if (fs.existsSync(dir)) return false;
  fs.mkdirSync(dir, { recursive: true });
  return true;
}

function ensureFile(filePath: string, content: string, mode?: number): boolean {
  if (fs.existsSync(filePath)) return false;
  safeWriteFile(filePath, content, mode !== undefined ? { mode } : undefined); // atomic + fsync (setup bootstrap)
  return true;
}

/**
 * Apply template placeholder replacements to file content.
 * Only applies to .md and .yaml files.
 */
function applyTemplateReplacements(
  content: string,
  replacements: Record<string, string>,
): string {
  let result = content;
  for (const [placeholder, value] of Object.entries(replacements)) {
    result = result.replaceAll(placeholder, value);
  }
  return result;
}

/**
 * Recursively copy template directory contents into dest, skipping files that already exist.
 * Applies template placeholder replacements to .md and .yaml files.
 * Returns list of created file paths.
 */
function copyTemplateDir(
  srcDir: string,
  destDir: string,
  replacements?: Record<string, string>,
): string[] {
  const created: string[] = [];
  if (!fs.existsSync(srcDir)) return created;

  fs.mkdirSync(destDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      created.push(...copyTemplateDir(srcPath, destPath, replacements));
    } else if (entry.name === ".gitkeep") {
      // skip .gitkeep — directory already created
      continue;
    } else if (!fs.existsSync(destPath)) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const ext = path.extname(entry.name).toLowerCase();
      if (replacements && (ext === ".md" || ext === ".yaml" || ext === ".yml")) {
        const content = fs.readFileSync(srcPath, "utf-8");
        safeWriteFile(destPath, applyTemplateReplacements(content, replacements)); // atomic + fsync (templated setup file)
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
      created.push(destPath);
    }
  }
  return created;
}

/**
 * Detect project context by scanning ~/Projects/ for common project indicators
 * and suggest relevant skills the user might want to install.
 */
function detectProjectContext(portalSlug: string): void {
  const projectsDir = path.join(os.homedir(), "Projects");
  if (!fs.existsSync(projectsDir)) return;

  const indicators: { check: (dir: string) => boolean; query: string; label: string }[] = [
    {
      check: (dir) => {
        try {
          return fs.readdirSync(dir).some((e) => e.endsWith(".xcodeproj"));
        } catch { return false; }
      },
      query: "ios swift xcode",
      label: "iOS",
    },
    {
      check: (dir) => fs.existsSync(path.join(dir, "Package.swift")),
      query: "ios swift xcode",
      label: "iOS/Swift",
    },
    {
      check: (dir) => fs.existsSync(path.join(dir, "Dockerfile")),
      query: "docker container",
      label: "Docker",
    },
    {
      check: (dir) => fs.existsSync(path.join(dir, ".github", "workflows")),
      query: "github actions ci",
      label: "GitHub Actions",
    },
    {
      check: (dir) => {
        try {
          return fs.readdirSync(dir).some((e) => e.startsWith("playwright.config"));
        } catch { return false; }
      },
      query: "playwright testing",
      label: "Playwright",
    },
    {
      check: (dir) => {
        const pkgPath = path.join(dir, "package.json");
        if (!fs.existsSync(pkgPath)) return false;
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          return deps != null && ("react" in deps || "next" in deps);
        } catch { return false; }
      },
      query: "react nextjs",
      label: "React",
    },
  ];

  const detected = new Map<string, string>(); // label → query

  try {
    const topLevel = fs.readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory());

    const projectDirs: string[] = [];
    for (const dir of topLevel) {
      const dirPath = path.join(projectsDir, dir.name);
      projectDirs.push(dirPath);
      // One level deeper for org-style folders (e.g. ~/Projects/Personal/foo)
      try {
        const subDirs = fs.readdirSync(dirPath, { withFileTypes: true })
          .filter((e) => e.isDirectory());
        for (const sub of subDirs) {
          projectDirs.push(path.join(dirPath, sub.name));
        }
      } catch {
        // ignore permission errors
      }
    }

    for (const projDir of projectDirs) {
      for (const ind of indicators) {
        if (detected.has(ind.label)) continue;
        if (ind.check(projDir)) {
          detected.set(ind.label, ind.query);
        }
      }
    }
  } catch {
    return;
  }

  if (detected.size > 0) {
    console.log("");
    for (const [label, query] of detected) {
      console.log(`  💡 Detected ${label} projects. Run ${DIM}${portalSlug} skills find ${query}${RESET} to discover relevant skills.`);
    }
  }
}

const DEFAULT_CONFIG = `cuttlefish:
  version: "${getPackageVersion()}"

gateway:
  port: 8888
  host: "127.0.0.1"
engines:
  default: claude
  claude:
    bin: claude
    model: claude-fable-5-1
    effortLevel: medium
  codex:
    bin: codex
    model: gpt-6-astra
  antigravity:
    bin: agy
    model: gemini-3.8-flash-medium
  grok:
    bin: grok
    model: grok-4.6
  pi:
    bin: pi
    model: ollama/gemma4:12b
  kiro:
    bin: kiro-cli
    model: auto
  hermes:
    bin: hermes
    model: openai-codex:gpt-5.5
  ollama:
    bin: ollama
    model: gemma4:26b
  kilo:
    bin: kilo
    model: default
  aider:
    bin: aider
    model: default
  vibe:
    bin: vibe-acp
    model: mistral-medium-3.5
  muse:
    bin: muse
# Model + capability registry — single source of truth for the UI selectors.
# Add a model here (id + label + capability flags); no code change needed.
# effortLevels gate the effort picker (empty = no effort support). Omit the block
# to synthesize a minimal registry from engines.<name>.model.
models:
  claude:
    default: claude-fable-5-1
    effortMechanism: claude-flag
    models:
      - { id: claude-fable-5-1, label: "Fable 5.1", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: claude-opus-5-5, label: "Opus 5.5", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: claude-opus-5, label: "Opus 5", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: opus, label: "Opus (latest alias)", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: claude-sonnet-5-5, label: "Sonnet 5.5", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: claude-sonnet-5, label: "Sonnet 5", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 1000000 }
      - { id: claude-haiku-5-5, label: "Haiku 5.5", supportsEffort: true, effortLevels: [low, medium, high] }
      - { id: claude-haiku-4-5, label: "Haiku 4.5", supportsEffort: true, effortLevels: [low, medium, high], contextWindow: 200000 }
  codex:
    default: gpt-6-astra
    effortMechanism: codex-config
    models:
      - { id: gpt-6-astra, label: "GPT-6 Astra", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max, ultra], contextWindow: 272000 }
      - { id: gpt-5.6-sol, label: "GPT-5.6 Sol", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max, ultra], contextWindow: 1000000 }
      - { id: gpt-5.6-terra, label: "GPT-5.6 Terra", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max, ultra], contextWindow: 1000000 }
      - { id: gpt-5.6-luna, label: "GPT-5.6 Luna", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max], contextWindow: 200000 }
      - { id: gpt-5.5, label: "GPT-5.5", supportsEffort: true, effortLevels: [low, medium, high, xhigh] }
      - { id: gpt-5.4, label: "GPT-5.4", supportsEffort: true, effortLevels: [low, medium, high, xhigh] }
      - { id: gpt-5.4-mini, label: "GPT-5.4 Mini", supportsEffort: true, effortLevels: [low, medium, high, xhigh], contextWindow: 200000 }
      - { id: gpt-5.3-codex-spark, label: "GPT-5.3 Codex Spark", supportsEffort: true, effortLevels: [low, medium, high, xhigh], contextWindow: 128000 }
  grok:
    default: grok-4.6
    effortMechanism: grok-flag
    models:
      - { id: grok-4.6, label: "Grok 4.6", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max] }
      - { id: grok-4.5, label: "Grok 4.5", supportsEffort: true, effortLevels: [low, medium, high, xhigh, max] }
  ollama:
    default: gemma4:26b
    effortMechanism: none
    models:
      - { id: gemma4:26b, label: "Gemma 4 26B", supportsEffort: false, effortLevels: [] }
  kilo:
    default: default
    effortMechanism: none
    models:
      - { id: default, label: "Kilo (auto)", supportsEffort: false, effortLevels: [] }
  aider:
    default: default
    effortMechanism: none
    models:
      - { id: default, label: "Aider (auto)", supportsEffort: false, effortLevels: [] }
  vibe:
    default: mistral-medium-3.5
    effortMechanism: none
    models:
      - { id: mistral-medium-3.5, label: "Mistral Medium 3.5", supportsEffort: false, effortLevels: [] }
      - { id: mistral-large-2.2, label: "Mistral Large 2.2", supportsEffort: false, effortLevels: [] }
      - { id: codestral-2.2, label: "Codestral 2.2", supportsEffort: false, effortLevels: [] }
      - { id: mistral-small-3.5, label: "Mistral Small 3.5", supportsEffort: false, effortLevels: [] }
  antigravity:
    default: gemini-3.8-flash-medium
    effortMechanism: none
    models:
      - { id: gemini-3.8-flash-high, label: "Gemini 3.8 Flash (High)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.8-flash-medium, label: "Gemini 3.8 Flash (Medium)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.8-flash-low, label: "Gemini 3.8 Flash (Low)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.7-flash-high, label: "Gemini 3.7 Flash (High)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.7-flash-medium, label: "Gemini 3.7 Flash (Medium)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.7-flash-low, label: "Gemini 3.7 Flash (Low)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.6-flash-high, label: "Gemini 3.6 Flash (High)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.6-flash-medium, label: "Gemini 3.6 Flash (Medium)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.6-flash-low, label: "Gemini 3.6 Flash (Low)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.1-pro-high, label: "Gemini 3.1 Pro (High)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: gemini-3.1-pro-low, label: "Gemini 3.1 Pro (Low)", supportsEffort: false, effortLevels: [], contextWindow: 1000000 }
      - { id: claude-sonnet-4-6, label: "Claude Sonnet 4.6 (Thinking)", supportsEffort: false, effortLevels: [], contextWindow: 200000 }
      - { id: claude-opus-4-6-thinking, label: "Claude Opus 4.6 (Thinking)", supportsEffort: false, effortLevels: [], contextWindow: 200000 }
      - { id: gpt-oss-120b-medium, label: "GPT-OSS 120B (Medium)", supportsEffort: false, effortLevels: [], contextWindow: 131072 }
modelFallback:
  enabled: true
  defaultMode: auto
  globalChain:
    - { engine: claude, model: claude-opus-5, effortLevel: max, reason: "COO fallback when Fable 5.1 cannot continue" }
connectors: {}
portal: {}

# External A2A federation is opt-in. When enabled, only named provides
# services in allowedServices are advertised or invokable. Generate a long,
# unique credential for each partner and keep config.yaml owner-readable only.
# See docs/a2a-federation.md for inbound and outbound examples.
a2a:
  enabled: false
  allowedServices: []
  clients: []

# ── Optional blocks (uncomment to customize) ──────────────────────────────
# MCP servers give employees browser, search, and custom tool access.
# mcp:
#   browser: { enabled: true, provider: playwright }
#   search:  { enabled: false, provider: brave }   # set true + add BRAVE_API_KEY
#   fetch:   { enabled: true }
# Per-session safety limits (can be overridden per-employee in their YAML).
# sessions:
#   maxDurationMinutes: 30
#   maxCostUsd: 10.00
# Cron alerting — route failed scheduled jobs to a connector channel.
# cron:
#   alertConnector: slack
#   alertChannel: "#alerts"

logging:
  file: true
  stdout: true
  level: info
`;

function defaultClaudeMd(portalName: string) {
  return `# ${portalName} AI Gateway

This is the ${portalName} home directory (~/.cuttlefish).
${portalName} orchestrates multiple AI engines.
`;
}

function defaultAgentsMd(portalName: string) {
  return `# ${portalName} Agents

Agents are configured via employees in the org/ directory.
`;
}

export async function runSetup(opts?: { force?: boolean }): Promise<void> {
  console.log("\nCuttlefish Setup\n");

  if (opts?.force && fs.existsSync(CUTTLEFISH_HOME)) {
    const safeHome = assertSafeDestructiveHome(CUTTLEFISH_HOME);
    console.log(`  ${YELLOW}[force]${RESET} Removing ${safeHome}...`);
    fs.rmSync(safeHome, { recursive: true, force: true });
    console.log(`  ${GREEN}[ok]${RESET} Removed ${safeHome}\n`);
  }

  // 1. Check Node.js version
  const nodeVersion = parseInt(process.versions.node.split(".")[0], 10);
  if (nodeVersion >= 24 && nodeVersion < 25) {
    ok(`Node.js v${process.versions.node}`);
  } else {
    warn(`Node.js v${process.versions.node} -- v24.x required by repo tooling`);
  }

  // 2. Check for claude binary
  const claudePath = whichBin("claude");
  if (claudePath) {
    ok(`claude found at ${claudePath}`);
  } else {
    fail("claude unavailable (missing or broken)");
    info("Install with: npm install -g @anthropic-ai/claude-code");
  }

  // 3. Check for codex binary
  const codexPath = whichBin("codex");
  if (codexPath) {
    ok(`codex found at ${codexPath}`);
  } else {
    fail("codex unavailable (missing or broken)");
    info("Install with: npm install -g @openai/codex");
  }

  // 4. Check for Antigravity binary
  const antigravityPath = whichBin("agy");
  if (antigravityPath) {
    ok(`agy found at ${antigravityPath}`);
  } else {
    fail("Antigravity unavailable (missing or broken)");
    info("Install the Antigravity CLI (agy).");
  }

  // 5. Check for grok binary
  const grokPath = whichBin("grok");
  if (grokPath) {
    ok(`grok found at ${grokPath}`);
  } else {
    fail("grok unavailable (missing or broken)");
    info("Install with: curl -fsSL https://x.ai/cli/install.sh | bash (or npm install -g @xai-official/grok)");
  }

  const piPath = whichBin("pi");
  if (piPath) {
    ok(`pi found at ${piPath}`);
  } else {
    fail("pi unavailable (missing or broken)");
    info("Install the Pi CLI.");
  }

  const kiroPath = whichBin("kiro-cli");
  if (kiroPath) {
    ok(`kiro-cli found at ${kiroPath}`);
  } else {
    fail("kiro unavailable (missing or broken)");
    info("Install kiro-cli, then authenticate it or set KIRO_API_KEY.");
  }

  // 4a. Check for hermes binary
  const hermesPath = whichBin("hermes");
  if (hermesPath) {
    ok(`hermes found at ${hermesPath}`);
  } else {
    fail("hermes unavailable (missing or broken)");
    info("Install the Hermes CLI: curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash");
  }

  // 4b. Check for ollama binary
  const ollamaPath = whichBin("ollama");
  if (ollamaPath) {
    ok(`ollama found at ${ollamaPath}`);
  } else {
    fail("ollama unavailable (missing or broken)");
    info("Install from: https://ollama.com/download");
  }

  // 4c. Check for kilo binary
  const kiloPath = whichBin("kilo");
  if (kiloPath) {
    ok(`kilo found at ${kiloPath}`);
  } else {
    fail("kilo unavailable (missing or broken)");
    info("Install with: npm install -g @kilocode/cli");
  }

  // 4d. Check for aider binary
  const aiderPath = whichBin("aider");
  if (aiderPath) {
    ok(`aider found at ${aiderPath}`);
  } else {
    fail("aider unavailable (missing or broken)");
    info("Install with: python -m pip install aider-install && aider-install (or: pipx install aider-chat)");
  }

  // 4e. Check for vibe's ACP entrypoint (the actual binary this engine spawns)
  const vibePath = whichBin("vibe-acp");
  if (vibePath) {
    ok(`vibe-acp found at ${vibePath}`);
  } else {
    fail("vibe-acp unavailable (missing or broken)");
    info("Install the Mistral Vibe CLI (see https://mistral.ai), then run `vibe --setup` to authenticate.");
  }

  const musePath = whichBin("muse");
  const museVersion = musePath ? runVersion(musePath, museEnvironment()) : undefined;
  const qualifiedMuse = museVersion ? MUSE_VERSION_PATTERN.test(museVersion) : false;
  if (qualifiedMuse) ok("Muse Code " + MUSE_VERSION + " found. Verify subscription with a browser login.");
  else if (musePath) warn("Muse Code " + MUSE_VERSION + " is required for Cuttlefish Muse sessions.");
  else info("Optional: install Muse Code from https://dev.meta.ai/docs/muse-code.");

  // 5. Loudly warn if NO engine is installed — the gateway will start, but it
  //     cannot run any session until at least one engine CLI is on PATH.
  if (!claudePath && !codexPath && !antigravityPath && !grokPath && !piPath && !kiroPath && !hermesPath && !ollamaPath && !kiloPath && !aiderPath && !vibePath && !qualifiedMuse) {
    console.log("");
    warn("No AI engine CLI found (claude, codex, antigravity, grok, pi, kiro, hermes, ollama, kilo, aider, vibe, or muse).");
    warn("The gateway will start, but sessions will fail until you install one above.");
  }

  // 6. Check auth / versions
  console.log("");
  if (claudePath) {
    const ver = runVersion(claudePath);
    if (ver) ok(`claude --version: ${ver}`);
    else warn("claude --version failed");
  }
  if (codexPath) {
    const ver = runVersion(codexPath);
    if (ver) ok(`codex --version: ${ver}`);
    else warn("codex --version failed");
  }
  if (antigravityPath) {
    const ver = runVersion(antigravityPath);
    if (ver) ok(`agy --version: ${ver}`);
    else warn("agy --version failed");
  }
  if (grokPath) {
    const ver = runVersion(grokPath);
    if (ver) ok(`grok --version: ${ver}`);
    else warn("grok --version failed");
  }
  if (piPath) {
    const ver = runVersion(piPath);
    if (ver) ok(`pi --version: ${ver}`);
    else warn("pi --version failed");
  }
  if (kiroPath) {
    const ver = runVersion(kiroPath);
    if (ver) ok(`kiro-cli --version: ${ver}`);
    else warn("kiro-cli --version failed");
  }
  if (hermesPath) {
    const ver = runVersion(hermesPath);
    if (ver) ok(`hermes --version: ${ver}`);
    else warn("hermes --version failed");
  }
  if (ollamaPath) {
    const ver = runVersion(ollamaPath);
    if (ver) ok(`ollama --version: ${ver}`);
    else warn("ollama --version failed");
  }
  if (kiloPath) {
    const ver = runVersion(kiloPath);
    if (ver) ok(`kilo --version: ${ver}`);
    else warn("kilo --version failed");
  }
  if (aiderPath) {
    const ver = runVersion(aiderPath);
    if (ver) ok(`aider --version: ${ver}`);
    else warn("aider --version failed");
  }
  if (vibePath) {
    const ver = runVersion(vibePath);
    if (ver) ok(`vibe-acp --version: ${ver}`);
    else warn("vibe-acp --version failed");
  }
  // A successful --version does NOT mean the engine is authenticated — the #1
  // silent fresh-install failure. Nudge the login step explicitly.
  if (claudePath || codexPath || antigravityPath || grokPath || piPath || kiroPath || hermesPath || ollamaPath || kiloPath || aiderPath || vibePath || qualifiedMuse) {
    warn("A successful --version does NOT mean the engine is logged in.");
    if (claudePath) info("First run? Launch `claude` once and use /login to authenticate.");
    if (codexPath) info("First run? Launch `codex` once and sign in to authenticate.");
    if (antigravityPath) info("First run? Launch `agy` once and sign in with Google.");
    if (grokPath) info("First run? Launch `grok` once to authenticate, or configure XAI_API_KEY.");
    if (piPath) info("First run? Launch `pi` once and configure a provider.");
    if (kiroPath) info("First run? Launch `kiro-cli` once to authenticate, or set KIRO_API_KEY.");
    if (hermesPath) info("First run? Launch `hermes` once to authenticate, or configure your API key.");
    if (ollamaPath) info("First run? Ensure Ollama is running and pull a model, e.g. `ollama pull gemma4:26b`.");
    if (kiloPath) info("First run? Launch `kilo` once and use /connect to add a provider and model.");
    if (aiderPath) info("First run? Set a provider API key for aider, e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY.");
    if (vibePath) info("First run? Run `vibe --setup` to authenticate with Mistral.");
    info("Do this before `cuttlefish start`, or sessions will fail silently.");
  }

  // 4b. Speech-to-text (mic) prerequisites — optional. The voice/mic flow on
  // /talk and /chat transcribes audio with whisper.cpp's `whisper-cli` plus
  // `ffmpeg` (to resample to 16kHz mono WAV). These are NOT required for the
  // gateway, text chat, or voice output — only mic input — so missing deps are
  // guidance, never a hard failure.
  console.log("");
  const whisperPath = whichBin("whisper-cli");
  const ffmpegPath = whichBin("ffmpeg");
  if (whisperPath && ffmpegPath) {
    ok("Speech-to-text (mic) ready -- whisper-cli + ffmpeg found");
  } else {
    warn("Speech-to-text (mic) unavailable -- mic input will be disabled (text + voice output still work).");
    if (!ffmpegPath) info("Install ffmpeg with: brew install ffmpeg");
    if (!whisperPath) info("Install whisper-cli with: brew install whisper-cpp");
    info("The transcription model is downloaded automatically from the app the first time you use the mic -- no manual fetch needed.");
  }

  // 5. Interactive setup (only when stdin is a TTY and config doesn't exist yet)
  const isFreshSetup = !fs.existsSync(CONFIG_PATH);
  const isInteractive = process.stdin.isTTY && isFreshSetup;

  // Keep setup branded to the canonical local instance.
  const defaultName = "Cuttlefish";

  let chosenName = defaultName;
  const installedEngines: SetupEngine[] = [
    claudePath ? "claude" : undefined,
    codexPath ? "codex" : undefined,
    antigravityPath ? "antigravity" : undefined,
    grokPath ? "grok" : undefined,
    piPath ? "pi" : undefined,
    kiroPath ? "kiro" : undefined,
    hermesPath ? "hermes" : undefined,
    ollamaPath ? "ollama" : undefined,
    kiloPath ? "kilo" : undefined,
    aiderPath ? "aider" : undefined,
    vibePath ? "vibe" : undefined,
    qualifiedMuse ? "muse" : undefined,
  ].filter((engine): engine is SetupEngine => Boolean(engine));
  let chosenEngine = selectSetupEngine(installedEngines);

  if (isInteractive) {
    console.log("");
    chosenName = await prompt("What should your AI assistant be called?", defaultName);

    if (installedEngines.length > 1) {
      const defaultEngine = selectSetupEngine(installedEngines);
      const engineAnswer = await prompt(`Preferred engine? (${installedEngines.join("/")})`, defaultEngine);
      chosenEngine = installedEngines.includes(engineAnswer as SetupEngine) ? engineAnswer as SetupEngine : defaultEngine;
    } else if (installedEngines.length === 1) {
      ok(`Using ${chosenEngine} as default engine (only engine installed)`);
    }
  }

  // 6. Create ~/.cuttlefish directory structure
  console.log("");
  const created: string[] = [];

  if (ensureDir(CUTTLEFISH_HOME)) created.push(CUTTLEFISH_HOME);

  // UPS-A3: this directory is about to hold the gateway token, connector
  // secrets and every transcript. Make it owner-only where we can, and say so
  // plainly where we cannot (Windows ACLs are reported, never rewritten).
  const ownerOnly = describeOwnerOnlyResult(CUTTLEFISH_HOME, ensureOwnerOnlyDirectory(CUTTLEFISH_HOME));
  if (ownerOnly) console.log(`${ownerOnly.level === "warn" ? "⚠️ " : "  "}${ownerOnly.message}`);

  // Copy or create config files.
  // DEFAULT_CONFIG (above) is the canonical default. `template/config.yaml` is an
  // optional override the installer prefers if present (none ships by default).
  const templateConfig = path.join(TEMPLATE_DIR, "config.yaml");
  const templateClaude = path.join(TEMPLATE_DIR, "CLAUDE.md");

  if (!fs.existsSync(CONFIG_PATH)) {
    let source = fs.existsSync(templateConfig)
      ? fs.readFileSync(templateConfig, "utf-8")
      : DEFAULT_CONFIG;
    // Stamp the current package version into the config
    source = source.replace(/version:\s*"[^"]*"/, `version: "${getPackageVersion()}"`);
    // Apply interactive choices
    source = source.replace(/default:\s*claude/, `default: ${chosenEngine}`);
    if (chosenName !== "Cuttlefish") {
      source = source.replace("portal: {}", `portal:\n  portalName: "${chosenName}"`);
    }
    ensureFile(CONFIG_PATH, source, 0o600); // holds plaintext connector secrets
    created.push(CONFIG_PATH);
  }

  // Read portal name from config for template replacements
  const portalName = (() => {
    try {
      const cfg = yaml.load(fs.readFileSync(CONFIG_PATH, "utf-8")) as any;
      return cfg?.portal?.portalName || "Cuttlefish";
    } catch { return "Cuttlefish"; }
  })();
  const portalSlug = portalName.toLowerCase().replace(/\s+/g, "-");

  const templateReplacements: Record<string, string> = {
    "{{portalName}}": portalName,
    "{{portalSlug}}": portalSlug,
  };

  const claudeMdPath = path.join(CUTTLEFISH_HOME, "CLAUDE.md");
  if (!fs.existsSync(claudeMdPath)) {
    let source = fs.existsSync(templateClaude)
      ? fs.readFileSync(templateClaude, "utf-8")
      : defaultClaudeMd(portalName);
    source = applyTemplateReplacements(source, templateReplacements);
    ensureFile(claudeMdPath, source);
    created.push(claudeMdPath);
  }

  // AGENTS.md is a symlink to CLAUDE.md: one canonical operating manual, zero
  // drift. claude reads CLAUDE.md, codex/agy read AGENTS.md → same content.
  // Fall back to a real copy where symlinks aren't available (e.g. Windows
  // without privilege). lstatSync (not existsSync) so a pre-existing symlink
  // is treated as present and not clobbered.
  const agentsMdPath = path.join(CUTTLEFISH_HOME, "AGENTS.md");
  let agentsExists = false;
  try { fs.lstatSync(agentsMdPath); agentsExists = true; } catch { /* missing */ }
  if (!agentsExists) {
    try {
      fs.symlinkSync("CLAUDE.md", agentsMdPath); // relative target → portable within ~/.cuttlefish
    } catch {
      // Symlinks unavailable: copy the CANONICAL manual (CLAUDE.md) so the
      // fallback always matches what claude reads.
      const source = fs.existsSync(claudeMdPath)
        ? fs.readFileSync(claudeMdPath, "utf-8")
        : defaultAgentsMd(portalName);
      ensureFile(agentsMdPath, source);
    }
    created.push(agentsMdPath);
  }

  // 6. Initialize SQLite database
  try {
    initDb();
    ok("Sessions database initialized");
  } catch (err) {
    // The registry is essential durable state; do not claim a usable setup when
    // it cannot open. Optional engine and skills checks remain advisory.
    throw new Error("Failed to initialize sessions database; repair it before starting the gateway", { cause: err });
  }

  // 7. Create cron/jobs.json (seed the disabled HR performance-review jobs from
  //    the template when present; they ship disabled so nothing fires by default).
  const cronTemplate = path.join(TEMPLATE_DIR, "cron", "jobs.json");
  const cronSeed = fs.existsSync(cronTemplate) ? fs.readFileSync(cronTemplate, "utf-8") : "[]";
  if (ensureFile(CRON_JOBS, cronSeed)) created.push(CRON_JOBS);

  // 8. Create cron/runs/
  if (ensureDir(CRON_RUNS)) created.push(CRON_RUNS);

  // 9. Create connectors/
  const connectorsDir = path.join(CUTTLEFISH_HOME, "connectors");
  if (ensureDir(connectorsDir)) created.push(connectorsDir);

  // 10. Create knowledge/
  const knowledgeDir = path.join(CUTTLEFISH_HOME, "knowledge");
  if (ensureDir(knowledgeDir)) created.push(knowledgeDir);

  // 11. Create tmp/
  if (ensureDir(TMP_DIR)) created.push(TMP_DIR);

  // Other standard dirs
  if (ensureDir(LOGS_DIR)) created.push(LOGS_DIR);

  // Copy template contents for docs, skills, and org (skips existing files)
  created.push(...copyTemplateDir(path.join(TEMPLATE_DIR, "docs"), DOCS_DIR, templateReplacements));
  created.push(...copyTemplateDir(path.join(TEMPLATE_DIR, "skills"), SKILLS_DIR, templateReplacements));
  created.push(...copyTemplateDir(path.join(TEMPLATE_DIR, "org"), ORG_DIR, templateReplacements));
  // Seed talk/ (AURA voice persona + card-reference sidecar). The persona points
  // the orchestrator at talk/card-reference.md, so both must land in ~/.cuttlefish/talk/.
  created.push(...copyTemplateDir(path.join(TEMPLATE_DIR, "talk"), path.join(CUTTLEFISH_HOME, "talk"), templateReplacements));
  // Seed orchestration/ (default matrix worker pool, roles, coordinator templates,
  // quotas). Loaded by loadDefaultOrchestrationConfig() when an operator sets
  // `orchestration.enabled: true`; without it, enabling orchestration errors with
  // "missing orchestration config file". copyTemplateDir skips existing files, so
  // re-running setup backfills this when older homes are upgraded.
  created.push(...copyTemplateDir(path.join(TEMPLATE_DIR, "orchestration"), ORCH_CONFIG_DIR, templateReplacements));

  // Copy skills.json manifest
  const templateSkillsJson = path.join(TEMPLATE_DIR, "skills.json");
  const destSkillsJson = path.join(CUTTLEFISH_HOME, "skills.json");
  if (fs.existsSync(templateSkillsJson) && !fs.existsSync(destSkillsJson)) {
    fs.copyFileSync(templateSkillsJson, destSkillsJson);
    created.push(destSkillsJson);
  }

  // Ensure dirs exist even if template had nothing to copy
  ensureDir(DOCS_DIR);
  ensureDir(SKILLS_DIR);
  ensureDir(ORG_DIR);

  // Create .claude/skills/ and .agents/skills/ with symlinks to skills/
  ensureDir(CLAUDE_SKILLS_DIR);
  ensureDir(AGENTS_SKILLS_DIR);

  if (fs.existsSync(SKILLS_DIR)) {
    const skillDirs = fs.readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    for (const name of skillDirs) {
      const relTarget = path.join("..", "..", "skills", name);
      for (const targetDir of [CLAUDE_SKILLS_DIR, AGENTS_SKILLS_DIR]) {
        const linkPath = path.join(targetDir, name);
        if (!fs.existsSync(linkPath)) {
          try {
            fs.symlinkSync(relTarget, linkPath);
          } catch {
            // ignore — may fail on some platforms
          }
        }
      }
    }
  }

  // Create .claude/settings.local.json for engine permissions
  const settingsPath = path.join(CUTTLEFISH_HOME, ".claude", "settings.local.json");
  if (ensureFile(settingsPath, JSON.stringify({
    permissions: {
      allow: [
        "Bash(npm:*)", "Bash(pnpm:*)", "Bash(node:*)", "Bash(cuttlefish:*)",
        "Bash(curl:*)", "Bash(cat:*)", "Bash(ls:*)", "Bash(mkdir:*)",
        "Bash(cp:*)", "Bash(mv:*)", "Bash(rm:*)", "Bash(git:*)",
        "Read", "Write", "Edit", "Glob", "Grep",
      ],
    },
  }, null, 2) + "\n")) {
    created.push(settingsPath);
  }

  // Pre-cache skills CLI for instant searches later; best-effort and bounded.
  await preCacheSkillsCli();

  // Detect project context and suggest relevant skills
  detectProjectContext(portalSlug);

  // 12. Print summary
  console.log("");
  if (created.length === 0) {
    ok("Everything already set up -- nothing to do");
  } else {
    ok(`Created ${created.length} item(s):`);
    for (const item of created) {
      info(item);
    }
  }

  console.log(`\n${GREEN}Setup complete.${RESET} Run ${DIM}cuttlefish start${RESET} to launch the gateway.\n`);
}
