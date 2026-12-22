# Cuttlefish Specification

## Scope

Cuttlefish is a local gateway daemon and dashboard for orchestrating professional AI
coding CLIs. It wraps existing engine CLIs behind one daemon, adds routing,
organization/delegation, connectors, scheduling, skills, file handling, and
operator dashboards.

## Non-Scope

- Cuttlefish is not a model provider and does not implement its own model reasoning loop.
- Cuttlefish does not replace official engine authentication flows.
- Cuttlefish does not make local-only audit/session/Giles artifacts part of the public source tree by default.

## Actors / Users

- `operator`: human running `cuttlefish setup`, `cuttlefish start`, and the dashboard.
- `engine CLI`: external tool such as Claude Code, Codex, Grok, Antigravity, Pi, Hermes, or Kiro.
- `employee`: configured org persona that selects an engine/model/role.
- `connector user`: user interacting through Slack, Twilio SMS, WhatsApp, or similar connectors. Discord and Telegram connectors were removed (`DEC-20260628-006`); they are no longer part of the connector surface.
- `manager/executive`: org role authorized for orchestration/hold operations.

## Core Entities

- `Session`: persisted conversation/work unit with messages, engine state, metadata, media, blocks, and cost context.
- `Engine`: CLI-backed execution adapter with model/effort capability metadata.
- `Employee`: YAML org role with persona, department, rank, engine, model, and reporting metadata.
- `Ticket`: kanban board item that may dispatch into a Cuttlefish session.
- `Orchestration task`: scheduler-owned work request with roles, leases, continuations, holds, worktrees, telemetry, and optional dual-lane artifacts.
- `Artifact`: uploaded, downloaded, generated, input, or manually attached file
  metadata with managed storage constraints, hash/source metadata, and optional
  producing run identity.
- `Run attachment`: normalized run-scoped resource reference for a file, folder,
  URL, or prior artifact, with access mode and intended-use metadata.
- `Human checkpoint`: run-scoped pause-for-decision record with decision intent,
  rationale, affected resources/actions, decision options, approver metadata,
  notes, and resulting action.
- `Run bundle`: a portable exported directory for one completed run containing
  session state, summary, copied artifacts, filtered logs, manifest, and error
  data.
- `External knowledge envelope`: provider-neutral, versioned event record for
  optional downstream export and lookup.

## Functional Requirements

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| REQ-CLI-001 | Provide CLI commands for setup, start, stop, restart, status, pairing, single-instance inspection, skills, migration, and orchestration; lifecycle commands and `list` use the active Cuttlefish home. | verified | `packages/cuttlefish/bin/cuttlefish.ts`, `shared/instance-home.ts`, `cli/instances.ts` |
| REQ-WEB-001 | Serve a Vite/React dashboard with project/session Team and Management collaboration, chat, kanban, cron, activity/logs, limits, org, settings, skills, file, and orchestration surfaces; chat model and effort selections apply to the next queued turn, stale `/talk` links redirect to Team, and unknown client paths show a not-found page with a link to the chat landing route. | verified | `packages/web/src/main.tsx`, `packages/web/src/main.test.tsx`, `gateway/__tests__/session-write-routes.test.ts`, `docs/feature_inventory.md` |
| REQ-COLLAB-001 | Project collaboration must project recursive root-session trees and unified activity without replacing session transport; structured Team and Management recipients, delivery receipts, one-turn eligible authority, stable URL/filter state, and guarded atomic tree deletion must preserve existing session authorization and communication boundaries. | verified | `packages/contracts/src/collaboration.ts`, `packages/cuttlefish/src/collaboration/`, `packages/cuttlefish/src/gateway/__tests__/collaboration-routes.test.ts`, `packages/cuttlefish/src/sessions/__tests__/registry-collaboration.test.ts`, `packages/web/src/components/chat/collaboration-pane.tsx` |
| REQ-ENGINE-001 | Dispatch work through installed engine CLIs rather than internal model providers. | verified | `README.md`, `packages/cuttlefish/src/engines/*` |
| REQ-CLAUDE-001 | Run Claude Code through the official CLI/PTTY path for subscription-friendly turns. | verified | `README.md`, Claude engine tests |
| REQ-FILES-001 | Preserve managed upload/read/download/delete behavior through stable `/api/files` routes. | verified | `packages/cuttlefish/src/gateway/__tests__/files-facade-seam.test.ts` |
| REQ-ARTIFACTS-001 | Maintain a local artifact registry for files created, consumed, downloaded, or attached during Cuttlefish runs, including hash, source, run, tag, validation, and bundle-manifest metadata. | verified | `packages/cuttlefish/src/gateway/__tests__/artifact-registry.test.ts` |
| REQ-ATTACH-001 | Provide a standard run-resource attachment contract for files, folders, URLs, and prior artifacts, including access mode, intended use, producing-run metadata, and run-scoped persistence. | verified | `packages/cuttlefish/src/gateway/__tests__/run-attachments.test.ts` |
| REQ-CHECKPOINT-001 | Provide a generic human checkpoint/approval-gate primitive that can pause a run, record the decision trail, and resume or stop the run after human input. | verified | `packages/cuttlefish/src/gateway/__tests__/checkpoints.test.ts` |
| REQ-ORG-APPROVAL-001 | A chat may submit an authenticated org-change proposal. Its originating-session/material-bound approval may be resolved by an authenticated operator or an eligible explicit delegate within current scope. Direct org approve/reject/apply routes remain operator-only. Conversational text is not a decision. | implemented; locally tested 2026-09-16 | `auth-gate.test.ts`, `scoped-token-forbidden.test.ts`, `hr-steward.test.ts`, `execution-authority.test.ts` |
| REQ-KNOWLEDGE-001 | Provide a provider-neutral external knowledge seam with a durable local outbox and versioned exported events for checkpoint decisions and completed session summaries. | verified | `packages/cuttlefish/src/gateway/__tests__/checkpoints.test.ts`, `packages/cuttlefish/src/sessions/__tests__/external-outbox.test.ts` |
| REQ-KNOWLEDGE-002 | Keep external knowledge export optional and non-authoritative: default installs must work with no downstream service, and sink/read-provider failures must not block primary user workflows. | verified | `packages/cuttlefish/src/knowledge/__tests__/outbox-service.test.ts`, `packages/cuttlefish/src/gateway/__tests__/knowledge-routes.test.ts` |
| REQ-BUNDLE-001 | Export a completed run as a portable bundle containing run state, summary, copied artifacts, filtered logs, manifest, and error data without bundling unrelated workspace files. | verified | `packages/cuttlefish/src/gateway/__tests__/run-bundles.test.ts` |
| REQ-ORCH-001 | Route `/api/orchestration/*` through the canonical API router and support status/control surfaces. | verified | `packages/cuttlefish/src/gateway/api.ts`, `api-orchestration-routing.test.ts` |
| REQ-GOV-001 | Keep local generated governance/runtime artifacts out of the public tracked source tree. | verified | `.gitignore`, `AGENTS.md` |
| REQ-EA-001 | Derive origin/parentage from admitted transport and registry relationships; retain host-owned task generations and attenuated child restrictions independently of source/persona/proposed metadata. Corrupt required state denies dependent execution; historical records do not issue grants. | implemented; local inert validation 2026-09-16 | `packages/contracts/src/execution-boundary.ts`, `sessions/execution-boundary.ts`, `gateway/__tests__/execution-authority.test.ts` (`CUT-EA-001/010/012/013`) |
| REQ-EA-002 | Preserve explicit COO/Program Manager delegation on the existing role/model policy, binding unique issuance, lifetime, session/generation and current configuration; intersect live scopes and constrain decisions to own/direct-child resources. | implemented; local authenticated fixture validation 2026-09-16 | `sessions/operator-delegation.ts`, `gateway/manager-auth.ts`, `gateway/__tests__/execution-authority.test.ts` (`CUT-EA-002/003/004/014`) |
| REQ-EA-003 | Bind decisions to reviewed material/policy; reject delegated resume rewriting; persist stable decision/queue intent and revalidate current authority, producer attempt and allocation at the last invocation boundary. Stale results cannot release replacement holds. | implemented; local service/process validation 2026-09-16 | `gateway/approval-binding.ts`, `gateway/approval-decisions.ts`, `gateway/session-dispatch-authorization.ts`, `execution-authority.test.ts`, `execution-authority-restart.test.ts` (`CUT-EA-005/006/007/008`) |
| REQ-EA-004 | Refuse protected read-only dispatch on unsupported adapters, preserve restrictions on fallback/recovery, bind outbox destinations and relay operations, recheck outbound peer policy/task after discovery, and retain ambiguous effects as uncertain without automatic replay. | implemented; local inert/argument validation 2026-09-16 | `engines/codex.ts`, `a2a/outbound.ts`, `orchestration/__tests__/run-mode.test.ts`, `knowledge/__tests__/outbox-service.test.ts`, `gateway/__tests__/execution-authority.test.ts` (`CUT-EA-009/011/015`); [capability limits](evidence-execution-authority.md#capability-and-delivery-limits) |
| REQ-EA-005 | Preserve attributed historical evidence and bounded available-input derivation without reconstructing present belief, live grants or model reasoning dependencies. Essential context distinguishes evidence/proposals/results from governing instructions and host decisions; review UI echoes revisions and preserves denied drafts. | implemented; local core/browser fixture validation 2026-09-16 | `sessions/context.ts`, `knowledge/envelopes.ts`, `gateway/run-bundles.ts`, `execution-authority.test.ts` (`CUT-EA-012/013/014`), `e2e/authority-review.spec.ts` |
| REQ-CLI-002 | Root and subcommand help must exit successfully without executing command actions; missing subcommands and unknown help targets retain error exit codes. Essential sessions-database setup failure must stop initialization; occupied-port startup refusal names a free-port/configuration remedy. Gateway PID admission rejects malformed/nonpositive identities before signalling or mutation; lock recovery retains its invalid/dead-owner policy. | implemented; locally tested 2026-09-16 | `bin/cuttlefish.ts`, `cli/setup.ts`, `cli/__tests__/orchestration-cli-registration.test.ts`, `cli/__tests__/setup.test.ts`, `cli/start.ts`, `cli/__tests__/start.test.ts`, `gateway/lifecycle-pid.ts`, `gateway/__tests__/lifecycle-pid.test.ts` |
| REQ-CONFIG-001 | API config saves preserve unreadable or invalid existing YAML and report a named 409; request validation remains 400. | implemented; locally tested 2026-09-16 | `gateway/config-update-service.ts`, `gateway/__tests__/config-put-roundtrip.test.ts` |
| REQ-CRON-001 | New cron identities and normalized log names are unique; history uses the same log-path derivation as writers. Mutations must preserve invalid complete state even after a degraded runtime read. Backup messages describe observed copy success or failure. | implemented; locally tested 2026-09-16 | `cron/jobs.ts`, `cron/scheduler.ts`, `cron/validation.ts`, `gateway/__tests__/route-hardening.test.ts`, `cron/__tests__/jobs.test.ts` |
| REQ-AUTH-001 | HTTP authorization and API dispatch share parsed path semantics. Pairing-code production requires administrator authority; scoped session creation uses the live caller's identity as the child parent. | implemented; native fixture validation 2026-09-16 | `gateway/request-url.ts`, `gateway/api/routes/auth.ts`, `gateway/create-session.ts`, `gateway/__tests__/auth-principal-policy.test.ts`, `gateway/__tests__/transport-path.test.ts` |
| REQ-ATTACH-002 | New scoped artifact attachments require the caller's canonical managed session-upload namespace before mutation or dispatch. Generated MCP credential directories are denied by inline read policy even through directory aliases. Historical reference replay and arbitrary hard-link provenance remain outside this repair. | implemented; native fixture validation 2026-09-16 | `gateway/artifact-access.ts`, `gateway/files/read-security.ts`, `gateway/__tests__/session-resources.test.ts`, `gateway/__tests__/files-security.test.ts` |
| REQ-FILES-002 | Binary viewer downloads return file bytes; supported raster images preview and decode failures remain visible. The bounded download representation preserves file policy and text redaction; SVG is not embedded. | implemented; native/UI fixtures 2026-09-16 | `gateway/files.ts`, `gateway/files/responses.ts`, `gateway/__tests__/files-viewer-download.test.ts`, `packages/web/src/components/chat/file-view.tsx`, `packages/web/src/components/chat/__tests__/file-view.test.tsx` |
| REQ-ORG-RECOVERY-001 | An interrupted department rename must preserve both directories on target collision and retain unresolved intent; a new rename must not overwrite it. | implemented; native fixture validation 2026-09-16 | `gateway/department-rename.ts`, `gateway/__tests__/org-department-rename-route.test.ts` |

## Non-Functional Requirements

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| REQ-NFR-001 | Preserve public import paths during modularization. | verified | modularization reports/tests |
| REQ-NFR-002 | Run under Node 24 according to repo and contributor docs. | verified | `.nvmrc`, `package.json`, `.github/CONTRIBUTING.md` |
| REQ-NFR-003 | Avoid committing secrets and local runtime state. | verified | `AGENTS.md`, `.gitignore`, tracked secret scan |
| REQ-NFR-004 | Keep docs source-grounded and mark historical material separately from current behavior. | verified | `AGENTS.md`, `docs/DOCUMENTATION_INVENTORY.md` |
| REQ-NFR-005 | Atomic file replacement must complete UTF-8 and Buffer writes or fail before replacing the prior target. Directory flush remains best-effort; abrupt death may leave temporary files. | implemented; native short-write fault injection 2026-09-16 | `shared/safe-write.ts`, `shared/__tests__/safe-write.test.ts` |
| REQ-NFR-006 | Inert scheduler history snapshots must not change as later steps mutate allocations. Default core test workers must initialize an owned disposable runtime home after scrubbing credentials. Source and built template/version resolution must agree. | implemented; locally tested 2026-09-16 | `orchestration/scheduler.ts`, `vitest.setup.ts`, `shared/paths.ts`, simulation/instance-env/paths tests |

## Persistence / Data Contract

- Runtime user state lives in the active Cuttlefish home: `~/.cuttlefish` by
  default or the path selected through `CUTTLEFISH_HOME`. Each active home has
  one canonical Cuttlefish instance name.
- Sessions, messages, append-only collaboration projection events, queue items, files/artifacts, archives, approvals,
  optional external-knowledge outbox rows, and orchestration state use
  SQLite-backed registries and related managed file paths.
- Optional external knowledge export can also append generic JSONL envelopes to
  `~/.cuttlefish/knowledge/outbox.jsonl`.
- Generated web output is copied into `packages/cuttlefish/dist/web` during build but remains untracked.
- Local audit/session/Giles/runtime artifacts are ignored unless explicitly published as curated summaries.

## Interfaces

- CLI: `cuttlefish` command tree in `packages/cuttlefish/bin/cuttlefish.ts`.
- Web dashboard: routes in `packages/web/src/main.tsx`.
- HTTP API: routed through `packages/cuttlefish/src/gateway/api.ts`.
- Orchestration API: `packages/cuttlefish/src/gateway/api/orchestration-routes.ts`.
- Files API: `packages/cuttlefish/src/gateway/files.ts` façade and sibling modules.
- Artifact API: `packages/cuttlefish/src/gateway/api/routes/artifacts.ts`.
- Run attachment API: `packages/cuttlefish/src/gateway/api/routes/session-write.ts`, `packages/cuttlefish/src/gateway/run-attachments.ts`.
- Checkpoint API: `packages/cuttlefish/src/gateway/api/routes/checkpoints.ts`, `packages/cuttlefish/src/gateway/checkpoints.ts`.
- Run bundle export API: `packages/cuttlefish/src/gateway/api/routes/session-write.ts`, `packages/cuttlefish/src/gateway/run-bundles.ts`.
- External knowledge API: `packages/cuttlefish/src/gateway/api/routes/knowledge.ts`.
- Project/Management collaboration API: `packages/cuttlefish/src/gateway/api/routes/collaboration.ts`.

## Validation Requirements

- `pnpm lint`
- `pnpm typecheck`
- `pnpm test`
- Verify the local manifest and instruction files using the repository check in `.github/workflows/governance.yml`.
- `pnpm build` before release or CI validation
- `pnpm test:e2e` when changing browser flows or navigation behavior

## Acceptance Criteria

- Root README links canonical docs and current architecture diagrams.
- CLI/API/UI public surfaces have a current inventory.
- Tests and validation evidence are recorded in `docs/TEST_LEDGER.md`.
- Active docs/TODOs are centralized and historical notes are marked historical.

## Open Specification Questions

- Should public tooling directories `.claude/` and `.agents/` remain tracked? `.fissure/` is local-only tooling and is ignored.
- Should the repo adopt monthly tracked summaries under `docs/logs/session/`, or keep the current repo-local tracked-summary paths?

## Version History

- 2026-06-25: Initial source-grounded specification created by documentation stewardship pass.
- 2026-06-26: Added artifact registry requirement and API surface.
- 2026-07-20: Reconciled active-home lifecycle behavior and unknown-route recovery
  with the live-playtest repair evidence.
- 2026-07-21: Added project/session Team and Management collaboration requirements and retired the browser-only Talk route.
- 2026-06-26: Added run-resource attachment requirement and session API surface.
- 2026-06-26: Added generic human checkpoint requirement and API surface.
- 2026-06-26: Added exportable run-bundle requirement and session API surface.
- 2026-06-26: Added provider-neutral external knowledge outbox, sink/read seam, and knowledge API surface.
- 2026-07-18: Corrected the `connector user` actor description to match the current `packages/cuttlefish/src/connectors/` set (Slack, Twilio SMS, WhatsApp); removed stale Discord/Telegram references per `DEC-20260628-006`.
