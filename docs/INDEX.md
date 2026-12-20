# Documentation Index

This index lists operator-facing docs that are maintained in this checkout.
Audit and session logs under `docs/audits/` and `docs/logs/` are local-only
artifacts unless explicitly published. Both trees are listed in `.gitignore`,
which suppresses only *untracked* files, so a file deliberately added there
stays tracked and published; the audit files linked individually below are
those deliberate cases.

## Current Operator Docs

- [docs/AGENTS.md](AGENTS.md): documentation-subtree guidance (defers to root `AGENTS.md`).
- `README.md`: public overview and install/use workflow.
- `CHANGELOG.md`: release/version history, including the failed `v0.1.0`
  pre-release and its non-installable status.
- `docs/INSTALL.md`: operator install matrix (Windows / macOS / Linux; npm,
  Homebrew, GitHub platform archives, source) including `scripts/install.ps1`
  and `scripts/package-windows.ps1`.
- `docs/RELEASING.md`: release contract for the npm package, GitHub platform
  archives, and Homebrew formula; documents the historical failed `v0.1.0`
  pre-release accurately.
- `docs/changes/releases/v0.23.9.md`: current release statement covering the
  A2A/Vibe recovery content plus provider-driven CLI and model compatibility.
- `docs/changes/releases/v0.23.8.md`: historical statement for the unpublished
  A2A/Vibe recovery candidate incorporated into v0.23.9.
- `docs/changes/releases/v0.23.7.md`: v0.23.7 public release statement covering
  trust-boundary hardening, runtime/data-integrity repairs, Windows readiness,
  and operator-impacting upgrade notes; currently marked incomplete because
  npm, platform assets, and Homebrew remain at v0.23.6.
- `docs/changes/releases/`: per-release statements for prior versions
  ([v0.23.9](changes/releases/v0.23.9.md),
  [v0.23.8](changes/releases/v0.23.8.md),
  [v0.23.7](changes/releases/v0.23.7.md), [v0.23.6](changes/releases/v0.23.6.md),
  [v0.23.5](changes/releases/v0.23.5.md),
  [v0.23.4](changes/releases/v0.23.4.md), [v0.1.0](changes/releases/v0.1.0.md),
  [v0.0.3](changes/releases/v0.0.3_resource_mgt_improve.md),
  [v0.0.2](changes/releases/v0.0.2-workinprogress.md),
  [v0.0.1](changes/releases/v0.0.1-rebrand-jinn.md) — the pre-`0.23.x` tag
  names CHANGELOG.md's history note refers to).
- `docs/USER_MANUAL.md`: maintained user manual for setup, workflows,
  persistence, recovery, and troubleshooting.
- `docs/QDRANT_SETUP.md`: optional standalone Qdrant container for development.
- `docs/ARCHITECTURE.md`: current architecture summary, component map,
  persistence map, boundaries, risks, and extension points.
- `docs/SPECIFICATION.md`: source-grounded product specification with
  requirement IDs and validation requirements.
- `docs/IMPLEMENTATION_DIAGRAMS.md`: Mermaid diagrams for runtime, docs, and API
  routing.
- `docs/feature_inventory.md`: implemented CLI/API/UI surfaces and fidelity gaps.
- `docs/TEST_LEDGER.md`: current validation evidence and test coverage map.
- `docs/evidence-execution-authority.md`: maintained gateway implementation and
  operator handoff, source-to-action coverage, delegation/approval/dispatch
  contracts, compatibility, recovery and external-runtime limitations.
- `docs/test_scenarios/README.md`: end-to-end playtest scenario library for
  exploratory user-facing test passes (derived from the `audit-playtest-app`
  baseline), plus per-surface scenario files under `docs/test_scenarios/`
  (`01`–`10` core surfaces; `11` model selection/switching; `12` failover;
  `13` inter-agent communication; `14` authorization/approvals; `15`
  stress/adversarial load; `16` autonomous operation and integrity boundaries;
  `17` operations/data lifecycle; `18` orchestration control-plane semantics;
  `19` manager handoff, operator-attention, and delegated-job completion;
  `20` session authority collision, arbitration, and human-notification semantics).
- `docs/test_scenarios/PLAYTEST_EXECUTION.md`: required disposable-state,
  capability-gate, evidence, cleanup, and reporting contract for executing the
  scenario library without overstating partial coverage.
- [docs/TODO_LEDGER.md](TODO_LEDGER.md): the only active work queue, covering confirmed
  defects, release controls, engineering follow-ups and operator decisions.
- [docs/CONTROL_PLANE_RUNBOOK.md](CONTROL_PLANE_RUNBOOK.md): commands for the GitHub and npm
  settings that block the next release.
- `docs/TODO_HISTORY.md`: closed defects and completed TODOs with preserved
  closure evidence.
- `docs/DECISION_LOG.md`: accepted and deferred documentation/governance
  decisions.
- `docs/DOC_MAINTENANCE.md`: documentation update contract for future changes.
- `docs/DOCUMENTATION_INVENTORY.md`: inventory of canonical, current,
  historical, local-only, and generated documentation surfaces.
- `docs/STRUCTURE_COMPLIANCE.md`: historical August 16 structure/retention review;
  its tool observations and recommendations are not current prerequisites.
- `docs/UPSTREAM_DIFF_BASELINE.md`: source-grounded comparison between this
  checkout and the configured upstream baseline.
- `docs/LOG_ARCHIVE.md`: raw-log retention policy and durable summary index.
- `docs/agent/mermaid-diagram-guidance.md`: local guidance for Mermaid diagrams
  in architecture and workflow docs.
- `docs/polish/polish-report.md`: latest code-polish report. Its neighbours are
  dated baseline records.
- `docs/known-diagnostics.md`: accepted non-actionable diagnostics that future
  audits should not re-report unless explicitly scoped.
- `docs/script-surface-map.md`: authoritative classification of npm scripts and CLI
  subcommands by destructiveness, interactivity, and suitability for automated sweeps;
  supersedes any generated surface-metadata that conflicts with it.
- `docs/engines-hermes.md`: Hermes engine behavior and caveats.
- [Meta Muse Code](engines-muse.md) covers setup, billing, transport selection and verified capabilities.
- [Management assessments](management-decisions.md) covers HR shadowing, Program Manager reviews, and provider policy.
- `docs/TWILIO_SMS.md`: Twilio SMS credential, sender, allowlist, and signed-webhook setup.
- [Offline orchestration experiments](orchestration/experiments.md) and [workflow interoperability](orchestration/interop.md) document local qualification and limits.
- [Verified runs](orchestration/README.md#verified-runs) covers authorization, check limits, gate decisions, recovery and local replay.
- `docs/orchestration/README.md`: provider-neutral matrix orchestration
  foundation, durable scheduler state, adapter contracts, CLI dry-run/observe
  commands, opt-in live run modes, git worktree execution, and orchestration
  HTTP routes.
- `docs/a2a-federation.md`: opt-in A2A 1.0 HTTP+JSON federation, inbound and
  outbound allowlists, authentication, task-state translation, operator routes,
  interoperability evidence, and current transport limits.

## Review And Audit History

Results and evidence for each pass are in [TEST_LEDGER.md](TEST_LEDGER.md), and
closed findings are in [TODO_HISTORY.md](TODO_HISTORY.md). Open items are only in
[TODO_LEDGER.md](TODO_LEDGER.md). Detailed reports stay on the machine that wrote
them, so a local report named here may be missing from your checkout.

| Date | Pass | Outcome | Maintained reference |
|---|---|---|---|
| 2026-12-20 | Antigravity turn handling at 67493b0 | Repaired stale answers, terminal exit handling and conversation selection. Tested locally with simulated terminals. | [Session recovery](feature_inventory.md#session-limits-and-recovery-2026-12-19) and [test evidence](TEST_LEDGER.md) |
| 2026-12-19 | Claude audit of 6be15b6 | Repaired turn outcomes, run limits, process cleanup, cost reporting, dashboard behavior and production dependencies. Focused validation only. | [Upgrade notes](../README.md#run-limits-and-upgrade-notes) and [test evidence](TEST_LEDGER.md) |
| 2026-12-13 | Review of 57ac1b8 | Repaired revision replay, Git finding paths, shadow ranking conflicts and Vitest name handling. | [Test results](TEST_LEDGER.md) and [closed findings](TODO_HISTORY.md) |
| 2026-12-13 | Phase 2 follow-up | Assignment coverage, billing and model identity, isolated Vitest, structured review and local recovery. Live and peer qualification pending. | [Operator guide](orchestration/README.md#isolated-vitest-suites) and [pilot protocol](orchestration/experiments.md#supervised-provider-pilot) |
| 2026-12-13 | Phase 2 orchestration | Recovery, provider identity, validation, task metrics and advisory routing. Offline evidence only. | [Operator guide](orchestration/README.md#verified-runs) |
| 2026-12-13 | Verified runs and handoffs | Commit review and follow-up repairs for approval evidence, lane selection and screened handoffs. Local regression tests only. Live providers unqualified | [Operator guide](orchestration/README.md#verified-runs) |
| 2026-12-13 | Documentation, queue and comment review | One work queue, corrected release runbook, defects reproduced and recorded, `WT-ENC-001` and `WT-CONF-001` repaired | [TODO_LEDGER.md](TODO_LEDGER.md#confirmed-code-defects) |
| 2026-12-12 | Workflow repair re-audit | 16 follow-up findings repaired | [Worktree recovery](orchestration/README.md#worktrees) |
| 2026-12-12 | Workflow, data and orchestration audit | 35 findings repaired, partially validated | [Workflow and recovery](feature_inventory.md#workflow-and-recovery), [management assessments](management-decisions.md) |
| 2026-11-25 | Muse integration audit | 11 Muse defects and one `migrate` defect repaired | [Muse guide](engines-muse.md) |
| 2026-11-24 | Muse engine integration | Optional subscription engine added | [Muse guide](engines-muse.md) |
| 2026-11-01 | Non-security audit | 24 defects repaired, security excluded | [TODO_HISTORY.md](TODO_HISTORY.md) |
| 2026-09-27 | Partial playtest | 25 of 225 cards run, three defects repaired | [TODO_HISTORY.md](TODO_HISTORY.md) |
| 2026-09-16 | Evidence and execution authority | Delegation, dispatch and recovery controls added | [Evidence and authority](evidence-execution-authority.md) |
| 2026-09-16 | Operational audit | Startup, persistence, accessibility and CLI repairs | [TEST_LEDGER.md](TEST_LEDGER.md) |
| 2026-09-06 | Source modularization | Settings, Kanban and session context split into smaller modules | [TEST_LEDGER.md](TEST_LEDGER.md) |
| 2026-09-05 | Resumed playtest and workflow walkthroughs | 225 cards recorded: 18 pass, 180 partial, 17 fail, 10 blocked. 21 findings repaired | [TODO_HISTORY.md](TODO_HISTORY.md) |

Raw session logs (`docs/logs/session/`) and audit details (`docs/audits/`) are
ignored by Git and are not published unless a maintainer selects and reviews them.
[LOG_ARCHIVE.md](LOG_ARCHIVE.md) has the retention policy. The July 2026 Gate-0
baseline for SB-CUT-001 was once tracked and remains in Git history. References to
`.giles/feature-ledger/` are historical provenance.

## FleetView Implementation Status

- `docs/plans/2026-07-10-fleetview-ux-implementation-plan.md`: the reference
  roadmap for the FleetView web dashboard. Phases 0–6 each have an implemented,
  scoped slice. Its dated implementation notes and historical ledger references
  describe the validation and residual backlog of those phases; they do not
  require current Giles tooling or establish current coverage.

## Historical Audit Baselines

- `docs/cloud-audit/AUDIT-BASELINE-2026-06-30.md`
- `docs/cloud-audit/AUDIT-SWEEP-2026-07-01.md`
- `docs/cloud-audit/FORK-READINESS-2026-06-30.md`
- `docs/cloud-audit/FULL-AUDIT-PLAYTEST-2026-07-10.md`
- `docs/cloud-audit/PLAYTEST-THEME-2026-07-01.md`
- `docs/cloud-audit/REPAIR-CAMPAIGN-2026-07-10.md`
- `docs/cloud-audit/SECURITY-FINDINGS-2026-06-30.md`
- `docs/cloud-audit/SECURITY-FINDINGS-audit-security-2026-07-02.md`
- `docs/cloud-audit/SYSTEM-EVALUATION-2026-07-04.md`

These are historical audit inputs. They retain their original observations and do
not override the canonical operator documentation or the active TODO ledger.

## Historical Design And Planning Archives

- `docs/plans/`: early Cuttlefish design, implementation, auth UX,
  security-hardening, and chat-redesign planning archives.
- `docs/superpowers/specs/`: feature design specs.
- `docs/superpowers/plans/`: detailed implementation plans.

Historical archives are not current operator workflow documentation. They may
describe superseded experiments and should not override `README.md`,
`docs/USER_MANUAL.md`, `docs/SPECIFICATION.md`, `docs/ARCHITECTURE.md`, or
`docs/feature_inventory.md`.
