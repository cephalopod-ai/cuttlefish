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
- `docs/QDRANT_SETUP.md`: optional Qdrant setup and configuration.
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
- `docs/TODO_LEDGER.md`: current active documentation/governance TODO ledger.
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
- `docs/polish/polish-report.md`: latest code-polish stewardship report and
  linked baseline artifacts.
- `docs/known-diagnostics.md`: accepted non-actionable diagnostics that future
  audits should not re-report unless explicitly scoped.
- `docs/script-surface-map.md`: authoritative classification of npm scripts and CLI
  subcommands by destructiveness, interactivity, and suitability for automated sweeps;
  supersedes any generated surface-metadata that conflicts with it.
- `docs/engines-hermes.md`: Hermes engine behavior and caveats.
- [Meta Muse Code](engines-muse.md) covers setup, billing, transport selection and verified capabilities.
- [Management assessments](management-decisions.md) covers HR shadowing, Program Manager reviews, and provider policy.
- `docs/TWILIO_SMS.md`: Twilio SMS credential, sender, allowlist, and signed-webhook setup.
- `docs/orchestration/README.md`: provider-neutral matrix orchestration
  foundation, durable scheduler state, adapter contracts, CLI dry-run/observe
  commands, opt-in live run modes, git worktree execution, and orchestration
  HTTP routes.
- `docs/a2a-federation.md`: opt-in A2A 1.0 HTTP+JSON federation, inbound and
  outbound allowlists, authentication, task-state translation, operator routes,
  interoperability evidence, and current transport limits.

## Session and Audit Log Summaries

A December 12 follow-up reviewed the repair commit, with additional regression
cases for worktree loss, checkpoint dispatch, nested delegation and queue
recovery. See [the test ledger](TEST_LEDGER.md) and local report
`docs/audits/2026-12-12-cf26-patch-reaudit.md`.

December 12 workflow review and repairs covered 35 findings across scheduling,
review, board dispatch, delivery, management, file provenance and engine recovery.
See [workflow controls](feature_inventory.md#workflow-and-recovery),
[worktree recovery](orchestration/README.md#worktrees), [management assessments](management-decisions.md)
and [validation evidence](TEST_LEDGER.md). The local summaries are
`docs/audits/122026-audit-summary.md` and `docs/logs/session/122026-session-summary.md`.

November 25 Muse integration audit: two review passes over every change since
the November 1 audit, checked against the MSP schema exported from the installed
Muse 1.4.25 and against its launcher. Eleven Muse defects and one pre-existing
`cuttlefish migrate` defect were repaired with regression tests. The defects
included truncated answers reported as complete, dropped field-less deltas,
ignored approval refreshes, a catalog expiry that rejected discovered models,
and launcher self-updates removing the pinned build. See the
[Muse guide](engines-muse.md), [CHANGELOG.md](../CHANGELOG.md) and
[test ledger](TEST_LEDGER.md). Local-only detail:
`docs/audits/2026-11-25-muse-integration-audit.md`.

November 24 Muse integration added an optional MSP engine. Native macOS probes
verified subscription status, streaming and exact session resumption. A local
qualification report and session note document the outstanding capability gaps.
See the [Muse guide](engines-muse.md) and [test ledger](TEST_LEDGER.md).

November 1 non-security audit: a repository inventory, sampled domain reviews,
installed-provider compatibility checks and disposable browser/protocol probes
found 24 defects, now repaired. The final suite passed 4,316 tests across 501
files with three existing skips; typecheck, lint, build, ten fixture E2E tests
and package verification passed. See
[TEST_LEDGER.md](TEST_LEDGER.md), [TODO_HISTORY.md](TODO_HISTORY.md) and
[feature_inventory.md](feature_inventory.md) for tracked results and behavior.
Security was excluded. Real-provider generation, native Windows/Linux behavior
and the full 225-card playtest remain unverified. Detailed local-only evidence:
`docs/audits/2026-11-01-nonsecurity-audit.md` and
`docs/logs/session/112026/2026-11-01-nonsecurity-audit.md`.

September 27 playtest: a disposable gateway and Chromium pass over the standing
225-card library executed 25 cards (5 pass, 1 fail, 19 partial), blocked 7, and
did not start 193. It confirmed three defects: a board save that drops omitted
operator tickets, unknown CLI commands reported as extra arguments, and an
onboarding step that accepts an empty operator name. All three were repaired
the same day with regression tests; closure evidence is in
[TODO_HISTORY.md](TODO_HISTORY.md). The local report is
`docs/audits/grok-playtest-cuttlefish-27SEP26-findings.md`. The handoff is
`docs/logs/session/092026/2026-09-27-grok-playtest.md`. This is not a
full-library or compliance result.

September 16 evidence/authority implementation: authenticated ingress,
issuance-bound delegation, reviewed durable continuations, last dispatch checks,
stale-result fencing and uncertain recovery were implemented and exercised with
disposable inert gateways and a dashboard fixture journey. The tracked
[handoff](evidence-execution-authority.md) and [test ledger](TEST_LEDGER.md) contain
the maintained evidence and limitations. The local narrative is
`docs/logs/session/092026/2026-09-16-evidence-execution-authority.md`, indexed by
the current month's local-only session summary.

September 16 operational audit: catalog-guided source review and disposable
gateway/Chromium playtests produced persistence, startup, authentication,
attachment, cron, accessibility and CLI discovery repairs. Local validation,
explicit provider/platform gaps and held decisions are recorded in
[TEST_LEDGER.md](TEST_LEDGER.md) and [TODO_LEDGER.md](TODO_LEDGER.md).
The current machine's detailed report and monthly synthesis are local-only:
`docs/audits/2026-09-16-operational-audit.md`,
`docs/audits/092026-audit-summary.md`, and
`docs/logs/session/092026-session-summary.md`. These files may be absent from
another checkout and are not promoted for publication by this index update.

September 6 context modularization: the 957-line session context source is now
815 lines, with API guidance and budget selection extracted. Repaired summary
expansion and missing compact action guidance; repeated session-scoped audits
found zero remaining findings. Validation and limits are recorded in
`docs/audits/2026-09-06-context-source-modularization.md` and feature ledger 0124.

September 6 Kanban modularization: the 912-line board page is now 714 lines,
with board adapters and retention helpers extracted. Historical H4 and three
related data-boundary defects are repaired; scoped re-audits found zero
unresolved findings. Evidence and retained-UI limits are recorded in
`docs/audits/2026-09-06-kanban-source-modularization.md` and feature ledger 0123.

September 6 settings modularization: the 922-line configuration-section file
was reduced to a 493-line compatibility facade, with email and engine editors
extracted. A saved-model display defect was repaired; scoped re-audits found
zero unresolved findings. Validation and scope limits are recorded in
`docs/audits/2026-09-06-settings-source-modularization.md` and feature ledger 0122.

Raw session logs (`docs/logs/session/`) and audit details (`docs/audits/`)
are local-only artifacts: the repository `.gitignore` excludes both trees,
and per `docs/DOC_MAINTENANCE.md` they are not published unless a maintainer
explicitly selects and reviews them. Do not treat this index as a list of
tracked audit/session files.

September 2026: the resumed playtest used installed native engines, real local
IMAP, disposable gateway restarts/crashes, browser interactions and orchestration
recovery. Its final 225-card matrix records 18 Pass, 180 Partial, 17 Fail, and 10 Blocked;
21 findings were repaired, with one background-result observation still open.
The earlier report's broad local-environment blockers are superseded; permissions
were available. Detailed evidence remains local under the audit/session trees.

The September 5 user-workflow walkthrough separately traces setup, chat,
attachments, queue recovery, delegation, checkpoints, boards, cron and archives.
Its scoped send/recovery repairs and validation are recorded in
`docs/audits/2026-09-05-user-workflow-dataflow-repair.md` and feature ledger 0120.

The following baseline pair was previously tracked and was removed from the
published tree during log retention:

- `docs/audits/072026/2026-07-21-sb-cut-001-gate0-baseline.md` and
  `docs/logs/session/072026/2026-07-21-sb-cut-001-gate0-baseline.md`: the
  Gate-0 collaboration-prototype baseline record (initial evidence for
  SB-CUT-001). Historical versions remain available in Git history.

Curated summaries of completed campaigns (for example the August 2026
agent-skills audit and repair campaign, the July 2026 comprehensive audit and
repair campaign, and the SB-CUT-001 collaboration completion) are reflected
in `docs/TODO_LEDGER.md`, `docs/TODO_HISTORY.md`, and `docs/TEST_LEDGER.md`.
Retired `.giles/feature-ledger/` references are historical provenance; previously
tracked entries can be recovered from Git history, and other local entries may
be unavailable in a fresh checkout.

## FleetView Implementation Status

- `docs/plans/2026-07-10-fleetview-ux-implementation-plan.md`: the reference
  roadmap for the FleetView web dashboard. Phases 0–6 each have an implemented,
  scoped slice. Its dated implementation notes and historical ledger references
  describe the validation and residual backlog of those phases; they do not
  require current Giles tooling or establish current coverage.

## Historical Design And Planning Archives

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

- `docs/plans/`: early Cuttlefish design, implementation, auth UX,
  security-hardening, and chat-redesign planning archives.
- `docs/superpowers/specs/`: feature design specs.
- `docs/superpowers/plans/`: detailed implementation plans.

Historical archives are not current operator workflow documentation. They may
describe superseded experiments and should not override `README.md`,
`docs/USER_MANUAL.md`, `docs/SPECIFICATION.md`, `docs/ARCHITECTURE.md`, or
`docs/feature_inventory.md`.

- `docs/audits/2026-09-05-playtest-resumed-final.md`: final resumed playtest report, repair results, remaining limitations and explicit reasons for unexecuted variations.
- `docs/audits/2026-09-05-playtest-final-matrix.md`: all 225 card dispositions; partial coverage is not a pass.
- `docs/audits/2026-09-05-playtest-closing-review.md`: scoped transitive review and separate completeness inspection.
- `docs/audits/2026-09-05-queued-defect-repair.md`: repair of the queued/unresolved findings that needed no operator decision, and the decision-blocked backlog recorded in their place.
- `docs/audits/2026-09-05-orchestration-dataflow-walkthrough.md`: role/mode, trust-boundary and run-state maps for the agent-to-agent seams, the four findings repaired, and the four recorded as needing an operator decision.
- `docs/logs/session/092026/2026-09-04-playtest-resumption.md`: local reboot-resumption handoff and repair-validation checkpoints.
