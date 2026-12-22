<p align="center">
  <img src="assets/brand/cuttlefish_wordmark_horizontal.svg" alt="Cuttlefish" width="460" />
</p>

<p align="center"><b>Run your AI agents as a company.</b></p>

<p align="center">
  Cuttlefish is the orchestration layer that runs any agent CLI - Claude Code, Codex, Muse Code, Hermes, Grok, Ollama, Kilo, Aider - as interchangeable engines, and coordinates them as a company of AI employees:
  hierarchy, delegation, cron, skills, and connectors.<br/>
  It doesn't replace your agents. <b>It gives them an org chart.</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.23.9-7c3aed" alt="version 0.23.9" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7c3aed" alt="license: MIT" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A524%20%3C25-7c3aed" alt="node >=24 <25" />
  <img src="https://img.shields.io/badge/status-beta-7c3aed" alt="status: beta" />
</p>

<p align="center">
  <img src="assets/cuttlefish-showcase.gif" alt="Cuttlefish web dashboard" width="820" />
</p>

> **You bring the engines. Cuttlefish runs the company.**

---

## Why Cuttlefish?

You've already installed the best agent CLIs. Cuttlefish turns that pile of terminals into a coordinated team.

- **🎼 Conducts your agents - doesn't replace them.** Claude Code, Codex, Grok, Antigravity, Pi, Hermes, Kiro, Ollama, Kilo, Aider, Vibe, Muse Code - whatever's on your `PATH` becomes a Cuttlefish engine. Cuttlefish adds **zero** AI logic of its own ("bus, not brain"); all the intelligence is your engines'. When they get better, Cuttlefish gets better, for free.
- **🏢 An AI org you design in YAML.** Named employees with personas, ranks, and departments - and a reporting hierarchy of any depth. A COO delegates work to managers, managers to their reports. Real chain of command, not a flat pool of anonymous agents.
- **💸 Runs on your subscription, not a token meter.** Cuttlefish drives the *official* Claude Code CLI inside a real terminal, so Claude turns bill against your flat-rate Max/Pro subscription - a whole org grinding all day is a fixed monthly cost, not a surprise API invoice.
- **⏰ Works while you sleep.** Hot-reloadable cron schedules background research, content, monitoring, and support - output routed through your COO for review, then to you on Slack.
- **📦 Skills, connectors, and memory - shared across the org.** Reusable markdown playbooks every engine follows natively, Slack/WhatsApp connectors, and git-backed shared knowledge. The institutional layer a lone agent can't keep.

<p align="center">
  <img src="assets/chat.png" alt="Cuttlefish chat - an engineering agent diagnosing and fixing a flaky test" width="840" />
</p>
<p align="center"><sub>An agent on the Engineering team triages a flaky CI test, ships the fix, and opens a PR - streamed live in the dashboard.</sub></p>

---

## Quickstart

Meta Muse Code is an optional subscription-backed engine. See the [Muse setup and capability guide](docs/engines-muse.md).

> **Prerequisites:** Node.js **24** (the repo pins **24.13.0** via `.nvmrc` and declares `>=24 <25` in `package.json`), and at least one agent CLI installed **and signed in**. Source installs also need **pnpm 10+**. Package installation does not enforce the Node range (`engine-strict=false`); use the pinned runtime for native modules. Cuttlefish orchestrates engines and can't run a session without one.

Full install matrix (npm, Homebrew, GitHub archives, Windows): **[`docs/INSTALL.md`](docs/INSTALL.md)**.

> **Command notation.** Examples that begin with `cuttlefish` assume a packaged
> install. In a source checkout, use `pnpm cuttlefish` instead. For commands
> whose output will be parsed, use `pnpm --silent cuttlefish … --json` so
> pnpm's script banner does not share standard output with the JSON document.

### Source (works today on every platform)

```bash
# 1. Install from source
git clone https://github.com/cephalopod-ai/cuttlefish.git
cd cuttlefish
pnpm install
pnpm run setup    # builds all packages and initializes ~/.cuttlefish (probes your engines, writes config)

# 2. Install + sign in to at least one engine (example: Claude Code)
npm install -g @anthropic-ai/claude-code
claude            # run once, use /login, then quit

# 3. Start the gateway - opens the dashboard for you
pnpm cuttlefish start
```

### Windows (PowerShell)

```powershell
# Node 24 on PATH first (winget install --id OpenJS.NodeJS.LTS -e --version 24.13.0, or a Node 24 portable zip)
git clone https://github.com/cephalopod-ai/cuttlefish.git
cd cuttlefish
.\scripts\install.ps1 -FromSource -Force   # build, install to %LOCALAPPDATA%\Programs\cuttlefish, PATH shim, setup
# open a new terminal, then:
cuttlefish start
```

To build a **releasable win32-x64 zip** locally (same layout CI attaches to GitHub Releases):

```powershell
.\scripts\package-windows.ps1
# -> dist-release\cuttlefish-cli-<version>-win32-x64.zip
```

### Packaged installs (after a successful public release)

```bash
npm install -g cuttlefish-cli
cuttlefish setup
cuttlefish start
```

Each [GitHub Release](https://github.com/cephalopod-ai/cuttlefish/releases) that completes the release pipeline also ships prebuilt platform archives (Linux x64, macOS Apple Silicon, Windows x64) with native modules included; see **[`docs/INSTALL.md`](docs/INSTALL.md)** for the full asset table and Windows zip install steps.

Then open **[http://localhost:8888](http://localhost:8888)**, send your first message, and watch your COO delegate.

> **Package availability.** This tree is versioned `0.23.9`, the recovery
> release prepared for the incomplete `v0.23.7` publication and the unpublished
> `v0.23.8` candidate, but it has **not been tagged or published yet**. The
> newest installable packages are `cuttlefish-cli@0.23.6` on npm (also the
> Homebrew pin) and the `v0.23.6` GitHub Release platform archives; `v0.23.7`
> on GitHub carries no packages or archives. Once `v0.23.9` is published, its
> pipeline runs npm first, then platform archives and Homebrew, so verify the
> requested package or asset is listed before a pinned install.
> See [`docs/RELEASING.md`](docs/RELEASING.md) and
> [`docs/INSTALL.md`](docs/INSTALL.md).

> **`--version` ≠ signed in.** Cuttlefish drives the official engine CLIs, so authenticate each one *before* `cuttlefish start` (run `claude` → `/login`, run `codex` to sign in, etc.). Without this, sessions can't reach the models - the most common fresh-install gotcha.

Everyday commands (prefix with `pnpm` when running from a source checkout, e.g. `pnpm cuttlefish status`):

```bash
cuttlefish start      # start the gateway daemon (auto-opens the dashboard)
cuttlefish stop       # stop it
cuttlefish restart    # restart safely (detached; works even from inside a session)
cuttlefish status     # is the daemon running?
```

Cuttlefish uses `~/.cuttlefish` by default. Set `CUTTLEFISH_HOME` to use a
separate active home for lifecycle commands and `cuttlefish list`; concurrent
restart requests coalesce while the detached handoff is in progress.

---

## How it works

Cuttlefish is a **gateway daemon + web dashboard**. The daemon dispatches each task to an AI engine, manages connectors, runs scheduled cron jobs, and serves the dashboard at `localhost:8888`.

For the maintained implementation map, architecture notes, and validation ledger,
start with [`docs/INDEX.md`](docs/INDEX.md). The current diagrams live in
[`docs/IMPLEMENTATION_DIAGRAMS.md`](docs/IMPLEMENTATION_DIAGRAMS.md), including
the gateway/API/session/engine component map. The README intentionally links to
the maintained diagram source instead of carrying a second hand-maintained
architecture sketch.

Three ideas make Cuttlefish click:

1. **Engines** - any agent CLI you have installed, made interchangeable. Pick engine + model + effort per employee or per session.
2. **Employees** - YAML personas with a role and a place in the hierarchy. They're just files in `~/.cuttlefish/org/` you can read and edit.
3. **Delegation** - any session can spawn child sessions that report back. Your COO breaks a task down, fans it out to employees, and synthesizes the result.

---

## Engines: bring your own

Cuttlefish detects whichever agent CLIs are on your `PATH` and makes them interchangeable engines. Switch per session or per employee in the dashboard; engines whose binary isn't installed are simply hidden. Model discovery is best-effort: supported CLIs are queried at boot, while configured and conservative built-in catalogs keep other engines usable when discovery is unavailable.

An explicit `engines.<name>.bin` path must point to an executable that can start. A missing or unusable override marks that engine unavailable even when another installation exists on `PATH`. Onboarding explains how to recover when no engines are available and lets you finish setup without starting a chat.

| Engine | What it is | Install | Modes | Effort |
|--------|-----------|---------|-------|--------|
| **claude** | Anthropic Claude Code - first-party, subscription-friendly | `npm install -g @anthropic-ai/claude-code` | Chat (PTY + live stream) · CLI (xterm) | low / medium / high |
| **codex** | OpenAI Codex CLI | `npm install -g @openai/codex` | Chat · CLI (xterm) | low / medium / high / xhigh |
| **grok** | xAI Grok Build CLI | `curl -fsSL https://x.ai/cli/install.sh \| bash` (or `npm install -g @xai-official/grok`; run `grok` once to auth) | Chat · CLI (xterm) | low / medium / high / xhigh / max |
| **antigravity** | Antigravity CLI (`agy`) | see Antigravity docs | CLI (xterm) | - |
| **pi** | Pi coding agent CLI | see Pi CLI docs | Chat | - |
| **hermes** | NousResearch Hermes - open-source, model-agnostic agent | `curl -fsSL https://hermes-agent.nousresearch.com/install.sh \| bash` | Chat (ACP streaming) · CLI (xterm view) | - |
| **kiro** | Kiro headless CLI, with a local, estimated credit-usage gauge | see Kiro CLI docs | Chat (headless, no live terminal view) | configurable (`--effort`) |
| **ollama** | Local Ollama CLI driving a pulled local model | install from [ollama.com](https://ollama.com/download), then `ollama pull <model>` | Chat | - |
| **kilo** | Kilo Code CLI in autonomous terminal mode | `npm install -g @kilocode/cli` and run `kilo` once to `/connect` | Chat | - |
| **aider** | [Aider](https://aider.chat) AI pair-programmer | `python -m pip install aider-install && aider-install` (or `pipx install aider-chat`), then set a provider API key | Chat · CLI (xterm) | - |
| **vibe** | Mistral AI Vibe CLI - open-source, ACP-native | see [Mistral AI](https://mistral.ai), then run `vibe --setup` to authenticate | Chat (ACP streaming) | - |
| **muse** | Meta Muse Code - subscription-backed, pinned to CLI 1.4.25 | see the [Muse guide](docs/engines-muse.md), then run `muse login` | Chat (MSP streaming, text turns) | per model |

The picker shows real model names out of the box (Opus 5, GPT-6 Astra, Gemini 3.x…). Those labels live in your `config.yaml`, so a fresh install looks polished day one - while Grok, Pi, and Hermes report their model lists live at session start, and Aider surfaces the models for whichever provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) are present in the gateway env.

New installs use GPT-6 Astra as the Codex default. Existing homes keep explicit
model selections: to adopt Astra, set `engines.codex.model` and
`models.codex.default` to `gpt-6-astra`, and add its catalog entry if absent.
For a tier upgrade, change agent and fallback assignments once: Sol → Astra,
Terra → Sol, Luna → Terra. Keep the catalog ids unchanged so each model stays
selectable. Astra must be available to the signed-in Codex account; see the
[OpenAI model documentation](https://learn.chatgpt.com/docs/models).

New installs also list Claude Opus 5.5 (`claude-opus-5-5`) and offer the full
`claude --effort` range (`low` to `max`) on Fable 5.1, Opus 5.5, Sonnet 5 and Sonnet 5.5.
Claude has no live model discovery, so existing homes keep their `models.claude`
catalog: to use Opus 5.5 there, add its row from a fresh `cuttlefish setup`
template, and add `xhigh`/`max` to the other rows' `effortLevels` to expose them
in the picker.

> **Hermes cost note.** Unlike the subscription-wrapped engines, Hermes owns its own model loop and bills **per token** on the provider configured in `~/.hermes`. It streams over the Agent Client Protocol (ACP) and runs fully auto-approved. See [`docs/engines-hermes.md`](docs/engines-hermes.md).

<details>
<summary><b>How the Claude engine runs on your subscription</b> (the PTY details)</summary>

Cuttlefish drives the **real interactive `claude` binary inside a [node-pty](https://github.com/microsoft/node-pty) pseudo-terminal** - byte-for-byte identical to typing `claude` at your shell - so Anthropic's billing pipeline counts it against your Max/Pro subscription rather than your API credit pool. Session-lifecycle hooks report turn boundaries over loopback (no screen-scraping), the PTY's SSE stream is intercepted and forwarded word-by-word, and the dashboard's Chat ↔ CLI toggle is two views of that same PTY. Codex, Grok, and Pi use a simpler spawn-per-turn model; Hermes and Vibe stream over ACP - none of them need a PTY.

</details>

---

## The organization system

Employees are plain YAML files in `~/.cuttlefish/org/`. Each has a persona, a rank, a department, an engine, and a place in the hierarchy:

```yaml
name: research-lead
displayName: Research Lead
department: research
rank: manager
engine: claude
model: opus
reportsTo: chief-of-staff      # hierarchy of any depth
persona: |
  You lead market research. Break briefs into parallel sub-tasks,
  delegate to your analysts, and synthesize one clear answer.
```

Ranks (executive → manager → senior → employee) define default reporting lines; `reportsTo` overrides them for any depth you like. The COO delegates to managers, managers to their reports - and you watch the whole tree light up live.

<p align="center">
  <img src="assets/org-map.png" alt="Interactive org chart of AI employees across departments" width="900" />
</p>

Every department also has a **board**. Assign tickets to employees, watch work move across columns, and kick off an agent straight from a card.

<p align="center">
  <img src="assets/kanban.png" alt="Kanban board with tickets assigned to AI employees across columns" width="900" />
</p>

---

## Features

- **🔌 Twelve engines, one picker** - Claude Code, Codex, Grok, Antigravity, Pi, Hermes, Kiro, Ollama, Kilo, Aider, Vibe, Muse Code; pick engine + model + effort per session or per employee, switchable mid-chat.
- **🏢 AI org system** - employees, departments, ranks, managers, and a reporting hierarchy of any depth, all in editable YAML.
- **🧩 Real delegation** - parent/child sessions with completion callbacks and a COO-review pattern that filters noise before it reaches you.
- **⏰ Cron scheduling** - hot-reloadable background jobs with run history and optional failure alerts.
- **📦 Skills** - reusable markdown playbooks auto-synced into the underlying CLIs; install community skills with one command.
- **💬 Connectors** - Slack (threads + ✅ reaction approvals), WhatsApp, Twilio SMS, and inbound IMAP inbox polling/inspection.
- **🌐 Web dashboard** - project/session Team feeds, a global Management feed, chat, interactive org map, kanban boards, cron visualizer, usage & limits, activity logs, skills catalog, and settings.
- **🖥️ Chat or raw terminal** - toggle any session between rendered chat and a live `xterm` view of the engine.
- **📎 Attachments** - drag, drop, or paste files and images into chat; passed through to the engine and rendered inline.
- **🎙️ Voice** - push-to-talk dictation with local Whisper and chat read-aloud with streaming TTS.
- **💰 Cost governance** - per-employee monthly budgets and per-session cost/time caps.
- **🗂️ Orchestration Command Center** - a durable, provider-neutral run scheduler with queue pause/resume, dual-lane (cross-provider) competition runs, worktree-isolated execution, recovery/requeue, and a dedicated operations dashboard.
- **🧾 Traceability & provenance** - a persistent run ledger and artifact-lineage store record what ran, on which engine, and what it produced, so outputs can be traced back to their originating session and inputs.
- **✅ Approval gates** - human approve/reject checkpoints surfaced in the dashboard (and via Slack ✅ reactions) before sensitive actions proceed.
- **🔄 Hot-reload & self-modification** - edit config, cron, org, or skills and the daemon reloads live; agents can edit those files too.
- **🔗 MCP support** - connect engines to any MCP server, with per-employee allow-lists.

Cuttlefish auto-configures MCP servers for every engine session - no per-engine setup. Add one to `~/.cuttlefish/config.yaml`:

```yaml
mcp:
  browser:
    enabled: true
    provider: playwright   # built-in Browser automation
  search:
    enabled: true
    provider: brave
    apiKey: ${BRAVE_API_KEY}
  custom:
    my-database:
      command: npx
      args: ["-y", "@my/mcp-server-postgres@<reviewed-version>"]
      env:
        DATABASE_URL: ${DATABASE_URL}
```

Full server catalog, per-employee opt-out/allow-lists, and env-secret handling: **[MCP guide](packages/cuttlefish/template/docs/mcp.md)**.

## Lineage and credit

Cuttlefish is forked from [`repo-makeover/jinn`](https://github.com/repo-makeover/jinn), itself a substantial rework of the original [`hristo2612/jinn`](https://github.com/hristo2612/jinn). Both remain the technical lineage and MIT-licensed basis for this work, and we gratefully credit their authors.

Where Jinn established the core idea - a lightweight gateway that orchestrates agent CLIs as an AI organization - Cuttlefish keeps that layer lightweight ("bus, not brain") and invests its divergence in **traceability, provenance capture, and governance**: a persistent run ledger and artifact-lineage store, human approval gates and budget caps, machine-readable governance metadata, a hardened durable orchestration scheduler, and stricter file/network/secret boundaries. The source-grounded fork diff lives in [`docs/UPSTREAM_DIFF_BASELINE.md`](docs/UPSTREAM_DIFF_BASELINE.md).

---

## What people build with Cuttlefish

- **A Slack bot that actually ships work** - @mention an employee, it codes, and reports back in-thread.
- **An always-on content pipeline** - cron jobs research, draft, fact-check, and publish on a schedule, reviewed by a COO.
- **A support desk** - inbound tickets triaged by an employee, with human ✅ approval before any reply goes out.
- **A research org** - a manager fans a question out to analysts in parallel, then synthesizes one answer.

---

## Configuration

Cuttlefish reads `~/.cuttlefish/config.yaml`:

```yaml
gateway:
  port: 8888
  host: "127.0.0.1"
  # /api/files/read is limited to these roots by default.
  # Omit to allow only ~/.cuttlefish plus Cuttlefish-managed file/upload directories.
  fileReadRoots:
    - "/path/to/project"
  # Unsafe escape hatch for single-user local installs only.
  allowArbitraryFileRead: false

engines:
  default: claude        # claude | codex | grok | antigravity | pi | hermes | kiro | ollama | kilo | aider | vibe | muse
  claude:
    bin: claude          # binary on your PATH (override to point elsewhere)
    model: claude-fable-5-1
    effortLevel: medium
  codex:
    bin: codex
    model: gpt-6-astra
  antigravity:
    bin: agy
    model: gemini-3.8-flash-medium
  ollama:
    bin: ollama
    model: gemma4:26b
  kilo:
    bin: kilo
    model: default

connectors:
  slack:
    ignoreOldMessagesOnBoot: true
  # Twilio account credentials stay in a local .env, never config.yaml.
  # See docs/TWILIO_SMS.md for the webhook and allowlist setup.
```

- **Engines** point at a CLI `bin` and a default `model`; `engines.default` selects which one new sessions use.
- **Ollama and Kilo are deliberately demoted in auto-selection.** Cuttlefish detects and exposes them everywhere, but setup and fallback ordering prefer the existing first-party agent CLIs unless you explicitly choose Ollama/Kilo or they are the only installed engines.
- **Cron jobs** live in `~/.cuttlefish/cron/jobs.json` (hot-reloaded).
- **Employees** live as YAML files in `~/.cuttlefish/org/` (registry rebuilds on change).
- **Skills** live in `~/.cuttlefish/skills/<name>/SKILL.md`.
- **External knowledge export** is optional and provider-neutral: default installs
  stay local-only, while `knowledge.sink.type` can be `noop`, `jsonl`, or
  `webhook`, and `knowledge.readProvider.type` can stay `none` or use a generic
  `webhook` lookup provider.

Everything is human-readable files you own - `cat` it, edit it, commit it. Set
`CUTTLEFISH_HOME` before invoking the CLI to use an isolated runtime home;
lifecycle commands and `cuttlefish list` use that same active home.

### Run limits and upgrade notes

**Check existing session limits before restarting.** The 0.3.0 migration supplied
30 minutes and $10 in some configurations. The gateway now enforces positive
values already present in `sessions.maxDurationMinutes` and `sessions.maxCostUsd`.
Omit either setting or set it to zero to disable that limit.

```yaml
sessions:
  maxConcurrentRuns: 12
  maxDurationMinutes: 0
  maxCostUsd: 0
budgets:
  employees:
    writer: 25
```

- Dashboard, connector and cron turns share the run cap. Waiting for a provider
  quota reset frees a slot. Retries wait for capacity again.
- Duration counts cumulative engine time per session, excluding time queued or
  waiting for quota. The gateway asks interruptible engines to stop at the limit.
  Other engines can finish before the gateway records the timeout.
- Session cost uses lifetime reported USD. Employee limits apply to charges
  recorded in the current UTC calendar month. The example gives `writer` a $25
  monthly budget. Zero disables an employee limit. Charges arrive after an
  attempt, so work already in flight may exceed a limit.
- Dated charges and engine time start with this upgrade. Existing lifetime totals
  remain available. The gateway cannot reconstruct earlier monthly spending or
  active time from those totals.

### External A2A federation

Cuttlefish can expose an explicitly allowlisted subset of employee `provides`
services and invoke explicitly configured remote skills using A2A 1.0 over
HTTP+JSON. The adapter translates at the gateway boundary; Cuttlefish sessions,
collaboration events, approvals, and artifact lineage remain the source of
truth. Federation is off by default and requires per-peer credentials and
allowlists. See [A2A Federation](docs/a2a-federation.md) for setup, security
controls, supported operations, and current transport limits.

---

## Roadmap

Cuttlefish is in active development. Shipped recently: the orchestration Command Center, approval gates, the run ledger and artifact-lineage provenance stores, twelve-engine support, engine and model fallback chains, default-on gateway authentication, file attachments, internal agent-to-agent messaging, opt-in external A2A HTTP+JSON federation, shared memory, and live streaming. On deck:

- **Engines** - deeper local-model support (llama.cpp and richer local-agent adapters).
- **Connectors** - iMessage, outbound email/reply workflows, generic webhooks.
- **Dashboard** - per-employee cost analytics, deeper orchestration run analytics.
- **Platform** - publishing `v0.23.9` to npm and Homebrew, installable plugins, multi-user roles, Docker image.
- **Skills** - community marketplace, versioning, scaffolding templates.

Confirmed defects and open work are tracked in the [TODO ledger](docs/TODO_LEDGER.md).

Want to suggest something? [Open an issue](https://github.com/cephalopod-ai/cuttlefish/issues).

---

## Development

```bash
git clone https://github.com/cephalopod-ai/cuttlefish.git
cd cuttlefish
pnpm install
pnpm run setup   # one-time: builds all packages and creates ~/.cuttlefish
pnpm dev         # gateway (:8888) + Vite dev server (:5888) with hot reload
```

Open **[http://localhost:5888](http://localhost:5888)** - Vite proxies `/api` and `/ws` to the gateway.

> **Prerequisites:** Node.js **24.13.0** (pinned via `.nvmrc`; native modules such as `better-sqlite3` depend on the Node ABI), pnpm 10+, and at least one signed-in engine CLI. See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for the full setup and [the user manual](docs/USER_MANUAL.md) for persistence and recovery.

---

## License

[MIT](LICENSE)

## Contributing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for setting up your environment and submitting pull requests.
