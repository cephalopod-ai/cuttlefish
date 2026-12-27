## Tool-independent agent work

Dory and Giles are not prerequisites for agent work in this repository.
Do not require their CLIs, MCP tools, checkpoints, scans, sidecars, or feature
ledgers. Use current source, Git history, repository-native logs, and the
relevant tests for evidence; report skipped or unavailable checks honestly.

# Agent Execution Contract

This file is the canonical repo-wide instruction contract for coding, audit,
documentation, and maintenance agents. Adapter files — `CLAUDE.md`, `GEMINI.md`,
`CODEX.md`, `.github/copilot-instructions.md` — may add tool-specific execution
preferences but must not redefine, duplicate, or weaken this contract. On
conflict, `AGENTS.md` wins.

Rationale and longer-form working practices live in
[`docs/agent/working-practices.md`](docs/agent/working-practices.md).

<!-- fleet-tiering-core -->
## Normative Core

Front-loaded so that a provider which truncates long instruction files still
receives the binding rules (a Codex-style `project_doc_max_bytes` defaults to
32 KiB, and global instructions count toward that cap). Later sections
elaborate these rules and must not weaken them.

Precedence: operator task instructions → this Normative Core → later sections
of this file → adapter files (`CLAUDE.md`, `GEMINI.md`, …), which carry
provider-specific execution preferences only.

- **Inspect before modifying.** Read the surrounding code, tests, docs and
  conventions first, and preserve them. Do not invent APIs, imports, paths,
  configuration keys, or commands.
- **Stay in scope.** One coherent task per run; make the smallest coherent
  change; disclose adjacent edits instead of widening scope silently.
- **No fake success.** Never present a stub, placeholder, or canned response as
  working, and never suppress errors to make tests, logs, or reports look clean.
- **Validate before completion.** Run the checks in the Validation section and
  state exactly what passed, failed, or was not run; report work as partially
  validated when only part of the change was verified.
- **Preserve operator work.** Do not delete or overwrite in-progress files, and
  never revert existing changes you were not asked to revert. Uncommitted files
  are repository state, not a failure.
- **Artifact placement.** Durable audit summaries → `docs/audits/`;
  human-authored session/handoff logs → `docs/logs/session/<MMYYYY>/` (NOT the
  repo root and NOT top-level `logs/`, which holds generated telemetry and raw
  evidence). Generated compliance artifacts stay under their generator's output
  path.
- **Evidence, not verdicts.** Scanner output is advisory until a fresh scan
  promotes it; record evidence rather than declaring compliance. Clear a
  blocking finding by fixing the repo or by recording a governed exception in
  `governance/exceptions.yaml`, never by inline suppression.

Nested `AGENTS.md` files (e.g. `docs/AGENTS.md`) add local placement rules for
their subtree and defer to this root.
<!-- / fleet-tiering-core -->

## Repository Contract

Cuttlefish is a lightweight AI gateway daemon that orchestrates professional AI coding
CLIs (Claude Code, Codex, Antigravity). It is a **pnpm + Turborepo TypeScript
monorepo**. It declares `family: application`, `repo_type: service`,
`repo_profile: service_backend` in `governance/repo_config.yaml`.

- Packages: `packages/cuttlefish` (core gateway daemon + CLI, published as `cuttlefish-cli`)
  and `packages/web` (Vite + React dashboard served by the daemon).
- Canonical control surfaces: `AGENTS.md`, `governance/`, `schemas/`,
  `control/`, and `docs/`.
- Purpose: wrap battle-tested engine CLIs behind one daemon and add only routing,
  scheduling, connectors, and the org system — "a bus, not a brain".

### Hard boundaries

- Frozen paths: `control/**` and `governance/**`. Do not edit them unless the
  task explicitly requires it and authority allows.
- Do not modify generated artifacts, vendored files, lockfiles, or
  `packages/*/dist` and `packages/*/out` unless the task requires it.
- Never break the Claude subscription / interactive-PTY billing path (see
  `README.md`, "How the Claude engine works").
- Never commit secrets or `~/.cuttlefish` runtime state.

## Validation evidence

- README.md and docs/INDEX.md are required read-order surfaces for repository
  orientation.
- Mermaid diagrams must follow `docs/agent/mermaid-diagram-guidance.md`.
- Documentation patch rules: documentation must be source-grounded; no invented
  or fabricated facts, claims, or docs; verify before writing.
- orchestrator/router file contract: router files are allowed to grow in number
  of registrations, but not in domain behavior.
- Orchestrator/router file contract: orchestrator/router files may only
  register routes/commands, parse shallow adapter inputs, call domain services,
  sequence high-level workflow steps, and translate service outputs. They must
  not host business rules, persistence mutation, validation algorithms,
  lifecycle/state machines, dedup/merge/repair logic, or archive/file parsing;
  new non-routing behavior belongs in focused domain modules.
## Documentation Rules

- `docs/archive/` holds historical records only. Exclude it from routine scans;
  read `docs/archive/LEDGER.md` first and open a named entry only for provenance.

- `README.md` and `docs/INDEX.md` are the orientation surfaces. Keep
  `docs/INDEX.md` aligned with new or renamed operator-facing docs and with the
  current month's log/audit summaries.
- Public CLI/API/UI surfaces are catalogued in `docs/feature_inventory.md`; keep it current.
- Use explicit status language (implemented, partially validated, residual risks),
  and update docs in the same change set as the behaviour they describe.
- Do not claim production readiness for scaffolded surfaces without evidence.

## Compliance

Governance posture for this repo lives under `governance/`:
- `governance/repo_config.yaml`, `governance/repo_manifest.yaml`, and
  `governance/policy.yaml` define the repo type and policy.
- Blocking findings/actions must be remediated or explicitly justified through the
  governed exception workflow (`governance/exceptions.yaml`).
- Informational findings are non-blocking unless a policy explicitly elevates them.
- Keep `family: application`, `repo_type: service`, and `repo_profile: service_backend`
  aligned with the actual repo structure.

## Validation

This monorepo's authoritative checks (run from the repo root):

```bash
pnpm typecheck   # turbo tsc --noEmit across packages
pnpm test        # turbo test (Vitest across the workspace packages)
pnpm lint        # turbo lint
pnpm build       # turbo build (also copies packages/web/out -> packages/cuttlefish/dist/web)
```

For routine repairs, prefer tests scoped to the changed behavior. For example:

```bash
pnpm --filter cuttlefish-cli exec vitest run src/cli/__tests__/distribution-contract.test.ts
pnpm --filter @cuttlefish/web exec vitest run src/main.test.tsx
```

Run workspace typecheck and lint for implementation changes. Use the full
`pnpm test` gate for broad audits, merge/release validation, or changes whose
cross-package impact is not covered by focused tests. Run `pnpm build` when
package contents, generated output or runtime build behavior is affected. State
which checks passed, failed or were deferred; a partial check is partial
validation.

## Canonical filename

Use `AGENTS.md` (uppercase) as the single canonical instruction file for this repository.

<!-- audit-retention-convention -->
## Audit File Retention

Audits are written under `docs/audits/`. The entire `docs/audits/` tree is a
**git-ignored local artifact** — audit detail files and monthly summaries live only
on the machine that produced them and are not part of the published repo.

Writing a new audit: write `docs/audits/YYYY-MM-DD-<slug>.md` (optionally bucket it
under `docs/audits/MMYYYY/`). Keep findings with evidence paths, observed vs.
expected behavior, and remediation guidance.
<!-- /audit-retention-convention -->

<!-- session-log-convention -->
## Session and Activity Log Retention

Human-authored session logs, activity logs, repair logs, handoff notes, and agent
run narratives belong under `docs/logs/`, not a top-level `logs/`. New session logs
should be written to `docs/logs/session/<MMYYYY>/<YYYY-MM-DD>-<slug>.md`.

Both `docs/logs/` and the top-level `logs/` (generated runtime telemetry such as
`logs/agent-activity.jsonl`) are **git-ignored local artifacts** — they are not part
of the published repo.
<!-- /session-log-convention -->

## Compact checklist

1. Read this file, then `README.md` and `docs/INDEX.md`.
2. Name the one task for this run and the files it touches.
3. Read those files, their tests, and any nested `AGENTS.md` before editing.
4. Make the smallest change that completes the task; do not bundle unrelated fixes.
5. Keep out of `control/**` and `governance/**` unless the task requires them.
6. Write new artifacts to the paths named above; do not create parallel trees.
7. Run the applicable checks in Validation; prefer focused tests for routine repairs
   and the full test gate for broad audits or merge/release validation.
8. Report what passed, what failed, what you skipped, and what remains open.

## Repository stewardship

Check service boundaries, schema consumers and operational recovery.

Use local contracts and current source. No Giles installation or sidecar is
needed. Preserve local approval gates, safety rules and mandatory reads.
For the affected scope, identify who owns each contract and who consumes it.
Keep one authoritative record per fact. Link superseded guidance to its
replacement and retain provenance. Treat archives as historical evidence.
Verify generation, retention and downstream use before excluding artifacts.

Report the objective, result, changes, checks and evidence, open issues and
any next step. Separate check execution from finding status and confidence.
Distinguish self-checks from independent verification and actual delivery.

## Sensitive data, PII, and `.gitignore`

- Whenever sensitive data or personally identifiable information (PII) is
  involved — including real names, personal or family emails, phone numbers,
  addresses, credentials, signing profiles or certificates, device IDs, local
  machine paths, private logs, exports, or audit reports — keep it out of
  tracked files.
- Ensure repository-owned `.gitignore` rules cover those paths **before**
  creating, writing, or staging any such file, and verify both ignore
  matching (`git check-ignore -q --no-index -- <path>`) and index absence
  (`git ls-files -ci --exclude-standard` returns nothing unintended).
- Use synthetic examples (`example.com`, `555-01xx`, `192.0.2.x`) in tracked
  code, tests, fixtures, and documentation.
