# Changelog

## [Unreleased]

### Added

- Added the optional Meta Muse Code subscription engine with MSP streaming, exact
  native resume, employee dispatch, and account allowance reporting when Muse
  supplies it. Dispatch requires a verified subscription and native sandbox.
- Fresh setups also list GPT-6.1 Sol, GPT-6 Sol and Grok 4.7. Defaults are
  unchanged, and existing configs are not rewritten.

### Fixed
- **Tool-call policy covers large calls.** The gateway refused hook payloads over
  64 KB and the hook relay treated that as approval, so a padded Bash command or
  a large `Write` skipped every check, including the one protecting
  `config.yaml`. Payloads up to 32 MB are now checked, and a larger tool call is
  blocked. Control-plane paths also match regardless of letter case and cover
  `NotebookEdit`.
- **Replies no longer block an inbox.** An email whose `References` header named
  exactly one message failed the whole poll, every time. A message that cannot
  be read is now recorded as an error while the rest are processed.
- **Attachments with the same name are all kept.** Files attached to a new chat
  overwrote each other when they shared a name, as pasted screenshots do.
- **Messages that start with a dash work.** Claude, Codex, Grok, Kiro and Pi read
  a message such as a bullet list as a command-line option and failed the turn.
- **Rate-limit fallback uses a model its engine has.** Follow-up turns passed the
  original engine's model to the fallback engine. The original model returns
  with the original engine.
- **Graceful restarts keep interrupted work.** A turn stopped by shutdown was
  saved as idle, so it was not offered for resume, and the next queued message
  could start an engine that outlived the gateway.
- **Stale PID files no longer reach unrelated programs.** After a crash or reboot,
  startup, `stop` and `nuke` could signal whichever program had received a
  recorded PID, and a reused PID in `daemon.lock` prevented startup.
- **Scheduled runs pick the right model and report timeouts.** A run could send
  one engine's model to another, kept using old configuration after a reload,
  and sent no alert when it timed out.
- A mention inside a Slack thread starts one turn instead of two. WhatsApp keeps
  reconnecting after a failed attempt and reports a dropped connection.
- Non-ASCII engine output split across reads is no longer corrupted. Hermes and
  Vibe processes end after 30 idle minutes instead of accumulating.
- A turn that fails during preparation stays failed instead of returning to
  "running". File transfer by id finds session uploads.
- Employee `cliFlags` can no longer disable the Codex sandbox.
- **Worktree exports keep non-UTF-8 text intact.** A patch from an isolated or
  dual-lane run replaced bytes in files such as Latin-1 sources, passed its own
  digest check, and the worktree was then removed. Patches are now handled as
  bytes throughout. `cuttlefish worktree diff` prints the exact patch, so its
  output can be redirected to a file and applied. A dual-lane run with such
  files that was awaiting selection during the upgrade is refused and must be
  compared again.
- **Personal Git settings no longer change worktree patches.** Settings such as
  `diff.noprefix`, `diff.context=0` and `color.ui=always` produced exports that did
  not apply. `apply.whitespace=fix` silently altered files during a dual-lane
  apply, and `status.showUntrackedFiles=no` let existing untracked files be
  credited to a worker. The gateway now sets these options itself.
- Protected worktree output before dispatch, preserved the other lane's work
  after a failure, and refused partial Git application and inconsistent archives.
- Kept approval resumes on the employee review path, preserved active waits
  and withdrew pending reminders for reports already consumed.
- Corrected nested delegation outcomes, failed mail replay, recovery counts
  and missing messages at the boundary between feed pages.
- Scheduler claims, retries, lease stops and board assignment checks now
  follow the active work. Reviewed employee turns publish after the verdict.
- Child reports track the specific delivery. Paused mail and A2A follow-ups
  remain retryable. Deferred checkpoints retain a pending decision.
- Stale HR edits and project deletion with pending approvals are refused.
  Management conversations stay in scope and assessments check policy changes.
- Isolated work exports a patch before cleanup. Dual-lane integration
  checks reviewed content, archives the other lane and guards repeat apply.
- Scheduled runs preserve employee identity and settle once. Hermes and Vibe
  restore employee instructions when resume falls back to a new session.
- **Muse answers cut by the host now fail the turn.** A final answer that
  Muse reported as `truncated` was returned as the complete result. The turn
  now fails and keeps the received text as partial output.
- **Muse streams deltas without a field path.** MSP defines an absent
  `item/delta` field as `text`; those deltas were dropped, so the answer only
  appeared when the item completed.
- **Refreshed Muse approval requirements are denied.** `approval/updated` has
  no turn ID, so every refresh was ignored and the turn waited for the
  three-minute inactivity timeout. Refreshes for an approval that the turn
  already received are now denied.
- **Muse no longer drops discovered models after five minutes.** The live
  catalog was replaced by the static fallback when it expired, so new sessions
  and employee edits rejected discovered model IDs until an operator refreshed
  engines. The catalog stays in use while one background rediscovery runs.
  Discovered `none` and `ultra` effort tiers are kept.
- **Cuttlefish no longer updates the pinned Muse build.** The launcher's
  hourly self-update, which deletes the previous build, also ran for
  Cuttlefish's own probes. Muse processes started by Cuttlefish now set
  `MUSE_NO_AUTO_UPDATE=1`.
- **Stopping a Muse turn ends its process immediately.** Cancellation and
  shutdown waited for the turn's cleanup, which could still be waiting up to
  five seconds on a CLI preflight.
- **Smaller Muse fixes.** The prompt limit is measured after JSON escaping, so
  an oversized prompt is rejected before Muse is started. The MCP refusal names
  the `mcp: false` setting. The version probe no longer writes Muse's stderr
  to the gateway's stderr.
- **`cuttlefish migrate` refuses engines it cannot drive.** Engines other than
  Claude, Codex, Grok, Kilo and Ollama received Claude's
  `--dangerously-skip-permissions` arguments. Migrate now stops and leaves the
  staged files in place.
- **A department board save no longer deletes tickets it did not mention.**
  `PUT /api/org/departments/:name/board` kept omitted tickets only when they
  came from a session, so a save whose only ticket was rejected answered
  `status: "partial"` and emptied the board, bypassing the recycle bin.
  Omitted tickets are now always kept. Only ids in `deletedIds` are removed,
  and they go to the recycle bin. The dashboard already sent `deletedIds` for
  every delete and move.
- **Unknown commands are reported as unknown commands.** `cuttlefish strat`
  said "too many arguments. Expected 0 arguments" because the root help action
  took the word as an argument. It now says `unknown command 'strat'` and
  suggests `start`. `cuttlefish status extra` still names `status`.
- **Onboarding requires an operator name.** The first wizard step advanced
  with a blank name and saved no name at all. Next now stays disabled until a
  non-blank name is entered, and the trimmed name is saved.
- **Operator messages no longer land in an inbound A2A task.** A2A task
  sessions are created on the management lane with `source: "web"`, so the
  management and team pickers could choose one as an employee's latest thread.
  The operator's message then ran inside the partner's task, and the reply was
  projected back to the external partner as the task result. Both pickers now
  skip A2A task sessions.
- **External A2A cross-requests report back to the requesting agent.** An
  outbound request that completed, failed, or was refused never called the
  parent-session callback that internal cross-requests use, so the requester
  was never woken and no leader-ack was armed. Every settled exit now notifies
  the requester. A remote INPUT_REQUIRED still leaves the request `waiting`.
- **A local stop no longer discards a remote result that won the race.** A
  conformant peer answers a cancel on an already-finished task with
  TaskNotCancelable. That cancel was retried until reconciliation gave up and
  the session was marked `error`, losing the completed output. A refused
  cancel now reads the task back and settles on its terminal state.
- **A Fable worker no longer escalates down a tier.** Claude Fable was missing
  from the built-in model ladder, so escalation treated the most capable model
  as an unknown tier-0 model and moved a stalled Fable worker to Sol or Sonnet.
  Fable now sits in the top tier and recovers sideways to another provider's
  top-tier model.
- **Opus 5.5 turns are costed at its own rate.** A `claude-opus-5-5` session
  had no price row and was costed at the unknown-model default (about 3.75x
  its real $4/$20 per million tokens), which tripped execution cost caps early.
  The `fable` alias had the same gap.
- **`cuttlefish status` shows gateway details again.** Since gateway auth became
  the default, the CLI's unauthenticated probe of `/api/status` was answered
  401 and silently dropped the port and session lines. `status` now reads the
  daemon's runtime record (`gateway.json`) for the live port, host, and
  operator token, so it reports the port a `start -p` override actually bound
  and the session counts, and says plainly when the gateway is not answering.
- **Security reviews cannot be attributed to the wrong command.** The
  security-reviewer runs on one standing session reused for every checkpoint.
  Reading "its last reply" republished the previous review whenever a turn
  produced nothing new, and two checkpoints opening at once could put both
  commands in front of a single reviewer turn. Reviews are now serialized and
  the reply is watermarked, so a review that produced nothing publishes nothing.
- **A delegated worker's report is no longer lost when its engine dies.** When a
  turn settles while background agents are still working, the report is held
  until that work drains. If the engine dies first, the drain signal never
  arrives — the report used to wait forever. It is now delivered after a bounded
  wait, with a warning.
- **Reviewer independence is visible.** A mid_pair review records whether the
  reviewer actually differed from the implementer's engine and model. With no
  reviewer override configured the two are the same, so an approval is a second
  sample from one model rather than a second opinion; sessions now say which one
  it was.
- **Review packets say when they were truncated.** A long implementer summary is
  clamped with a marker naming the child session instead of being cut silently,
  so a reviewer can tell an amputated summary from a complete one.
- **Engine names have one source.** The config validator no longer keeps its own
  copy of the engine list. Allowed `engines.*` keys, the `models.<engine>` gate,
  the `engines.default` error text, and the config type unions all derive from
  the canonical `ENGINE_NAMES`, so the validator and the message it prints can
  no longer disagree about which engines are legal.
- **Two high Browserslist advisories** (GHSA-c83g-rgw3-j3cx,
  GHSA-73wf-gq98-2v4g) resolved through a workspace override. Development tree
  only; the production audit was already clean.

### Changed
- **Claude Opus 5.5 and the full Claude effort range.** Fresh configuration
  lists Opus 5.5 (`claude-opus-5-5`, 1M context) and offers `xhigh` and `max`
  on Fable 5.1, Opus 5.5 and Sonnet 5, matching the effort levels
  `claude --effort` accepts. A synthesized Claude registry (no `models.claude`
  block) offers the same range. The top escalation tier tries Opus 5.5 before
  Opus 5. The `opus` alias expands to Opus 5.5 when the registry lists it and to
  Opus 5 otherwise, and the new `fable` alias expands to Fable 5.1 or Fable 5.
  Defaults, the shipped `claude-opus-5` fallback rung, and the delegated-authority
  model allowlist are unchanged.
- **Orchestration roles can declare what they are.** `roles.yaml` accepts an
  optional `kind:` — `implementer`, `reviewer`, `independent_reviewer`,
  `adversarial_reviewer`, `architect`, `qa` — and it is authoritative when
  present. This replaces guessing from the role id, which misfired in both
  directions: a role named `preview-generator` was silently given read-only
  reviewer treatment because its id contains "review", and a role named
  `verifier` matched nothing, so the cross-family reviewer policy quietly did
  not apply. An explicitly empty `kind: []` means "none of these kinds". Roles
  that omit `kind` keep their existing behavior unchanged; the shipped template
  now declares its kinds.

## [0.23.9] - 2026-09-03

Cuttlefish 0.23.9 publishes the accumulated A2A, Vibe, security, reliability,
and architecture work from the unpublished 0.23.8 candidate, then adds a
provider-driven CLI/model compatibility refresh. It supersedes the incomplete
`v0.23.7` publication and the never-published `v0.23.8` candidate.

### Engine and Model Compatibility
- **Current model catalogs.** Fresh configuration now uses Claude Fable 5.1,
  Gemini 3.8 Flash Medium, Grok 4.6, and the exact `gemma4:26b` Ollama tag.
  Antigravity's Gemini 3.8/3.7/3.6 identifiers match `agy models`, and the
  Grok catalog includes the provider-listed 4.6 and 4.5 models.
- **Provider-authoritative discovery.** Codex, Antigravity, Grok, and Ollama
  model refreshes are bounded and provider-driven. When live Codex or Grok
  discovery succeeds, stale configured IDs omitted by the CLI are no longer
  appended back into the registry.
- **Ollama completion filtering.** Discovery preserves exact local model tags,
  reads bounded `ollama show` metadata, records context length, and excludes
  embedding-only models from completion selection.
- **Complete setup coverage.** Setup now seeds and probes all 11 registered
  engine adapters, including Antigravity, Pi, and Kiro, while continuing to
  hide optional CLIs that are not installed.

### Included from the 0.23.8 Candidate
- Bidirectional A2A Protocol 1.0 HTTP+JSON federation with authenticated,
  service-allowlisted inbound and outbound routing, durable restart recovery,
  bounded task projection, approval preservation, and hardened SSRF/origin
  handling.
- Mistral Vibe as a first-class ACP engine; focused gateway route and
  configuration-schema modules; dependency, MCP-cleanup, and chat-scroll
  maintenance described in the 0.23.8 candidate notes below.

## [0.23.8] - 2026-09-02

Cuttlefish 0.23.8 was prepared but never tagged or published. Its bidirectional
A2A Protocol 1.0 federation, Vibe engine, network/operator hardening, recovery,
data-integrity, and gateway-architecture work is incorporated into v0.23.9.

### Features
- **A2A Protocol 1.0 federation.** An opt-in HTTP+JSON adapter now supports
  authenticated Agent Card discovery, inbound task execution and streaming,
  outbound allowlisted peers, and cross-department service routing through
  remote A2A agents. Multipart text, structured data, bounded raw files, and
  read-only URL references retain lineage without exposing server paths.
- **Vibe engine (Mistral AI).** Cuttlefish now drives Mistral's `vibe` CLI as
  a first-class engine via its dedicated `vibe-acp` stdio entrypoint — real
  Agent Client Protocol, the same shape as the Hermes engine and sharing its
  `HermesRpc` transport and permission auto-approve behavior. Setup exposes
  Vibe alongside the other engines; like every engine, it appears only when
  `vibe-acp` is on your `PATH`. See `packages/cuttlefish/src/engines/vibe-acp.ts`.

### Security
- A2A federation keeps inbound clients in per-client service allowlists,
  denies operator-authority delegation, masks approval details, exports
  generated files as metadata only, confines outbound credentials to exact
  HTTPS origins, validates redirects, blocks private-network SSRF, and pins
  DNS results through connection setup.
- Server-side file fetches now pin each DNS-validated address into an Undici
  dispatcher while preserving the original hostname for HTTP/TLS, closing the
  DNS-rebinding gap across initial and redirected requests.
- Homebrew workflow input is treated as data, exact numeric SemVer is required,
  and write credentials are introduced only for the final push step. Secret
  scanning now runs a pinned Gitleaks CLI without an organization license.
- Vulnerable transitive `brace-expansion` releases are overridden to patched
  `1.1.18` and `5.0.9` versions.

### Reliability and Architecture
- A2A task storage applies owner/context pagination in SQLite and bounds live
  status projection. Outbound cross-request checkpoints, deduplicated progress
  persistence, cancel intent, and startup recovery close daemon-restart windows
  without replaying remote work unless a peer explicitly guarantees message-ID
  deduplication.
- Chat threads distinguish resize-induced scroll drift from user read-up intent,
  keeping a pinned thread at the bottom when the viewport or mobile keyboard
  changes height.
- Org and session-write routes now delegate mutation, approval, board, queue,
  deletion, creation, and dispatch state machines to focused gateway services;
  a source boundary test prevents those primitives from returning to routers.
- MCP secret-bearing temp-config cleanup and stale-directory sweep failures now
  emit non-secret-bearing warnings instead of disappearing silently.
- Configuration validation is split into focused schema modules behind the
  existing facade, preserving public configuration behavior while reducing
  change coupling.

## [0.23.7] - 2026-08-12

Cuttlefish 0.23.7 is a security and reliability maintenance release. It
closes gateway trust-boundary gaps, isolates agent work from control-plane
state, repairs lifecycle and scheduling races, makes destructive deletion
atomic, improves CLI and dashboard behavior, and completes the Windows 11 x64
runtime path accumulated since 0.23.6.

### Security
- Gateway authentication is now required by default on loopback and network
  binds. Interactive `cuttlefish start` opens the dashboard with a short-lived,
  single-use launch capability; loopback location alone can no longer mint an
  administrator session. Manual browsers use normal pairing, and
  `gateway.authDisabled` is the explicit opt-out.
- Delegated operator authority and direct-human claims now require an
  authenticated administrator principal. Scoped agents cannot grant
  themselves approval authority or override their server-selected engine,
  model, workspace profile, or working directory.
- Implicit, fallback, and retry sessions use server-owned workspaces outside
  the Cuttlefish control home, closing the audited gateway paths that exposed
  configuration, tokens, and databases as an agent workspace.
- Connector, email, and persisted-history content now uses random prompt
  boundaries and neutralizes reserved markers so external text cannot close
  its untrusted envelope early.
- Email auto-ingest now requires an exact trusted receiver/authserv ID and an
  aligned DMARC pass; duplicate or ambiguous authentication results fail
  closed. Deployments must have the border MTA strip inbound
  `Authentication-Results` and stamp its own trusted result.
- Session-scoped project, management, and ticket-session reads were tightened;
  static dashboard responses now include CSP, clickjacking, and MIME-sniffing
  protections; the Homebrew workflow no longer interpolates an untrusted
  branch value into shell source.

### Reliability and Data Integrity
- `cuttlefish start` is idempotent when a healthy gateway already owns the
  configured port. Detached `--port` overrides survive daemon launch, startup
  waits for readiness instead of reporting false success, and Unix ownership
  detection considers listening sockets rather than unrelated clients.
- Per-session dispatch ordering now precedes global capacity acquisition.
  Orchestration holds require explicit workers, and hold cancellation or
  expiry wakes queued work without another resource event.
- Cron timeout state remains authoritative until engine settlement: overlap
  protection stays engaged, one `timed_out` result is recorded, late
  finalizers cannot overwrite it, and the dashboard renders the timeout.
- Failed email ingest remains unread, and attachment persistence rolls back
  registry rows and files as a unit after partial failure.
- Fixed Claude idle-spawn ownership, continuation compare-and-swap, stale-run
  recovery, checkpoint resume, cron-edit, transport-metadata, and archive
  race/data-loss windows found by the audit campaigns.
- Session and employee deletion now coordinates registry, board, queue,
  engine, and org state through focused lifecycle services. Board changes are
  restored on failure, bulk deletion is all-or-nothing, and irreversible
  cleanup happens only after protected persistence succeeds.
- Org retirement now protects managers with reports; duplicate employee names
  are deterministic and visible; interrupted department renames recover from a
  durable intent marker; persisted org writers enforce rank/lifecycle bounds.

### CLI and Dashboard
- Bare `cuttlefish` prints help and exits successfully; JSON-capable failures
  return one structured error document on stdout; empty skill searches fail
  before invoking an external registry client.
- Source installation now uses `pnpm run setup` instead of pnpm's unrelated
  shell-profile setup command.
- Headless Codex places sandbox and approval options where current Codex
  accepts them while retaining `workspace-write` and no-approval policy.
- Rapid Send double-clicks no longer become an unintended Stop. The Whisper
  model download dialog now has complete modal/focus behavior, and dual-lane
  Apply requires explicit lane selection and confirmation.
- Settings preferences remain usable after schema changes; unknown routes show
  a real 404; single-key shortcuts can be disabled; toast timers pause across
  hover and focus; chat announcements and mic controls are keyboard/screen-
  reader accessible.
- Fully implemented systemd startup commands are now registered in the CLI,
  and missing interactive engines are rejected before PTY WebSocket upgrade
  instead of leaving the terminal waiting indefinitely.

### Windows Compatibility
- Windows compatibility: engine-binary resolution now probes PATHEXT
  extensions (`claude.exe`/`codex.cmd` for a bare `claude`/`codex`) and the
  npm/pnpm global shim directories, preferring native `.exe` binaries. A
  `.cmd`/`.bat`-shim-only install (npm's default — `npm i -g` writes no
  `.exe`) now counts as installed: the version probe and all non-PTY engine
  runners route shims through a caret-escaped `cmd.exe /d /s /c` invocation
  (`shared/windows-exec.ts`, cross-spawn-style escaping so prompt text
  cannot inject into the shell line), and PTY engines launch shims natively
  via ConPTY. Previously a stock Windows install reported zero engines.
- Windows compatibility: engine termination now kills the whole process
  tree on Windows (`taskkill /pid <pid> /T /F`) instead of only the direct
  child, so engine CLIs that fork helpers no longer leave orphaned
  grandchildren; POSIX keeps the existing process-group kill.
- Windows compatibility: the dashboard file browser and file-storage paths
  accept `~\` (backslash) tilde paths on Windows, and `cuttlefish
  remove`/`nuke` build the PID-file path with `path.join`.
- The `dev` script no longer uses POSIX-only `( … &)` backgrounding —
  `scripts/dev.mjs` runs the tsc watcher and the daemon cross-platform, so
  `pnpm dev` works from cmd.exe/PowerShell.
- Windows compatibility: `cuttlefish skills`/`setup` invoke the `npx.cmd`
  shim through the shell on Windows, with skill args allowlist-validated so
  cmd.exe metacharacters are refused (POSIX keeps the shell-less spawn).
- Windows compatibility: gateway file reads recognize `C:\`/UNC absolute
  paths (`path.isAbsolute` instead of a leading-slash check), and the Kokoro
  TTS sidecar uses the `venv\Scripts\python.exe` layout plus `python`/`py`
  interpreter discovery on Windows.

### Performance, Dependencies, and CI
- Reduced orchestration allocation and snapshot I/O, and stabilized manager
  review, inter-agent, inter-department, and feedback loops.
- Updated Baileys to `7.0.0-rc14` and refreshed the compatible runtime and
  development dependency set; package metadata now matches the lockfile.
- CI now runs a `windows-2022` job on every PR (typecheck, full build,
  Windows-focused unit tests, CLI smoke check) under the native shells, so
  win32 regressions are caught before the release-packaging lane.
- Added and stabilized focused regressions for the security, lifecycle,
  concurrency, deletion, CLI, accessibility, Windows, and browser scenarios.

## [0.23.6] - 2026-07-25

### Bug Fixes
- Fixed gateway session-query and collaboration routes, plus employee
  create/editor forms, cron, and settings pages.
- Cron watchdog now interrupts the run's engine when `maxRunMs` fires,
  instead of only clearing the overlap guard and leaving the hung
  PTY/route promise running indefinitely.
- `js-yaml` 5.x dropped its CommonJS default export; switched all 16
  call sites in this repo from a default import to a namespace import
  (`import * as yaml from "js-yaml"`) so `yaml.load`/`yaml.dump` keep
  working (org/employee YAML parsing, config read/write, orchestration
  config were all silently broken by the default-import pattern).
- Claude-interactive's late-Stop-recovery cancellation now logs when it
  drops a still-armed listener from a previous turn instead of silently
  discarding it; named the previously-bare `1000`ms transcript mtime
  staleness tolerance.

### Performance
- Slack attachment downloads for a single message now run concurrently
  instead of sequentially, reducing session-creation latency on
  high-latency networks.

### Security
- Pinned transitive `protobufjs` (via `@whiskeysockets/baileys` >
  `libsignal`) to >=7.6.5, closing a moderate denial-of-service advisory
  (GHSA-j3f2-48v5-ccww) in `.proto` option parsing.

### Dependencies
- `js-yaml` 4.3.0 -> 5.2.2, `better-sqlite3` 12.x -> 13.0.1, `vite` 7 ->
  8, `lucide-react` 0.577.0 -> 1.26.0, `react`/`react-dom` 19.1 -> 19.2,
  `radix-ui` 1.6.2 -> 1.6.7, `tailwindcss`/`postcss`/`@tailwindcss/postcss`
  patch bumps, `@tanstack/react-virtual`, `imapflow`, `ws`,
  `@playwright/test`, `eslint`, `turbo`, `typescript-eslint`,
  `@next/eslint-plugin-next`, `actions/checkout` (CI).

### Tests
- Added an end-to-end regression proving the persistent scheduler's
  multi-writer read-modify-write safety under `BEGIN IMMEDIATE`
  transactions (verified-not-a-defect; documented the existing
  invariant rather than changing behavior).

## [0.23.5] - 2026-07-22

Corrected follow-up release after the `v0.23.4` GitHub workflow reached npm
without a usable publish credential. A one-time authenticated publish created
`cuttlefish-cli@0.23.4`; this release exercises the complete automated pipeline
with the corrected CLI bin path and the protected npm production credential.

### Packaging
- Normalized the npm `bin` target to `dist/bin/cuttlefish.js`, avoiding npm's
  invalid-bin auto-correction of the previous `./dist/bin/cuttlefish.js` form.
- Wired the `npm-production` environment's `NPM_TOKEN` secret into the publish
  step while retaining npm provenance generation.
- Updated install and release documentation now that `cuttlefish-cli` exists
  publicly on npm.

## [0.23.4] - 2026-07-22

First release cut with the tag aligned to the package version (`v0.23.4` ==
`cuttlefish-cli@0.23.4`), so the npm publish, platform-archive, and Homebrew
formula workflows can run to completion. Intended as the first published npm
release of `cuttlefish-cli`.

### Features
- Collaboration chat routes and UI.
- Orchestration workers data view with end-to-end coverage.
- CLI registers the orchestration command groups.

### Security
- Hardened gateway session, org, and upload handling.
- Fixed auth provider validation and added security regression coverage.
- Bounded security reviewer runs during screening.
- `js-yaml` bumped to 4.3.0.

### Bug Fixes
- CLI `limits` command preserves JSON stdout.
- Ollama assistant output stays canonical.
- Checkpoints return coherent decision session state and reject conflicting
  terminal decisions.
- Gateway accounts completed web session turns.
- Skill installs report idempotent outcomes.

### Internal
- Chat sidebar refactored into a project session tree.
- Release automation and package metadata updates.

### Packaging
- **Windows releasable install path.** `scripts/install.ps1` installs from source,
  a local archive, or a GitHub Release `win32-x64` zip into
  `%LOCALAPPDATA%\Programs\cuttlefish` with a PATH shim. `scripts/package-windows.ps1`
  and the Windows leg of `release-artifacts.yml` produce a portable
  `cuttlefish-cli-<ver>-win32-x64.zip` (classic npm `node_modules`, not pnpm
  junctions) plus a `cuttlefish.cmd` launcher. Operator docs:
  [`docs/INSTALL.md`](docs/INSTALL.md).
- **`better-sqlite3` raised to `^12.6.2`** so Node 24 Windows prebuilds
  (`NODE_MODULE_VERSION` 137) resolve without Visual Studio Build Tools when
  prebuilds download successfully.

## [0.1.0] - 2026-07-20

> Historical pre-release attempt. `cuttlefish-cli` was not published: the
> package source still declared `0.23.3`, so the required `v0.1.0` tag/version
> check stopped the npm and platform-archive workflows. The npm registry has no
> `cuttlefish-cli` package at this point. This entry preserves the internal
> iteration backlog, but it is not an installable public package release.

> Repaired three compounding bugs that made it hard to tell whether an agent
> needs the operator versus is merely running or finished, reported directly
> against the live chat sidebar. See
> `.giles/feature-ledger/giles-ledger-0077-sidebar-attention-legibility-20260720.md`.

### Bug Fixes
- **Nested chat-sidebar rows (an expanded agent's individual chats) now
  color-code their lifecycle text the same way top-level rows already did.**
  A separate `SessionRow` component rendered "Needs your attention" / "Job
  failed" / "Job finished" / "New agent message" in plain grey with no color,
  unlike `FlatSessionRow`'s orange/red/green/blue treatment. Both now share
  one `JOB_STATE_LABEL_COLOR_CLASS` lookup.
- **A collapsed agent row's status dot no longer hides an older session that
  still needs the operator.** It previously reflected only the most-recently-
  active or first-unread session in the group; a new `getMostUrgentDot` scans
  every session in the group and shows the single most urgent state.
- **Department Rooms (the default sidebar view) now distinguish "actively
  running" from "blocked on the operator."** `runningCount` previously lumped
  both together into one generic badge; a new `needsAttentionCount` is
  tracked and shown separately.
- Added a persistent "N need you" badge in the sidebar header, visible
  regardless of view mode or scroll position, that jumps to the first session
  needing attention.

### Tests
- `chat-sidebar-helpers.test.ts`, `sidebar-row-components.test.tsx`,
  `sidebar-list-surface.test.tsx`, `sidebar-view-model.test.ts`,
  `grouping.test.ts`: coverage for the shared color-class lookup, the
  most-urgent-dot aggregation (including a case that reproduces the old bug —
  an older needs-attention session hidden behind a newer finished one), and
  the room-level `needsAttentionCount`/`runningCount` split.

> Defect repairs surfaced by an `audit-playtest-app` exploratory playtest of the
> theme system introduced in the `signal-*`/`reef-*` theme commits. See
> `docs/archive/cloud-audit/PLAYTEST-THEME-2026-07-01.md`.

### Bug Fixes
- **The Command Center dashboard no longer crashes the entire app when its
  API response is missing a field.** `data?.ticketCounts.blocked`,
  `data?.summary.agents`, and four sibling accesses in `CommandPage` chained
  `?.` only on `data`, not on the nested `ticketCounts`/`summary`/`managers`/
  `availableAgents` fields, so any degraded or partial command-center response
  threw during render. Because Command Center has no page-scoped error
  boundary, this was caught by the top-level `AppErrorBoundary` and took down
  every route, not just `/command`, until a hard reload. All six accesses now
  chain `?.` through to the leaf.
- **Five buttons/avatars now use the theme's actual accent-contrast color
  instead of hardcoded white/black text.** The theme-sweep commits
  (`bf5d5f0`, `337dada`) converted most `bg-[var(--accent)]` elements to
  `text-[var(--accent-contrast)]`, but missed the emoji-picker "Set" button,
  the Kanban assignee-picker avatar initial, the Whisper download-modal
  "Download" button, and both the top-level and chat-page crash-recovery
  buttons. Measured WCAG contrast for the hardcoded white text was as low as
  1.87:1 against the new `reef-dark` theme's accent (AA requires 4.5:1) —
  effectively unreadable. All five now use `text-[var(--accent-contrast)]`.

> Defect repairs surfaced by an `audit-playtest-app` exploratory playtest of the
> session and org HTTP surfaces (chat create/message, bulk-delete, stop, employee
> create, org scan). See `.giles/feature-ledger/giles-ledger-0008-playtest-defect-repair-2026-07-01.md`.

### Bug Fixes
- **A whitespace-only chat prompt no longer dispatches a real, billable engine
  turn.** `POST /api/sessions` and `POST /api/sessions/:id/message` checked
  `!prompt` on the raw string, so `"   "` passed the truthiness check and a real
  session/engine turn was created for effectively empty input. The prompt is now
  trimmed before the empty-check on both routes.
- **Deleting the same session id twice in one bulk-delete request no longer
  misreports a fully successful delete as a partial failure.** `POST
  /api/sessions/bulk-delete` computed `deletedIds`/`failedIds` against the raw
  (possibly duplicated) `ids` array, so a duplicate id inflated the apparent
  delete count past the real row count and tripped the "partial" 409 branch even
  though every requested session was actually deleted. `ids` is now de-duplicated
  before use.
- **Stopping an already-idle session no longer claims to have interrupted a live
  run.** `POST /api/sessions/:id/stop` always returned `stopped: true` with no way
  to tell a genuine interrupt apart from a no-op stop on an idle session. The
  response now includes `wasRunning`, derived from the session's own recorded
  status immediately before the stop (not from `killResult.interruptible`, which
  only reflects engine-type capability, not whether a live process existed for
  the session).
- **Employee names that differ only in casing (e.g. `Foo` vs `foo`) are now
  rejected as duplicates.** `validateEmployeeCreate`'s duplicate-name guard was
  case-sensitive, but employee YAML filenames derive from `name` — a case-only
  variant risks silent collision/overwrite on case-insensitive filesystems
  (default macOS/Windows).
- **A broken employee YAML file is no longer silently dropped from the org
  roster with zero operator-visible signal.** `scanOrg` logged a parse failure
  server-side only; the employee simply vanished from `GET /api/org` with an
  empty `hierarchy.warnings`. `scanOrg` now accepts an optional warnings-out
  array and records a `parse_error` warning per broken file; `GET /api/org`
  threads it into the response's `hierarchy.warnings`. (The dashboard does not
  yet render `hierarchy.warnings` in any UI surface — that remains open; see the
  ledger entry.)

### Tests
- `session-write-routes.test.ts` (new): regression coverage for the
  whitespace-prompt, duplicate-id bulk-delete, and stop `wasRunning` fixes above,
  including the case where `killResult.interruptible > 0` on an already-idle
  session (an adversarial review found this could otherwise make `wasRunning`
  falsely report `true`).
- `org-defect-repairs.test.ts` (new): regression coverage for the
  case-insensitive duplicate-name guard and `scanOrg`'s parse-error warnings
  (plus a back-compat check that existing zero-arg `scanOrg()` call sites are
  unaffected).

> Defect repairs surfaced by a workflow playtest of the org/HR/kanban/cron/dispatch
> machinery (onboarding → multi-tier org → dispatch → escalation → team deletion).

### Bug Fixes
- **Creating an employee with a manager now works via the API and CLI.** `validateEmployeeCreate`
  received the known-employee roster as a live `registry.keys()` iterator and consumed it in the
  duplicate-name guard (`Array.from(existingNames)`) before the `reportsTo` check ran. The reportsTo
  check then built `new Set()` from the now-exhausted iterator, so **every** `reportsTo` reference —
  even to an employee that existed since boot — was rejected as `reportsTo references unknown
  employee(s): …`. This silently broke building any org hierarchy through `POST /api/org/employees`
  and `cuttlefish create`; only setup/hand-edited YAML could wire up managers. The iterable is now
  materialized once into an array and reused by both checks (F1).
- **The `features` config block can now be set via `PUT /api/config`.** `features` (which gates the
  `mid_pair` / multi-role embedded-reviewer execution tier and is read at runtime via
  `config.features.multiRoleEmployeeExecution`) was missing from the `validateConfigShape` top-level
  allow-list, so any settings write carrying it was rejected with `unknown config keys: features`
  (and the whole merged config was dropped, taking co-submitted valid keys with it). Added a
  `validateFeatures` shape validator and the allow-list entry, making the feature reachable from the
  settings API (F4).

### Tests
- Regression tests covering `validateEmployeeCreate` with an iterator-shaped roster (accept a valid
  manager, still reject an unknown one) and `validateConfigShape` accepting/validating the `features`
  block. Both fail against the pre-fix code.

### Added
- **The `mid_pair` (implementer → reviewer) execution loop is now implemented.** `employee-execution.ts`
  defined the building blocks (verdict parsing, loss-policy resolution, prompt builders) but nothing
  ever called them: the chat dispatch path only tagged a session's `transportMeta` as
  `executionTier:"mid_pair"` and left it there forever (`executionPhase` never advanced past
  `"implementing"`), and the kanban dispatch path didn't even do that — board-dispatched work for a
  `mid_pair` employee ran solo regardless of tier (F5).
  - New `gateway/mid-pair-orchestrator.ts` spawns a depth-1 reviewer child session after the
    implementer's turn, parses its structured JSON verdict, loops revision passes up to
    `maxInternalPasses`, and applies `reviewerLossPolicy` (block / degrade / replace-with-fallback)
    when the reviewer is unavailable or its output is unparseable. Bounded by `maxChildSessions` and
    `maxWallClockMs`.
  - `dispatchEmployeeSessionRun` is a drop-in wrapper around `dispatchWebSessionRun`; both the chat
    path (`api/routes/session-write.ts`, new top-level message) and the kanban path
    (`ticket-dispatch.ts`) now call it, so the loop runs identically for both. Solo employees (or
    `features.multiRoleEmployeeExecution` off) pass straight through with byte-for-byte unchanged
    behavior.
  - A reviewer `blocked` verdict re-syncs the kanban card to `blocked` (not a silent `done`) even
    though the implementer's own turn technically succeeded — adversarial review failures are now
    visible on the board, not swallowed.
  - Role child sessions (reviewer / revision-implementer) are created without `employee` set, per
    `employee-execution.ts`'s own contract that internal roles are "never org members" — this also
    keeps `board-sync.ts` from ticketing them as phantom new work.
- **Fixed a same-session double-dispatch this surfaced in `run-web-session.ts`.** Any child session
  with a `parentSessionId` triggers `notifyParentSession` on completion, which dispatches a *new turn*
  on the parent (treating the child's report as an inbound message) — correct for normal
  parent/child delegation, but wrong for mid_pair's internal reviewer/revision children: it raced a
  second, uncoordinated turn on the same top-level session concurrently with the orchestrator still
  driving it. `runWebSession` now computes `isRoleChildSession` (reusing the existing
  `executionDepth ≥ 1` recursion guard) and forces `alwaysNotify: false` for any role child at all
  nine `notifyParentSession` call sites, so review/revision passes stay silent as designed. Found via
  live end-to-end testing against a sandbox gateway (the unit-mocked orchestrator tests, which stub
  `dispatchWebSessionRun` entirely, could not have caught this cross-module interaction).
- **Known gap (documented, not fixed here):** follow-up messages on an existing session
  (`POST /api/sessions/:id/message`), queue-replay after a gateway restart
  (`resumePendingWebQueueItems` / `dispatchPendingQueueItem`), and notification dispatch
  (`dispatchSessionNotification`) still call `dispatchWebSessionRun` directly and bypass mid_pair.
  Only the two *new-dispatch* entry points (chat's first message, board dispatch) are wired through
  the orchestrator.

### Tests
- `employee-execution.test.ts` (new): the first test coverage for `employee-execution.ts`'s pure
  helpers (`shouldUseMidPairExecution`, `resolveEffectiveExecution`, `parseReviewResult`,
  `applyReviewerLossPolicy`, prompt builders) — previously zero test files referenced this module.
- `mid-pair-orchestrator.test.ts` (new): solo passthrough, implementer-failure, approve-first-pass,
  changes-requested → revision → approve, max-passes-exhausted degrade, blocked verdict,
  needs-human-review, child-session and wall-clock budget exhaustion, and reviewer-loss-policy
  (block / degrade / replace-with-fallback / fallback-also-fails) scenarios.
- Live end-to-end validation against a sandbox gateway (isolated `CUTTLEFISH_HOME`, deterministic
  fake engine) covering: clean approve, changes_requested → revision → approve, and blocked-verdict
  (confirming the kanban card flips to `blocked`) — for both the chat and board dispatch paths.

## Pre-release security and architecture campaign - 2026-06-30

> Security and architecture defect-repair campaign following the pre-release cloud audit baseline.

### Security
- **Removed dangerous dead code path.** `handleAuthApiRequest` in `gateway/auth.ts` would have embedded the raw gateway master token directly in browser cookies on the `/api/auth/login` path. The function was unreachable at runtime (the live dispatcher uses `handleAuthRoutes`), but the code was removed to eliminate the hazard entirely (SEC-CRIT-001).
- **Auth cookies now carry the `Secure` flag on non-loopback connections.** All cookie-setting helpers accept a `secure` parameter (default `true`). Route handlers compute `secure = !isLoopbackHost(req.headers.host)` and pass it through, so cookies set over network connections are always marked `Secure` (SEC-HIGH-001).
- **Artifact-lineage cycle check is now atomic.** The cycle-detection query and the subsequent edge INSERT are wrapped in a `BEGIN IMMEDIATE` transaction, closing the TOCTOU window where concurrent writers could create cycles between the two operations (SEC-HIGH-004 / ARCH-HIGH-004).

### Architecture
- **Policy cache now has a 60-second TTL.** `getPolicyProfile()` previously cached forever; operators who tightened policy by editing a `.json` file would see no effect until the process restarted. The cache now expires after 60 seconds (`POLICY_CACHE_TTL_MS`) (ARCH-HIGH-001).
- **Startup orphan-sweep no longer kills live orchestration runs.** `recoverOrphanedRunsAtStartup` was called with an empty `liveAllocationIds` set, causing every in-progress orchestration run to be marked `interrupted` on every boot. A new `getLiveOrchestrationSourceRefs()` helper reads the persisted `OrchestrationStore` directly (the runtime is not yet live at startup) and passes the correct set (ARCH-HIGH-002).
- **`getArtifactLineage()` is guarded against re-entrant initialization.** An `initializing` flag prevents double-init if the singleton factory is called concurrently during module loading (ARCH-MED-002).

### Bug Fixes
- **Artifact-lineage cycle detection now works correctly.** `hasCycle()` was traversing edges backwards (finding predecessors), so it never detected cycles. The DFS now follows edges forward (`from_artifact_id` → `to_artifact_id`), correctly identifying that a proposed edge would close a cycle.

### Tests
- Added dedicated test suites for the policy subsystem (`policy/__tests__/evaluator.test.ts`, `policy/__tests__/export-gate.test.ts`) and the orchestration run-ledger integration bridge (`orchestration/__tests__/run-ledger-integration.test.ts`), bringing previously zero-coverage modules under test.
- All 1853 tests now pass (0 failing, 1 skipped); previously 3 tests were failing.

## [0.23.3] - 2026-06-25

### 🐛 Fixes
- **Completed chats refresh from the final transcript.** Returning to a long-running session now replaces cached mid-turn progress and tool rows with the gateway's completed history instead of requiring a browser refresh.
- **New-chat sends stay visually continuous.** The optimistic first user message now survives the newly-created session hydration handoff, removing the brief loading flash after pressing send.
- **Chat header fade no longer covers message text.** The title keeps its soft scrim while the message list starts below the fade, balancing title legibility with readable chat content.

## [0.23.2] - 2026-06-25

### ⚡ Performance
- **Chat switching feels instant for recently opened sessions.** The web UI now reuses a bounded in-memory session snapshot cache so already-opened chats render immediately while still revalidating from the gateway, with automatic cleanup to avoid unbounded growth.

### 🐛 Fixes
- **Route navigation no longer blanks the app on stale or transient chunks.** Lazy route loads now show a lightweight spinner, retry once with a refresh on recoverable chunk failures, and fall back to a refresh prompt instead of leaving an empty page.
- **New-chat engine switching opens the real new-chat flow.** The existing-chat engine picker now routes to the employee picker instead of a blank starter surface, and cold chat switches show a loading spinner instead of flashing the new-chat template.

## [0.23.1] - 2026-06-25

### 🐛 Fixes
- **Completed chat turns collapse live noise immediately.** Chat Mode now removes mid-turn progress, tool rows, and task-list blocks from the visible transcript as soon as the turn completes, matching the cleaned final history without requiring a page refresh.

## [0.23.0] - 2026-06-25

> Chat Mode gets a lean structured activity layer while keeping durable history clean.

### ✨ Features
- **Lean Chat Mode BlockKit.** Chat sessions can now render validated structured task-list blocks from engine streams, with refresh-safe partial persistence during active turns and scoped block ids so later turns cannot rewrite older transcript rows.
- **Compact tool-call history UI.** Tool activity now groups into quiet, expandable inline rows instead of noisy side panels or speculative cards, keeping the chat transcript minimal while still making tool activity inspectable.

### 🐛 Fixes
- **Final chat history stays final.** Mid-turn text/tool rows are refresh-only again: after a turn completes, SQLite history collapses to the final assistant message instead of preserving every streamed tool call and partial text block.
- **Remote access pairing polish.** The pairing flow accordion now toggles correctly, avoiding a stuck expanded/collapsed state during browser pairing.
- **Employee session defaults.** New employee sessions now honor the configured default engine/model/effort instead of drifting from the selected employee defaults.
- **Engine streaming correctness.** Codex adjacent text blocks are separated without corrupting the final result, Grok transcript tests are race-hardened, and active Claude subagent StopFailure handling no longer reports premature turn failures.

## [0.22.0] - 2026-06-23

> Hermes joins the engine lineup, and the README is rebuilt to actually sell what Cuttlefish is.

### ✨ Features
- **Hermes engine (NousResearch).** Cuttlefish now drives the `hermes` CLI as a first-class, version- and path-agnostic engine with real token streaming. Chat Mode runs a warm per-session `hermes acp` process over the Agent Client Protocol (ndjson JSON-RPC), with live model discovery, resume, and full auto-approve; CLI Mode exposes the `hermes` TUI as a live terminal view. Like every engine, it appears only when its binary is on your `PATH`. Hermes is metered (pay-per-token on the provider configured in `~/.hermes`); see `docs/engines-hermes.md`.

### 🪄 Docs
- **Value-first README.** Rewritten to lead with what Cuttlefish is and does — an orchestration layer that runs any agent CLI as a company of AI employees — with a corrected quickstart, an all-six-engines table, a persona example, and fresh dashboard screenshots (org map, kanban, chat). Removed the competitor comparison in favor of the value story.

## [0.21.3] - 2026-06-22

### 🐛 Fixes
- **Existing operators no longer get the onboarding prompt re-injected.** Configs that completed the setup wizard (`portal.onboarded`) are now treated as setup-complete, so the gateway stops emitting the onboarding directive and the setup-status API reports `setupComplete`/`conversationNeeded` correctly for legacy installs.

## [0.21.2] - 2026-06-22

### 🐛 Fixes
- **Connector-backed replies no longer hang after Homebrew/npm installs.** The npm publish manifest now includes `assets/hook-relay.mjs`, so gateway boot can restore `~/.cuttlefish/hook-relay.mjs` and Claude Stop hooks can report completed Slack/Discord/Telegram turns.

## [0.20.0] - 2026-06-11

> Talk becomes a real delegation workspace: searchable session memory, server-owned delegation graphs, persistent conversation flow, and live work rails. The gateway also gets a stability pass for interactive engines, stuck-session recovery, restart safety, and context telemetry.

### ✨ Features
- **Talk delegation workspace.** Server-owned `POST /api/talk/delegate`, live `TalkGraph` snapshots/deltas, persisted prompt excerpts, attach/detach controls, session search, inline cards, and a WorkDock/work-tree that can follow nested employee sessions at any depth.
- **Conversation-first Talk UI.** Persistent transcript, pinned decision cards, focused stage modes, thread drawer breadcrumbs, real delegation hierarchy, live activity lines, completion excerpts, and a calmer orb/stage layout that keeps the conversation visible while work happens.
- **Talk voice flow upgrades.** Per-sentence TTS streaming removes whole-turn dead air, speech is sanitized server-side for URLs/UUIDs/machine tags, and the orchestrator persona now favors delegation-first behavior with search and attachment awareness.
- **Message search.** Sessions now have FTS5 full-text search over messages with chunked backfill and a fail-safe degrade path so search failures never take down the gateway.

### ⚡ Performance / Reliability
- **Interactive engine stability.** Shared PTY stream/tailer infrastructure, bounded stream maps, StopFailure grace windows, late-Stop recovery, Codex terminal-marker gating, and retry-aware SSE activity tracking reduce false failed turns and leaked process state.
- **Gateway resilience.** Status reconciliation unsticks stale `running` sessions, restart keeps the PID file until the process actually exits, config/job writes are atomic, cron reads are tail-based, connector stop intervals are cleaned up, and queue/session deletes purge related work items.
- **Context hygiene.** Employee prompts now use audience-scoped context, compact org rosters, deduped API references, cleaner chain-of-command slugs, and less repeated template text.

### 🐛 Fixes
- **Chat session state and context telemetry.** Background-agent indicators now reflect live engine activity, external CLI turns sync into the web session, the SSE idle window is 60 minutes, and Codex context meters use current-turn token telemetry instead of cumulative totals.
- **Claude onboarding hangs.** Trust seeding now also marks Claude Code's global onboarding and Claude-in-Chrome onboarding complete, preventing first-run interactive prompts from blocking gateway-launched Claude sessions.
- **Talk correctness.** Delegation cards survive reload, thread cards honor session renames and status vocabulary, stale notifications are preserved on rehydrate, label-based wake messages avoid leaking session ids, and card/thread accessibility edge cases were tightened.
- **Session/search safety.** FTS backfill failures disable search for the process instead of blocking boot; rate-limit retries preserve transport metadata; media messages survive reconcile age caps; and loopback checks/config writes are normalized.

### 🪄 Docs
- Added Talk redesign specs, implementation plans, and post-review notes for the delegation graph, stage layout, and conversation-first UI work.

## [0.19.0] - 2026-06-09

> Talk grows up: a calmer voice-first surface, a configurable orchestrator engine with seamless fallback (so Talk works on Codex/Antigravity, not just Claude), in-app mic setup, type-to-talk, and a silent/read mode. Plus a fresh-install hardening pass, org-map improvements, and a repository privacy scrub.

### ✨ Features
- **Talk — quieter, more usable voice surface.** The screen was reworked so the AURA orb dominates: collapsed/icon-only thread panel, one-word status, focused-only channel labels, a throttled level meter, and a Stop-speaking button. The orchestrator persona was rewritten ~50% leaner and voice-first.
- **Talk — configurable orchestrator engine + seamless fallback.** The voice orchestrator is no longer hardcoded to Claude. New `config.talk.engine` plus a resolver chain (`talk.engine → default engine → first available`) means a user with only **Codex** or only **Antigravity** gets a working Talk out of the box. A tucked-away gear picker switches engine + model live (applies next turn).
- **Talk — type-to-talk.** A keyboard toggle reveals a text input that routes through the same path as a voice turn — usable when you can't speak or the mic isn't set up. The main button is action-aware, morphing **Mic ↔ Send ↔ Stop**.
- **Talk — mute / silent-read mode.** Suppresses speech (both neural and browser fallback) and skips server-side synthesis entirely when muted; replies are read in the transcript. Persisted across reloads.
- **Talk — in-app mic setup.** Tapping the mic on a fresh install now opens the shared Whisper-model download flow (reused from chat) instead of dead-ending; `cuttlefish setup` checks for `whisper-cli` + `ffmpeg` and prints install guidance.
- **Talk — focused card model.** The voice surface now shows only actionable/watchable cards (approval, choice, status, agent-activity, plus a rare text valve); richer card types are reserved for chat.
- **Org map.** Map-only `/org` view with a compact d3-hierarchy layout, an inline employee editor in the detail panel, a full employee-update API (`PATCH /api/org/employees/:name`), and chat deep-links to contactable roster employees.

### ⚡ Performance / Reliability
- **Kokoro neural TTS hardening.** The voice sidecar now recovers automatically if its Python venv is invalidated by a base-Python upgrade (a broken interpreter symlink is treated as "rebuild needed"), so neural voice doesn't silently degrade to the robotic browser fallback.

### 🐛 Fixes
- **Duplicate works for `.cuttlefish` sessions** — the fork slug now handles `.` in the working-directory path.
- **Fresh-install hardening** — a missing/unauthenticated engine is surfaced clearly instead of failing silently; engine binary resolution is unified across Claude/Codex (thin-PATH safe); the onboarding rename is fixed; config reload is instant; the browser opens on first start; the seeded config now includes the MCP block.
- **Connector reply delivery** when a web-session turn completes; **Codex fallback** guarded on the engine actually being installed; **mid-turn stream blocks** persist so a refresh restores them; child turn text is recovered from the transcript when the Stop hook is lost.

### 🔒 Privacy
- **Repository privacy scrub.** Removed maintainer/third-party personal data that had been committed into shipped source (notably the default Talk persona), genericized examples, and **stopped shipping test files in the npm tarball**. The default persona and templates are now fully generic; anything personal lives only in a user's local `~/.cuttlefish`.

## [0.18.1] - 2026-06-08

### 🐛 Fixes
- **Chat alignment.** The in-progress **"Thinking" indicator** now shares the same gutter as message text and tool cards (it was inset ~16px to the left). Completes the tool-card alignment from 0.18.0.
- **Mobile composer strip.** The Engine · Model · Effort · context selector row no longer wraps on phones (a grid spacer was stealing half the row, pushing "Opus 4.8" onto two lines). It's now mobile-first single-line with non-wrapping pills that scroll if needed, and the "· applies next message" hint is hidden on mobile (kept on desktop).

## [0.18.0] - 2026-06-04

> Big release: the voice-first **Talk** interface, the **Antigravity** engine (replacing Gemini CLI), a dynamic model registry with mid-chat switching, a race-free `cuttlefish restart`, the **Ledger** web theme, and WebSocket reliability work.

### ✨ Features
- **Talk - voice-first COO interface at `/talk`.** A hands-on voice layer over the COO: the AURA avatar (state-reactive orb with channel-morphing), client-side Web Speech TTS with per-sentence playback and a sentence-synced transcript, and **decision-support cards** pushed over a dedicated card-action channel. A **thread panel** lets you see, switch, label, and dismiss child sessions by voice, and open any child session in a chat modal (from a thread chip or satellite orb). Voice state persists across route-switch, reload, and backgrounding; persona hot-reloads; iOS Web Speech is unlocked on first gesture.
- **Antigravity (`agy`) engine** - Google Antigravity replaces the removed Gemini slot as a PTY-interactive engine. agy has no headless/`--print` mode and no hook system, so turns are driven through a PTY (one instance both runs turns and backs the xterm view) and completion is detected by tailing agy's per-conversation transcript (`~/.gemini/antigravity-cli/brain/<convId>/.system_generated/logs/transcript.jsonl`) for a `MODEL/PLANNER_RESPONSE/status:DONE` line. The conversation id becomes the engine session id; resume uses `agy --conversation <id>`. The binary is resolved **dynamically** (PATH + common dirs incl. `~/.local/bin`, optional `engines.antigravity.bin` override) - no hardcoded paths. Workspace trust is pre-seeded by realpath before spawn so the interactive trust gate never blocks; the cached Google credential is reused (no re-auth). Default model Gemini 3 Flash (agy ignores model flags today; `/model` injection deferred). Verified end-to-end against agy v1.0.x (May 2026).
- **Dynamic model + capability registry** - `models:` block in `config.yaml` (per-model `{id,label,supportsEffort,effortLevels}`, per-engine `effortMechanism`) is the single source of truth for which engines/models exist and what they support. New `GET /api/engines` exposes the resolved registry. When the block is absent it's **synthesized** from `engines.<name>.model`, so existing configs keep working. **Adding a new model is a config edit - zero code change.** Cache invalidates on config reload and `PUT /api/config`.
- **Mid-chat model & effort switching** - `PUT|PATCH /api/sessions/:id` accepts `{ model?, effortLevel? }`, validated against the registry for the session's engine, and applies **from the next turn** (in place - a resume spike confirmed `claude -p --resume --model <new>` honors the new model while preserving history, so no fork is needed). Engine is **new-chat-only** (not mutable mid-chat). Antigravity model changes persist but are a logged runtime no-op (agy ignores model flags).
- **Web composer selector row** - a compact **Engine · Model · Effort** pill row above the chat input, fully registry-driven (no hardcoded lists). Engine is editable on a new chat / read-only chip in an existing chat; Model + Effort editable in both; Effort is filtered to the model's levels and hidden for effort-less engines (antigravity). Pre-fills from the chosen employee's config (new chat) or the loaded session; in-chat changes PATCH the session with an "applies to next message" note. Settings-page model/effort dropdowns are now registry-driven too (kills stale `opus-4-6` labels).
- **`cuttlefish restart` - detached, in-session-safe restart.** A new command that performs stop -> wait-for-port-free -> start from a reparented helper process, so it survives the gateway killing its own session PTYs (the reason a naive `stop && start` from inside a session used to leave the gateway down). `cuttlefish start` now also auto-restarts cleanly when a gateway is already running, instead of racing the old one's shutdown into `EADDRINUSE`.
- **Ledger web theme** - the dashboard's production look: a Dock x Ledger layout in light and dark, fully tokenized colors, and a full-width document-style chat transcript.

### ⚡ Performance / Reliability
- **WebSocket resilience.** Gateway ping/pong heartbeat reaps half-open sockets; the web client reconnects with backoff plus a watchdog and resume listeners; the CLI terminal reconnects without disposing xterm; chat backfills on active turns; and loaded session pages are preserved across refetches.

### 🐛 Fixes / Changed
- **Interrupted sessions resume cleanly on reconnect.** After a gateway restart the web chat now reloads the interrupted session on WS reconnect and clears the stuck loading spinner, so the conversation is immediately usable instead of frozen until the next message.
- **Effort validation is registry-driven** - replaced the hardcoded `VALID_EFFORTS` set with per-engine+model `effortLevels` from the registry. This fixes the silent **`xhigh` rejection** for codex (now valid and passed through). Unknown/unsupported levels are dropped with a logged warning (graceful degradation), never a silent pass or a throw; effort-less engines default cleanly with no noise.
- **Talk polish** - the chat modal no longer hangs on a load failure; dismissed threads stay dismissed; `stripMarkdown` no longer mangles spoken code/math/URLs; the card validator fails closed on nested fields and is wrapped in an error boundary.
- **Streaming + proxy** - restored live streaming and persona injection via `--append-system-prompt`; the proxy retries corrupted-TLS-socket errors (bad record mac / decrypt error / EPROTO).
- **Tool cards** align their left edge with the message text column.

### 💥 Removed / Not supported
- **Removed the Gemini CLI engine.** Google is sunsetting Gemini CLI for individual/free and AI Pro/Ultra users on **2026-06-18**, directing them to Antigravity. The `gemini` engine option (`engines.gemini`, `engine: gemini`) is gone. **Gemini *API* usage is unaffected** - `GEMINI_API_KEY` features (deep-research, nano-banana) still work. Historical migration notes left intact.
- **Fast mode is explicitly NOT supported** (any engine). The real `claude` CLI has no `--fast` flag - `/fast` is an interactive, stateful TUI toggle (resets on model switch, org-disablable) with no headless/flag equivalent, and Cuttlefish runs turns headless. Rather than carry dead infra, the concept was dropped end-to-end (no `supportsFast` in the registry, no UI control).

### 🪄 Docs
- README overhaul: Antigravity replaces Gemini throughout, the web stack is corrected to Vite (`:5888`), new features are documented (file attachments, in-app file viewer, per-session engine/model/effort, live context meter, `cuttlefish restart`), and the obsolete `engines.claude.mode` headless opt-out was removed. Em dashes purged across all Markdown (except version-pinned migration records).

## [0.17.1] - 2026-05-31

### 🐛 Fixes
- **Slack reaction approvals work again on older messages.** The `reaction_added` handler gated on the *reacted-to message's* age via `ignoreOldMessagesOnBoot`, so any reaction on a message posted before the gateway's last boot was silently dropped. This broke human-in-the-loop approval flows where a card waits hours for a ✅ (and every gateway restart made all pending cards un-reactable). The boot-replay guard now checks the **reaction event's own `event_ts`**, so a fresh reaction on an old message is always honored while genuinely replayed-on-boot reactions are still skipped.
- **Instant `:eyes:` ack on reactions.** The connector now adds an `:eyes:` reaction the moment it accepts a user reaction, giving immediate visual confirmation the gateway heard it.

## [0.17.0] - 2026-05-31

### ✨ Features
- **Clickable file paths → in-app file viewer.** File paths mentioned in chat messages (e.g. `docs/archive/superpowers/specs/2026-05-31-platform-support-design.md`) are now auto-detected and rendered as links - including the common case where agents wrap them in backticks. Clicking opens the file as a new **in-app tab** (the same VS Code-style tab bar as chats, labelled with the basename), rendering markdown via `react-markdown` + `remark-gfm` and code with Prism syntax highlighting. Lets you read any referenced artifact without leaving the dashboard - ideal over Tailscale where the file isn't directly reachable.
- **Standalone `/file?path=` route** - the same viewer as a full page, for opening files in a real browser tab (a subtle ⧉ button inside the in-app viewer pops it out) and for direct/remote access.
- **File-read endpoint** `GET /api/files/read?path=` - reads any file on disk (single-user/Tailscale threat model, no allowlist) with a 5 MB size cap and binary detection. Relative paths resolve `~/.cuttlefish` first, then `~/Projects`, then gateway cwd, then literal; absolute/`~` paths used verbatim.
- **Mobile back button** in the embedded viewer that returns to the chat the link was opened from; sticky frosted control chips (back + pop-out) that stay reachable while scrolling.

### 🐛 Fixes
- File-viewer content wraps to the available width - no more horizontal scrollbar on long code lines or unbroken tokens (prose wraps, code blocks contain their own overflow).

## [0.16.1] - 2026-05-30

### 🐛 Fixes
- **User messages with attachments no longer render twice.** The v0.16.0 outbound-vanishing fix deduped reconciled history by message id only. A sent user message is appended optimistically with a client-side random id while the server persists it under a different canonical id, so on the next history refresh the optimistic copy was kept *alongside* the server copy - duplicating the whole message (text + every image/video). `reconcileMessages` now also matches on a content-identity key (role + content + media filenames, media-type-agnostic so videos work), collapsing the optimistic message into its server twin while still preserving genuinely-live agent attachments missing from a racing snapshot.

## [0.16.0] - 2026-05-30

### ✨ Features
- **File & image attachments in the web chat, both directions.** Attach any file type (images, PDFs, zip, docs, anything) from the composer via drag-drop, click, or paste - the bytes are stored locally under `~/.cuttlefish/uploads/YYYY-MM-DD/<sessionId>/` and **only the file path** is injected into the engine prompt, so Claude/Codex/Gemini read it with their own tools instead of being fed raw bytes. First-message uploads are re-homed into the session bucket once it's created (no orphans).
- **Outbound attachments API** - a running session can push files/images back **into** the chat via `POST /api/sessions/:id/attachments` (accepts `multipart`, or JSON `{path|content|url}`), exactly like agents already curl `POST /api/sessions` to spawn children. Renders in the web chat view (documented limitation: the raw CLI/xterm stream can't render inline). Messages now persist a `media` column.
- **Rich file UX** - images render as inline thumbnails that open a full-screen lightbox (Esc/click to close, with download); non-image files render as download chips with name + size; multiple files in one message are handled without clobbering. Image loading uses a skeleton shimmer that cross-fades to the image (no layout shift) with a graceful broken-image fallback.

### ⚡ Performance
- **Immutable browser caching for file responses** - `GET /api/files/:id` now sends `Cache-Control: public, max-age=31536000, immutable` plus a strong `ETag` and `Last-Modified`, and answers conditional `If-None-Match`/`If-Modified-Since` requests with `304 Not Modified`. Re-opening a chat no longer re-downloads every image - a big win on slow connections.

### 🐛 Fixes
- **Pushed attachments no longer vanish from the chat** - the `session:completed` handler was popping the last assistant bubble (to swap the optimistic streaming text), which also ate a freshly-pushed attachment message until a page reload. It now never pops a message carrying `media`, uses the server's canonical message id, and merges (rather than replaces) on history refresh so the attachment shows exactly once.

## [0.15.1] - 2026-05-22

### 🐛 Fixes
- **`cuttlefish --version` reported the wrong version** - the CLI reads its version from `dist/package.json` (emitted by tsc from the `import pkg from "../package.json"` in `bin/cuttlefish.ts`). v0.15.0 was published with a stale `dist/` built before the version bump, so it reported `0.14.0` and the Homebrew formula's `--version` test would mismatch. Rebuilt after the bump; `dist/package.json` and `cuttlefish --version` now match the package version.

## [0.15.0] - 2026-05-22

### ♻️ Refactor
- **Kill the legacy naming soup** - the repo, home dir, npm package, and binary all converged on **cuttlefish**, but the project folder (`~/Projects/<legacy-name>`) and the inner package (`packages/<legacy-name>`) were the lone holdouts. Renamed the project root to `~/Projects/cuttlefish`, `packages/<legacy-name>` → `packages/cuttlefish`, and the CLI entry `bin/<legacy-name>.ts` → `bin/cuttlefish.ts`. The published npm package (`cuttlefish-cli`), the `cuttlefish` binary, and the `~/.cuttlefish` workspace are unchanged - no action needed for existing installs. All workspace/build/Formula/workflow/release-skill path references updated to match.

## [0.14.0] - 2026-05-21

### ✨ Features
- **Telegram voice/audio transcription** (#59) - `voice`, `audio`, and `video_note` messages are transcribed through the bundled `stt/stt.ts` (whisper.cpp) before reaching the engine, fixing the empty-`text` session-resume crash. Multi-language config → `auto`; concurrent voice notes are serialized to avoid OOM on small hosts, with a one-line "queued" ack. If STT is unavailable/empty, the message is dropped with a user-facing explanation instead of forwarding empty text.
- **Telegram file attachments** (#60) - documents, photos, videos, animations, and stickers are downloaded and surfaced via `msg.attachments` (UUID-named in `TMP_DIR` to avoid collisions), so the engine actually receives files instead of silently dropping them. `video_note` is routed to transcription (above), not attached, to avoid double-handling.

## [0.13.3] - 2026-05-20

### ✨ Features
- **Child-reply notification banner is back in the web UI** - when an employee (child) session replies, the parent session's chat shows a centered system banner again (live via the `session:notification` WS event, and on history reload). It was removed by the v0.13.0 "nuke notifications" cleanup along with the bell.

### 🪄 Polish
- **Dual-audience callback messages** - the child-reply notification is now decoupled: the parent **engine** (e.g. the COO) receives a full-context message with the child session id and API pointers to follow up, while the **web UI** shows a clean, simplified banner (`📩 <employee> replied` + a tidy preview) instead of the old noisy `GET /api/sessions/…?last=N` / `Preview:` blob. The gateway persists + emits the clean version for display and runs the engine on the full one.

## [0.13.2] - 2026-05-20

### 🪄 Docs
- **Align delegation guidance with restored callbacks** - the `template/CLAUDE.md`, `template/AGENTS.md`, and the runtime-injected delegation protocol (`context.ts`) disagreed about whether the gateway notifies a parent session: the templates still said "auto-notify, never poll" while `context.ts` (post-nuke) said "no callback, poll." Now that v0.13.1 restored the callback, all three describe the same **hybrid** model: the gateway wakes you on a child reply, with polling as a fallback so a missed callback never leaves a parent idle.

## [0.13.1] - 2026-05-20

### 🐛 Fixes
- **Restore parent-session callbacks** - the "nuke notifications" cleanup (v0.13.0) was meant to remove only the web notification bell, but it also stripped the backend mechanism that wakes a parent session when a child session replies. Child/employee sessions were finishing without ever notifying their parent/COO session, so delegated work returned silently and had to be polled for manually. Restores `notifyParentSession` and the `role:"notification"` message path (including the "don't interrupt a running parent turn" guard), `Employee.alwaysNotify`, `CuttlefishConfig.notifications`, and the `PATCH /api/org/employees/:name` endpoint. The web bell UI stays removed.

## [0.11.0] - 2026-05-18

### ✨ Features
- **Interactive Claude engine** - every Claude turn (cron, connectors, web Chat, web CLI) now runs the real interactive `claude` TUI inside a node-pty pseudo-terminal. Bills as `cc_entrypoint=cli`, preserving Max subscription past Anthropic's June 15, 2026 cutoff that ends `claude -p` subsidy.
- **Hook-driven turn boundaries** - per-session `--settings` file registers Claude Code's SessionStart/Stop/StopFailure/PreToolUse/PostToolUse hooks; a tiny `hook-relay.mjs` POSTs each event back to the daemon over loopback so turn lifecycle is detected without screen-scraping.
- **Per-session KEEP ALIVE control** - toggle in web UI decides whether a PTY survives across turns (snappy follow-ups, warm context) or is reaped after the grace window. Orphan PTYs reaped on daemon restart.
- **Web Chat ↔ CLI toggle per session** - `xterm.js` view of the live PTY (CLI mode) or parsed delta stream (Chat mode), persisted per session. One process, one billing event for either view.
- **Recently-viewed chat keep-alive cache** - chats stay mounted in the web UI for instant switching.
- **GatewayProvider consolidation** - single WebSocket replaces 5–7 per page in the web UI.

### ⚡ Performance
- **8–20s daemon GET latency → <100ms** during active turns. Root causes fixed:
  - Ring-buffer PTY scrollback (was O(N) string realloc per data chunk → O(1) chunk-list ring)
  - Transcript backfill made async + transactional (was sync `readFileSync` + N inserts per GET)
  - Async transcript tail with long-lived `FileHandle` (was sync `statSync`+`openSync`+`readSync` per file-watch event)
- **Web event-storm fix** - `events` array narrowed to frames consumers actually filter on; high-frequency consumers migrated to direct `subscribe()` callbacks.
- **rAF-coalesced xterm window resize**, `hasOutput` short-circuit, static-import for hook endpoint.

### 🐛 Fixes
- **Tab status no longer goes stale** - chat tabs subscribe to session lifecycle events; blue "in progress" dot clears on completion and survives reload.
- **No more title flash on tab click** - `sessionMeta` now tagged with its owning sessionId; effect refuses to write stale meta onto the newly-selected tab.
- **Orphan tabs after sidebar delete** - `session:deleted` events now close matching tabs.
- **Reconcile persisted tabs on load** - drops orphans, normalizes stale `running` status against authoritative server state.
- **Rate-limit wait cancels on user stop** - was only catching `"error"` status, missed the `"idle"` user-initiated stop case.
- **Heartbeat clears after session delete** - no more `status:"running"` writes against deleted rows.
- **Hook endpoint hardening** - loopback check moved ahead of body read, 64 KB body cap, `crypto.timingSafeEqual` secret comparison, empty-secret bypass guard.
- **File-mode 0o600 on `gateway.json`, `--settings`, and `~/.claude.json`** - hook secret no longer world-readable on shared machines.
- **HookRegistry buffer GC** - periodic sweep evicts entries whose TTL expired; closes long-running memory leak.
- **`streams` map cleanup on PTY exit**, **kill-mid-paste race closed** (`turnStarted` before `injectPrompt`), **PTY-reset control frame** sent to xterm on respawn, **async-tailer fd nulled on read error**.

### 🪄 Docs
- New README section: **"How the Claude engine works under the hood"** - PTY, hooks, transcript tail, KEEP ALIVE, Chat/CLI duality, and why we moved off `claude -p` before the subscription cutoff.

## [0.10.0] - 2026-04-28

### ✨ Features
- **Full Telegram connector** - web UI configuration, employee routing, typing indicators, media support
- **`/models` command + Opus 4.7 support** in Telegram (#50)
- **Cron job latency alerting** - Slack warning when scheduled jobs exceed threshold

### 🐛 Fixes
- **Slack `app_mention` handler** - bot now responds to `@Bot` mentions in channels; root channel messages without mention are correctly ignored (#46, thanks @lisovet)
- **`crypto.randomUUID` polyfill** - web UI no longer crashes when accessed over plain HTTP on LAN/Tailscale (#47, thanks @lisovet)
- **`body.model` honored** in `POST /api/sessions` and `/stub` - per-employee model routing now works for MCP and API clients (#45, thanks @papajade55-debug, closes #38)
- **Slack unfurl crash** - skip unfurl events that crashed the Claude engine (#44, thanks @MarockNRoll)

## [0.7.0] - 2026-03-19

### ✨ Features - Project Phoenix
- **Chat tabs** - Cmd+W close, Cmd+Shift+[/] switch, draft persistence, status indicators
- **Command palette** - cmdk-powered Cmd+K with actions, recents, sessions, skills search
- **Breadcrumb navigation** - context-aware breadcrumbs on all pages
- **ChatPane extraction** - reusable chat component decoupled from page
- **Enhanced sidebar** - expandable employee groups, pin/unpin, context menu, hover actions
- **React Query data layer** - query key factory, hooks for all resources, WS→cache invalidation bridge

### 🔧 Improvements
- **Tailwind migration** - 640→120 inline styles (81% reduction), shadcn token system
- **Header consolidation** - single 40px tab bar replaces 3 stacked headers on chat
- **Mobile UX** - more menu in top header, clean tab bar, responsive sidebar
- **Session state sync** - tabs and selected session stay in sync
- **Instant tab switching** - no scroll flash, useLayoutEffect for immediate scroll

### 🏗️ Infrastructure
- Goals CRUD API + SQLite table (backend, for future use)
- Cost aggregation API + budget enforcement system
- Mock engine for E2E tests
- Vitest setup (api + web), Playwright config, GitHub Actions CI workflow

### 🧹 Cleanup
- Removed: split view, goals/costs pages (no backend yet), 14 unused shadcn components
- Fixed: dual-fetch anti-pattern in sidebar, session delete via mutations
- Net: 81 files changed, +5,608 / -8,723 lines

## [0.3.0] - 2026-03-10

### 🔧 Improvements
- Codex engine now runs with `--dangerously-bypass-approvals-and-sandbox` - prevents Cuttlefish-managed Codex sessions from being constrained by CLI sandbox/approval defaults

## [0.2.0] - 2026-03-10

### ✨ Features
- Connector abstraction layer - connectors declare capabilities (threading, reactions, edits, attachments) and health status
- `replyMessage()` vs `sendMessage()` split - proper thread-aware message routing
- CronConnector - cron jobs are now message sources routed through SessionManager (unified flow)
- Slack config options - `shareSessionInChannel`, `allowFrom` whitelist, `ignoreOldMessagesOnBoot`
- Transport state tracking - new `transportState` field + queue depth visibility
- In-chat slash commands - `/cron list|run|enable|disable`, `/model <name>`, `/doctor`
- Runtime cron control - trigger/enable/disable jobs without restart
- Web UI: Slack settings toggles for new config options
- Web UI: Transport visibility - connector name, queue depth, transport state badges

### 🔧 Improvements
- Unified message routing - all sources flow through `SessionManager.route()` with uniform `IncomingMessage`
- Cron runner simplified - ~35% code reduction by delegating to SessionManager
- Capability-aware decorations - reactions/edits conditional on connector capabilities
- Config token masking - Slack tokens masked in `GET /api/config`
- Session queue monitoring - `getPendingCount()` and `getTransportState()`

### 🏗️ Infrastructure
- Build pipeline - web UI bundled into gateway dist
- Test suite - threads, queue, and registry tests using Node.js native test runner
- DB migration - auto-adds connector/transport columns, backfills from legacy fields

### 💥 Breaking Changes
- `Connector` interface expanded with new required methods: `replyMessage()`, `getCapabilities()`, `getHealth()`, `reconstructTarget()`
- `IncomingMessage` and `Session` types have new required fields
- `GET /api/connectors` response shape changed from `string[]` to objects with capabilities
- `startScheduler()` now takes `SessionManager` instead of engine map
- `sendMessage()` no longer posts to threads - use `replyMessage()`

## [0.1.1] - 2026-03-09

### 🐛 Bug Fixes
- Remove `@cuttlefish/web` workspace dependency from published package - was causing `unsupported URL type "workspace:"` error on `npm i -g cuttlefish-cli` (web UI is embedded as static files during build, not a runtime dependency)

### 🔧 Improvements
- Claude engine now runs with `--dangerously-skip-permissions` - prevents sessions from hanging on tool approval prompts in headless mode

## [0.1.0] - 2026-03-09

> **Historical note (2026-07-20):** despite the heading below, this was never
> actually published — internal versioning continued past this point through
> `0.23.4` without a real npm/GitHub release. The `[0.1.0] - 2026-07-20` entry
> above this one is the actual first public release; treat this entry as
> pre-launch/internal history, not a duplicate or a mistake.

First release of the Cuttlefish AI gateway platform.

### ✨ Core Platform
- Gateway server with HTTP REST API + WebSocket real-time events
- Session manager with context builder (32K char budget, progressive trimming)
- SQLite session registry with WAL mode
- Per-session serial execution queue
- File watchers for hot-reload (config, cron, org, skills)
- Daemon lifecycle management (start/stop/status as background process)
- Multi-instance support with dynamic home directory resolution

### ✨ Engines
- Claude Code CLI engine wrapper (spawn, JSON streaming, session resume)
- Codex SDK engine wrapper (in-process, streaming)
- Model/effort level passthrough and configuration

### ✨ CLI
- `cuttlefish setup` - bootstrap ~/.cuttlefish/ from templates
- `cuttlefish start` / `stop` / `status` - daemon management
- `cuttlefish create` / `list` / `remove` - instance management
- `cuttlefish nuke` - permanent instance deletion with safety prompts
- `cuttlefish migrate` - AI-assisted template migrations
- `cuttlefish skills` - skill discovery + skills.sh integration
- `--port` flag for custom port binding

### ✨ Connectors
- Slack connector (Socket Mode via @slack/bolt)
- Thread/DM/channel source-ref mapping
- Reaction workflow (👀 → ✅/❌)
- Message splitting for long responses
- Attachment download support

### ✨ Organization System
- Employee personas (YAML) with departments, ranks, engine assignment
- Org scanner with @mention routing
- Department boards for inter-agent task tracking
- Rich employee identity + generic connector context
- Dynamic COO naming via onboarding

### ✨ Skills System
- Markdown-based skill playbooks (SKILL.md with YAML frontmatter)
- 10 built-in skills: management, cron-manager, skill-creator, self-heal, onboarding, migrate, sync, status, new, find-and-install
- Skill symlink syncing to .claude/skills/ and .agents/skills/
- skills.sh marketplace integration
- Skills directory watcher with WebSocket change events

### ✨ Cron System
- node-cron scheduler with hot-reloadable jobs.json
- Run logging to JSONL files
- Delegation pattern (cron → COO → employee → review → deliver)
- Optional delivery to connectors

### ✨ Web UI
- Full Next.js 15 static dashboard
- Chat interface with voice recording, file attachments, rich markdown
- Session browser with detail view
- Org map (React Flow) with grid/feed views + employee detail panels
- Kanban board with drag-drop, tickets, employee assignment
- Cron visualizations - weekly schedule heatmap, pipeline grid
- Cost dashboard with charts, anomaly detection, WoW comparison
- Activity console with log browser + floating live stream widget
- Global search (Cmd+K)
- Settings page + onboarding wizard
- 5-theme CSS system with accent color support
- shadcn/ui components

### ✨ Session Context
- Rich context injection (identity, CLAUDE.md, config, org, skills, cron, connectors, API reference)
- Local environment awareness
- Lazy onboarding (stub session)

### 🏗️ Infrastructure
- pnpm + Turborepo monorepo
- TypeScript throughout
- Web UI bundled into CLI package
- CI workflow (GitHub Actions)
- README, CONTRIBUTING guide, LICENSE
