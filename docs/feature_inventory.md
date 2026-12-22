# Feature Inventory

## Workflow and recovery

- A live orchestration task key rejects another admission. Retry, stop and expiry
  follow the current allocation. [Worktree recovery](orchestration/README.md#worktrees)
  covers exported patches, selection, cleanup and interrupted apply.
- A paired employee turn publishes its outcome after review. The session API
  reports the reviewer target, independence and degraded state. The parent
  retains required changes in execution metadata. An outstanding change blocks
  a successful fallback. Approved checkpoint and model-fallback continuations
  use the employee review path when eligible.
- The session queue panel reads `GET /api/sessions/:id/queue?state=1` for
  session identity, items, pause state and uncertain recovery count. Omitting
  the query keeps the original array response. Authorized operators can still
  see and resume a paused queue with no pending follower. Restart counts
  cover the current incident. A failed state read can be retried.
- A deferred pausing checkpoint leaves a linked pending decision. Only the
  checkpoint that owns the wait can release it. A queued child report is
  acknowledged against its delivery record. This withdraws a pending reminder
  for that exact report. Informational approvals and rejections default to
  recording the decision. Deferring an informational checkpoint currently fails
  (`CHK-DEFER-001` in the [TODO ledger](TODO_LEDGER.md)). A competing model fallback must wait for the
  active human checkpoint to be resolved.
- Management conversations have separate global and project histories.
  Refresh preserves loaded page boundaries. When a newer page has no overlap
  with the previous one, use **Load older activity** to reconnect the history.
  Project assessments check both input and policy freshness and expose sample
  coverage. Pending approvals block deletion of their project tree.
- [A2A follow-ups](a2a-federation.md) preserve retryable admission refusals.
  Generated attachments use the producing run when available. Historical
  bundles also recognize earlier run and session identifiers.

## Management assessments

- Settings edits separate HR and Program Manager decision policies. HR can
  compare an opt-in Clef assessment with its existing critique in shadow mode.
- The project-filtered Management feed offers an operator-triggered Program
  Manager assessment when the configured role is active. The route displays
  current project facts, provider receipts, and advisory outcomes.
- Clef 2, Flash, and Omni support structured text and JSON snapshots. Automatic
  Muse selection exposes an unqualified status pending a verified tool-free
  host. The existing employee engine handles interactive work.
  [Management assessments guide](management-decisions.md)

## Meta Muse Code engine

- The `muse` engine participates in setup, onboarding, engine and model
  selection, employee configuration, session dispatch and orchestration. It
  uses a qualified Muse 1.4.25 subscription login and reports native text,
  tool status, context and terminal outcomes through existing session surfaces.
- Exact native resume, provider-model checks, sandbox verification and
  account-level allowance observations are supported. Required MCP,
  protected read-only turns, attachments and arbitrary CLI overrides fail
  explicitly. See the [Muse engine guide](engines-muse.md).

## Compatibility and workflow repairs (2026-11-01)

- Settings default/fallback engine choices cover all eleven supported engines,
  including saved Hermes preferences. Engine configuration preserves saved model
  IDs; narrow layouts reflow controls. Speech settings name the language selector,
  report load/save/download failures, and retain rejected language additions for retry.
- Codex, Grok, Hermes and Vibe retain explicit terminal errors alongside partial
  output. Vibe/Hermes model selection follows advertised ACP configuration options
  or the legacy models extension; rejected selections are not cached as accepted.
- Codex remote MCP overrides preserve configured HTTP headers. Initial live
  orchestration accepts the `template` alias with canonical-key precedence;
  early execution failures finalize the run and release unused running leases.
- Session duplication copies finalized history and preserves tool metadata,
  sequence, media and blocks. Validated board saves reject incoming duplicate
  ticket identities;
  partial saves reject each member of an ambiguous group and retain unrelated
  valid and omitted stored tickets. Board clients encode department/ticket URL
  segments, and rejected dispatch request bodies stop before domain calls.
- Clearing a session queue permanently cancels its earlier queued work while
  allowing new work. Watcher shutdown cancels pending reloads; PTYs are trimmed
  to the idle cap when turns/viewers finish without evicting active/viewed terminals.
  Failed restart readiness remains nonzero, and cron success requires a known
  completed session rather than merely an absent error flag.
- Windows installation guidance pins Node 24.13.0 to match the supported runtime;
  contributor initialization explicitly invokes `pnpm run setup`.

## Operational persistence and request guards (2026-09-16)

- `cuttlefish help` and `cuttlefish help <command>` are successful discovery
  paths. Essential sessions-database initialization failure stops setup.
- Config saves reject invalid request values with `400`; invalid or unreadable
  existing YAML returns `409 CONFIG_INVALID_ON_DISK` or `CONFIG_UNREADABLE`,
  preserving bytes for repair.
- Cron creates require safe unique IDs, including normalized legacy run-log
  identity. Duplicates return `409 CRON_ID_CONFLICT`; history readers and writers
  share log paths. Invalid complete job state returns `409 CRON_INVALID_ON_DISK`
  on mutations even after a degraded read. Logs distinguish successful backups
  from failed copies. A malformed read does not authorize replacing the file.
- Interrupted department rename recovery preserves both directories on target
  collision and retains unresolved intent. New renames return `409` until the
  earlier work can finish; no automatic department merge is performed.
- HTTP transport authorization and API routing share URL parsing. Scoped child
  creation validates and derives its parent from live caller identity. New
  artifact references require the scoped caller's own canonical managed session
  uploads before mutation/dispatch. Operator references and historical replay
  retain their existing policies.
- Generated MCP credential directories are denied by inline read policy for
  lexical paths and canonical directory aliases, including arbitrary-read mode.
  Arbitrary hard-link provenance is not established by this guard.
- Settings inputs have associated native/ARIA labels; numeric fields expose
  appropriate input types. The audit checked 75 controls in the owned dashboard.
- `/file` renders supported raster images and downloads binary bytes using
  `/api/files/read?path=...&download=1`. Policy, 5 MiB cap and text redaction apply
  before sending this representation with attachment, nosniff and no-store
  headers. SVG and other binary documents remain downloads; larger managed
  uploads retain `/api/files/:id` download.
- Inert simulation records retain snapshots across later lease changes. Atomic
  replacement completes physically short writes for UTF-8 and Buffer inputs;
  catchable failures before rename preserve the target. Directory fsync remains
  best-effort, and abrupt process death can leave temporary files.
- Default core Vitest workers use owned disposable runtime paths after credential
  scrubbing. Source and shipped builds resolve the same package templates/version.

Validation and limits are in [TEST_LEDGER.md](TEST_LEDGER.md). These implementations
do not establish signed-in provider behavior, external connector delivery or
operational readiness for every standing scenario.

## Twilio SMS connector

- `packages/cuttlefish/src/connectors/twilio/index.ts`
- `POST /webhooks/twilio/sms`
- Cuttlefish sends outbound SMS through Twilio's official Node helper library.
  Signed, form-encoded inbound SMS webhooks are accepted only from configured
  `allowFrom` numbers and create or continue a sender-scoped session. Inbound
  SMS is treated as untrusted data, screened before it reaches an engine, and
  cannot use its scoped session credential to send automated outbound SMS.
- Accepted inbound replay keys are stored as hashes in the session registry for
  24 hours. `MessageSid` is always guarded when available; Twilio's retry
  idempotency header supplies an additional guard. Generic connector telemetry
  records outcomes without phone numbers, message text, or provider ids.
- The webhook does not accept gateway credentials: it requires Twilio's
  `X-Twilio-Signature` validation against the exact configured HTTPS URL and
  returns empty TwiML while Cuttlefish generates its asynchronous SMS reply.
- Twilio credentials are loaded from a source-checkout `.env` and excluded from
  agent subprocess environments. The connector is disabled until its
  non-secret configuration is present in `~/.cuttlefish/config.yaml`.
- Config reloads and `POST /api/connectors/reload` remove active connector
  routes before shutdown, then rebuild Slack, WhatsApp, Twilio, and configured
  instances from the current configuration. A newer reload cannot restore an
  older connector configuration after it has been revoked.

## Web UI

### Default COO execution profile

- The virtual portal COO mirrors the saved default engine, model, and effort
  selection. Fresh installations seed Claude Fable 5.2 at Medium effort, while
  onboarding and Settings let the operator select another engine or model and
  retain that choice.
- Settings can reopen the onboarding wizard after setup is complete. When no
  engine is available, the wizard shows installation/binary-path guidance and
  saves preferences without creating an initial chat session.
- The wizard's first step requires an operator name. Next stays disabled while
  the name is blank or whitespace, and the trimmed name is what onboarding
  saves.
- Explicit `engines.<name>.bin` paths govern both execution and availability:
  an unusable override is unavailable even if the default CLI exists on `PATH`.
- Fresh setup probes and seeds all 11 registered engine adapters. Codex,
  Antigravity, Pi, Grok, Hermes, Ollama, and Aider refresh their model registry from
  installed CLI or provider-environment discovery; the dashboard consumes the
  resolved registry rather than maintaining a separate current-model list.
- Fallback policy is configured separately from the selected primary model;
  an employee's own fallback policy remains the first choice for that employee.

### Dashboard route shell
- `packages/web/src/main.tsx`
- The public dashboard is a Vite React app served by the gateway daemon.
- Implemented routes are:
  - `/` for the primary chat workspace; `/chat` redirects to `/`.
  - `/command` for the command-center overview.
  - `/talk` redirects to the Team collaboration lane for stale links; the
    browser-only Talk surface is retired while backend Talk compatibility APIs
    remain available.
  - `/kanban` for department ticket boards and dispatch controls.
  - `/approvals` for the unified pending-approvals and human-checkpoint queue.
  - `/archive` for archived session browsing.
  - `/activity` for runtime log/activity inspection; `/logs` redirects to `/activity`.
  - `/orchestration` for matrix orchestration operations.
  - `/cron` for scheduled job management.
  - `/limits` for usage/rate-limit visibility.
  - `/org` for organization and employee configuration.
  - `/settings` for gateway, engine, connector, and feature configuration.
  - `/skills` for local skill browsing/management.
  - `/file` for file viewing.
- A catch-all client route renders a dedicated not-found page (with a link
  back to `/`) for unknown paths, including stale `/redesign` links, instead
  of either an empty dashboard shell or a silent redirect to `/`.

### Project/session collaboration

- `GET /api/projects`, `GET /api/projects/:root/tree`, and
  `GET /api/projects/:root/feed` expose root-session projects, their recursive
  session trees, and stable-cursor unified activity feeds.
- `POST /api/projects/:root/messages` and `POST /api/management/messages` accept
  structured recipient identifiers. Team `@all` resolves only to the confirmed
  active non-manager project roster; Management defaults through project lead,
  Program Manager, then COO and requires an exact roster confirmation for
  `@all`.
- `GET /api/management/feed` is global with optional project context.
  `GET /api/management/recipients` exposes the resolved management roster and
  default target for composer preview.
- Project deletion uses an explicit Yes/No operator confirmation. The client
  sends the current displayed title and session count as stale-project checks;
  the API rejects active or changed trees and deletes the durable tree and owned
  projection state in one transaction.
- Operator authority scopes are structured, limited to one turn, and available
  only for an explicitly selected eligible Program Manager or COO target.
- The append-only `communication_events` table records collaboration sends and
  delivery receipts without replacing session transport. Legacy messages and
  lifecycle notifications are conservatively projected and labeled `inferred`
  when their original author cannot be proven.

### Kanban ticket live session inspector
- `packages/web/src/components/kanban/ticket-detail-panel.tsx`
- `packages/cuttlefish/src/gateway/api/routes/org.ts`
- `packages/cuttlefish/src/gateway/orphaned-ticket-reconciler.ts`
- In-progress tickets can show a live session summary in the detail panel:
  - session status
  - engine and model
  - accumulated session cost
  - relative last-activity heartbeat
  - latest transcript tail (capped to 8 messages)
  - link to open the full live chat view
- This is session-level liveness only. It reflects the gateway session state and transcript, not process-level CPU/PID health.
- The gateway now performs a deterministic orphaned-ticket reconciliation when a
  department board is read, so stale `in_progress` tickets are demoted to
  `blocked` immediately instead of waiting for the periodic sweep.
- Completed tickets no longer surface old `idle` sessions as if they were still
  live; only active or failure-relevant session state remains inspectable from
  the board.

### Kanban recycle bin
- `packages/web/src/routes/kanban/kanban-retention.ts` owns retention constants and formatting.
- `packages/cuttlefish/src/gateway/board-service.ts`
- `packages/web/src/routes/kanban/page.tsx`
- Deleted kanban tickets move into a recycle bin instead of being purged immediately.
- The retention window defaults to 3 days and is configurable from 0 to 7 days in the kanban UI.
- `0` means immediate purge.
- Tickets remain restorable from the "Recently deleted" section until their retention window expires. Dashboard restores carry the deletion timestamp; the server rejects expired, missing, or superseded restore versions atomically with `409`. Successful restores remove deletion metadata from the active ticket. Generic creates/imports without restore intent retain their existing behavior.
- Deleting a session archives its session-generated tickets; deleting an employee
  archives that employee's assigned tickets, so neither lifecycle action leaves
  a dangling board reference.
- Session and employee deletion coordinates board archival through a lifecycle
  service. Board files are restored if primary-record deletion fails, session
  batches are all-or-none, and talk-graph/in-memory cleanup is emitted only after
  durable deletion succeeds.

### Kanban optimistic save protection
- `packages/web/src/routes/kanban/kanban-board-data.ts` owns board loading, ticket mapping and scoped save serialization; `page.tsx` preserves its public helper exports.
- `packages/cuttlefish/src/gateway/board-service.ts`
- `packages/web/src/routes/kanban/page.tsx`
- Edited tickets carry their last observed `updatedAt` as `baseUpdatedAt`; untouched tickets bundled in a department save omit the freshness claim.
- Malformed board records produce per-ticket warnings while valid tickets remain visible. Saves targeting an incompletely loaded department are blocked before any request in that batch is sent, preventing a partial view from replacing its board. Repair the board data and reload to resume saves. Failed board fetches and duplicate ticket IDs also block affected departments; unaffected departments remain writable.
- The gateway rejects stale ticket updates or stale deletion attempts with HTTP `409`
  and `reason: "board-conflict"` instead of overwriting newer server state.
- Running board-linked tickets preserve active `sessionId` and `source` metadata across
  fresh saves so a stale layout cannot silently move a dispatched ticket back to `todo`.
- Missing or invalid display timestamps fall back to the current time during save serialization; valid epoch timestamps are preserved. An explicitly invalid `baseUpdatedAt` is rejected with a reload instruction rather than replaced with a fabricated fresh version. Invalid loaded update/deletion versions are reported as malformed records. Valid optimistic and restore versions remain unchanged.
- An unchanged legacy ticket carried in a whole-board save cannot block deletion
  of another ticket because of its stale assignee; newly created or edited
  tickets still require an active employee in the same department.
- `PUT /api/org/departments/:name/board` never deletes by omission. A stored
  ticket missing from the request is kept; only an id listed in `deletedIds`
  removes a ticket, and that moves it to the recycle bin. A save whose tickets
  are all rejected (`status: "partial"`) therefore leaves stored tickets in
  place.

### Kanban ticket card time display
- `packages/web/src/components/kanban/ticket-card.tsx`
- `packages/web/src/components/kanban/create-ticket-modal.tsx`
- Relative-time display (`relativeTime()`) now guards against `undefined` or non-finite
  timestamps, rendering `?` instead of `NaNmo ago`.
- The create-ticket modal now shows a "Title is required" helper text and accessible
  button label when the submit button is disabled due to an empty title field.

### Usage limits empty state
- `packages/web/src/routes/limits/page.tsx`
- `packages/cuttlefish/src/cli/limits.ts`
- The `/limits` page now renders an explicit "No engine data yet" empty state when the
  daemon has not yet collected any usage snapshots, instead of showing a blank page.
- `cuttlefish limits --json` suppresses model-discovery diagnostics for that
  invocation so successful stdout is exactly one parseable JSON document; ordinary
  discovery calls keep their existing logs.

### Matrix orchestration operations dashboard
- `packages/web/src/routes/orchestration/page.tsx`
- `packages/web/src/lib/orchestration-api.ts`
- `/orchestration` shows real orchestration status, workers, running leases,
  blocked queue items, durable continuations, dual-lane selection manifests,
  managed worktrees, and telemetry/cost summaries.
- The Workers DataView supports named local saved views and URL-serialized active
  state: the Workers tab, search, sorting, visible-column state, and selected
  worker can be restored from or shared in the browser URL without discarding
  unrelated route parameters.
- Workers expose derived `Available`, `Held`, `Working`, or `At capacity`
  presence based solely on current leases and holds. Keyboard or mouse selection
  opens an accessible inspector with worker capability/capacity details plus the
  active coordinator assignments and scheduling holds that explain that presence;
  it does not alter orchestration or delegation state.
- The Workers table has explicit table-cell semantics, a keyboard-accessible
  inspector flow, focused axe coverage, and a built-dashboard browser regression
  for shared URLs and inspector state.
- Dashboard actions are deliberately limited to safe backend actions: retry a
  continuation only when it is `failed`, select or apply a dual-lane winner,
  pause/resume the global queue or one queued task, create/extend/cancel
  TTL-bounded holds, view raw prompt/output/diff artifacts, requeue explicitly
  selected recovery records, and stop a running lease through its mapped Cuttlefish
  session interruption path.
- Disabled action controls explain the state boundary. Dual-lane apply refuses
  dirty base worktrees, missing winner worktrees, empty patches, and patch
  conflicts; it applies only unstaged base-repo changes. The dashboard enables
  Apply only for the explicitly selected lane and requires confirmation naming
  the lane, task, repository path, and unstaged-change effect.

### Chat send and speech-modal interaction safety
- `packages/web/src/components/chat/chat-input-composer.tsx`
- `packages/web/src/components/stt/whisper-download-modal.tsx`
- A submitted chat does not expose its Stop action until the original Send
  gesture's rapid-repeat window has elapsed, so an ordinary double-click cannot
  silently interrupt the turn.
- The Whisper model download prompt is an announced modal dialog with labelled
  title/description, initial focus, focus containment and restoration, and
  Escape cancellation before a download begins.

### Organization agent create/edit panel
- `packages/web/src/routes/org/page.tsx`
- `packages/web/src/components/org/employee-create-form.tsx`
- `packages/web/src/components/org/employee-editor.tsx`
- `packages/web/src/components/org/employee-node.tsx`
- `/org` can now open a right-side "Add agent" form that creates a new org
  employee YAML file through the gateway.
- The create/edit surfaces cover agent id, display name, department, reports-to,
  level (`manager`, `senior`, `junior` mapped to internal `employee` rank),
  engine/model/effort, including the local `ollama`, `kilo`, and `aider` engine options, optional same-engine fallback model, persona,
  CLI flags, always-notify behavior, and backend support for the machine-readable
  security gate fields `approvalPolicy`, `reviewTriggers`, and
  `securityReviewer`, including the looser `notify` runtime policy that allows
  risky-but-reviewed Bash actions to continue with a session notification
  instead of a human checkpoint. Employee creation persists these policy fields in YAML and in change-request previews; omitted fields retain the runtime defaults.
- Employee, manager, and executive org-map cards also expose a compact quick-chat affordance that opens the main chat workspace, using the existing employee preselection deep-link for non-executive employees.
- `/org` department tabs expose an inline rename action for a selected department. `PATCH /api/org/departments/:name` updates matching employee YAML `department` fields, renames the department directory when there is no target collision, and emits org/board refresh events.
- The create/edit surfaces now include multi-role execution configuration when the `features.multiRoleEmployeeExecution` feature flag is enabled: execution tier (`solo` or `mid_pair`), max internal passes, max child sessions, max wall-clock time, max tool calls, max estimated cost, reviewer loss policy, and reviewer tool profile.
- The edit surface additionally exposes per-role sub-agent selection (`packages/web/src/components/org/role-agent-config.tsx`) for the implementer and reviewer roles: engine/model/effort overrides with inherit-from-employee defaults (e.g. routing simple review work to a cheaper model), plus an ordered failover chain of up to 5 targets per role where each target is either a backup agent (engine + model) or a defer-to-external-agent entry referencing another org employee. The detail panel summarizes the configured per-role plan.
- `packages/web/src/components/org/employee-detail.tsx` displays an execution profile summary in the detail panel when a profile is configured.
- Fresh-install seed personas place Parliamentarian and Senior Security Officer in `compliance`, HR / Org Steward as the `personnel` department manager, and Assistant in `general`. HR / Org Steward advises on organizational planning, agent coordination patterns, and model/budget/resource fit while remaining a review/advisory role rather than a runtime orchestrator or resource manager. New manager-hire guidance defaults managers to the COO/root reporting line unless the user explicitly says otherwise.
- `hr-manager` retains its reusable singleton thread for ordinary continuation. An explicit same-engine model or effort selection is persisted before its next queued turn, so the chat composer choice is honored. Requests that change its engine or working directory return `409 { code: "hr_singleton_profile_conflict" }` before writing the prompt into that historical thread; use a non-HR session for those changes.
- HR / Org Steward is human-only: only a direct, top-level human-operator session may use `hr-manager`. Agent-session requests and parented child sessions return `403 { code: "hr_human_only" }`; HR is excluded from cross-service discovery/routing and automated board dispatch; leader-ack timeouts fall back to an executive or manual human review instead of paging HR. Automatic executive triage starts on the first configured and available cheap-tier model from the shared model ladder (at low effort when supported), while ordinary COO chats retain the executive's configured model.

### Workspace profiles
- `packages/cuttlefish/src/gateway/workspace-profiles.ts`
- `packages/cuttlefish/src/gateway/api/routes/session-write.ts`
- `packages/web/src/components/chat/chat-pane.tsx`
- Operators can define named workspace/product profiles in `config.yaml` under `workspaces.profiles`.
- Supported profile fields are `id`, `label`, `cwd`, `instructions`, and optional default `employee`.
- `GET /api/workspace-profiles` returns sanitized profile summaries for the dashboard.
- `POST /api/sessions` accepts `workspaceProfile`; the gateway validates the configured cwd against `workspaces.roots`, uses it as the session working directory unless an explicit `cwd` is supplied, injects the profile instructions into the first engine prompt, and records `transportMeta.workspaceProfile` for traceability.
- Sessions without an explicit cwd or workspace profile run in a private
  per-session sibling of `CUTTLEFISH_HOME`, never in the gateway control-plane
  directory itself.
- The chat composer shows a workspace profile picker for new chats when profiles are configured. Profile authoring remains config-backed in this version.

### Cross-department service requests
- `packages/cuttlefish/src/gateway/api/routes/org.ts`
- Employees can declare services with `provides: [{ name, description }]` in their org YAML.
- `GET /api/org/services` returns active internal service providers plus explicitly configured external A2A service mappings. Internal providers are deduped by service name with higher-rank providers winning ties, and an internal provider takes precedence over an external mapping with the same name.
- `POST /api/org/cross-request` accepts `{ fromEmployee, service, prompt, parentSessionId? }`, resolves the active internal or explicitly configured external A2A provider, creates a provider-owned session with a cross-service brief, dispatches it through the matching transport, and returns `{ sessionId, provider, route, managers, service }`. When no provider offers the requested service, it returns `422` with `code: "no_service_provider"`, the requested service, and the available-service inventory.
- The created session records `transportMeta.crossRequest` with the requester, service, provider, route, and manager chain for traceability.

### External A2A federation
- `packages/cuttlefish/src/a2a/`
- `packages/cuttlefish/src/gateway/api/routes/a2a-outbound.ts`
- `docs/a2a-federation.md`
- Opt-in A2A Protocol 1.0 HTTP+JSON support exposes one organization-level Agent Card at `/.well-known/agent-card.json` and the protocol endpoint at `/a2a` (or the explicitly configured public URL). It does not replace Cuttlefish's internal collaboration model.
- Public discovery is the intersection of active employee `provides` declarations and `a2a.allowedServices`; invocation is narrowed again by the authenticated client's optional service allowlist. Bearer and `x-api-key` credentials map callers to owner-scoped durable tasks.
- Initial and follow-up message IDs have durable, owner-scoped at-most-once dispatch receipts. Confirmed duplicate submissions replay their mapped task. A restart during the unconfirmed reserve-to-queue window stops any mapped work and durably fails the task, requiring a new message ID instead of risking duplicate execution. Task/context/session mappings survive restart, same-context tasks converge on an atomic canonical root, and internal session/job, approval, completion, failure, and cancellation state is projected into A2A task lifecycle states. Cancellation propagates through the backing Cuttlefish session tree.
- Text, structured data, managed raw-file inputs, read-only URL references, ordered status/artifact streaming, task listing, continuation, cancellation, and in-process stream resubscription are implemented. Generated files are exported as metadata-only artifacts; external callers cannot resolve internal approvals.
- Outbound destinations are independently origin-, credential-, skill-, response-size-, and timeout-confined. Redirects are revalidated and DNS-pinned; private hosts require an explicit local-development opt-in, and credential-bearing public peers require HTTPS. Operator routes support card discovery, send/continue, SSE streaming, task lookup, and cancellation, and session-scoped credentials are denied.
- Optional destination `services` mappings route existing internal cross-requests to remote A2A peers through normal local child sessions. Native Cuttlefish providers retain precedence. Remote polling progress updates the local session, raw outputs enter managed artifact storage and lineage, text/data/URL outputs receive metadata-only lineage records, and stopping the child propagates A2A cancellation with remote terminal settlement winning a cancel/completion race. Each new cross-request durably stores its request and stable A2A message ID before the first network attempt. Abrupt and graceful restart recovery polls a stored remote task ID without another send. Because A2A Send Message idempotency is optional, pre-task-ID replay is fail-closed by default and is enabled only by the per-destination `messageIdDeduplication: guaranteed` operator assertion; that path reuses one logical message ID and stops after three reconciliation failures. Its checkpoint pins the canonical Agent Card URL, and every replay requires the current destination to retain both that peer identity and the guarantee; configuration drift fails visibly without sending stored content. Duplicate in-process recovery attempts and cancellation paths coalesce, and deterministic local IDs make remote progress/result message persistence idempotent across replay. Older local sessions that lack both a task ID and request checkpoint fail visibly instead of guessing remote identity.
- The first binding does not implement JSON-RPC, gRPC, push notifications/webhooks, per-employee cards, or transfer of raw Cuttlefish-generated files to inbound peers. Targeted official-TCK HTTP+JSON checks and an independent official-Python-SDK peer passed; this is not a full-conformance claim.

### Multi-role employee execution
- `packages/cuttlefish/src/gateway/employee-execution.ts`
- `packages/cuttlefish/src/shared/types/operations.ts`
- `packages/cuttlefish/src/gateway/api/routes/session-write.ts`
- `packages/cuttlefish/src/gateway/org.ts`
- `packages/cuttlefish/src/gateway/org-validation.ts` (employee create/update request validation; re-exported by `org.ts`)
- `packages/cuttlefish/src/gateway/run-web-session.ts`
- Employees can now carry an `execution` config block defining a multi-role execution profile.
- Execution tiers: `solo` (default, unchanged behavior) and `mid_pair` (implementer + reviewer pair).
- `mid_pair` spawns an internal implementer session and a separate reviewer session at depth 1.
- An execution depth guard (`isExecutionDepthBlocked`) prevents role sessions from recursively spawning additional profiles.
- Internal roles (`implementer`, `reviewer`) are runtime-only — they are never org members.
- The default read-only reviewer profile becomes a host execution requirement.
  Codex batch supplies the supported restrictive CLI arguments; adapters without
  read-only capability refuse protected dispatch and follow the existing reviewer
  loss policy. A prompt/worktree alone is not containment; native OS enforcement
  remains unverified. See [capability limits](evidence-execution-authority.md#capability-and-delivery-limits).
- Reviewer loss policies (`block`, `replace_then_block`, `replace_then_degrade`, `degrade`) control fallback behavior when a reviewer cannot be allocated.
- Role failover is deterministic: `resolveRoleFailoverTargets` resolves each role's `fallbackChain` in configured order, dedupes engine+model rungs, drops the primary rung, self-referential/unknown external-agent targets, and unavailable engines up front, and is capped at `MAX_ROLE_FALLBACK_CHAIN` (5). Under a `replace_then_*` loss policy the mid-pair orchestrator walks the reviewer's full resolved chain — bounded by the child-session budget and wall-clock deadline — before terminally resolving to block or degrade-to-solo; revision passes apply the same failover to the implementer role.
- Failover chain entries may defer to an external org agent (`{ employee: name }`), resolving that employee's engine/model/effort at dispatch time; `execution.roles` payloads are structurally validated on create/update (unknown keys, chain cap, employee XOR engine+model, self/unknown employee references rejected).
- All execution-profile sessions carry `executionDepth`, `executionTier`, `profileId`, and `internalRole` in `transportMeta` for traceability.
- Feature gated: `features.multiRoleEmployeeExecution: true` must be set in daemon config.
- The mid-pair reviewer's verdict is host-validated (`validateReviewResult`); invalid output triggers exactly one in-place JSON repair retry (same reviewer session, bounded by the wall-clock deadline) before the reviewer loss policy applies, and the recorded degraded reason distinguishes "unparseable after retry" from an engine loss.
- A mid-pair reviewer receives a bounded diff against the clean starting commit, or summary-only context with a reason if attribution is uncertain. Dirty starts and detected overlapping paired runs suppress the diff. Unrelated writers in a shared directory can still affect the result.
- Degraded/fallback/review-context state is surfaced on the API `executionRunState` (from parent-session `transportMeta`): `degraded`/`degradedReason`, the now-populated `fallbackActive`, and `reviewContext` (`diff` | `summary_only`) + `reviewContextReason`. A parent remains `running` and heartbeats while its internal reviewer or revision worker is live, then resolves to the appropriate terminal session state when the execution loop settles. If a manager implementer turn finishes with delegated children still outstanding, the parent instead reports phase `delegating`; the fan-out announcement is not reviewed, and the later all-child synthesis turn enters review normally.
- Fidelity gaps:
  - Mid-pair review flow is wired at the session-write and org-execution layers, and degraded/fallback/review-context state is now surfaced on `executionRunState`.
  - The mid-pair path passes an inline bounded diff rather than the orchestration path's full disk-backed review bundle (`patch.diff` + `metadata.json` via `createReviewBundle`); reviewer allocation still uses the configured `reviewerToolProfile`.
  - The dashboard does not yet show review progress or status (`UI-REVIEW-001` in the [TODO ledger](TODO_LEDGER.md)). API consumers can use the parent session status together with `executionRunState`.

### Kanban ticket resource context and manual-only dispatch
- `packages/web/src/routes/kanban/page.tsx`
- `packages/web/src/components/kanban/create-ticket-modal.tsx`
- `packages/web/src/components/kanban/ticket-detail-panel.tsx`
- `packages/cuttlefish/src/gateway/ticket-dispatch.ts`
- `packages/cuttlefish/src/gateway/board-worker.ts`
- Department-board tickets can now store one local directory (`resourcePath`)
  or one http(s) URL (`resourceUrl`) that is attached when the ticket runs,
  reusing the session run-resource attachment system rather than a kanban-only
  path.
- Tickets can also set `manualOnly: true`, exposed in the UI as a manual-only
  toggle, which prevents background board-worker auto-dispatch while still
  allowing explicit human `Run now`.

### Remote access pairing code panel
- `packages/web/src/components/auth/remote-access-panel.tsx`
- The settings remote-access panel controls pairing codes and shows paired browsers.
- Pairing-code creation also requires administrator authority at the API producer;
  a session-scoped agent token receives `403` even on its permitted auth route.
- Gateway authentication is required by default on loopback and network binds.
  A browser opened by interactive `cuttlefish start` receives a one-time,
  60-second launch capability in the URL fragment and exchanges it for a
  revocable HttpOnly operator session. A manually opened local browser must be
  paired like a remote browser; loopback alone does not confer administrator
  identity. `gateway.authDisabled` is the explicit opt-out.
- The "Create pairing code" button is hidden when gateway authentication is disabled
  (`authRequired: false`), replaced by an explanatory note.
- When authentication is enabled but the session is not on the local dashboard
  (`canBootstrapLocal: false`), the button renders as disabled with a hint directing
  the operator to create codes from the local Mac dashboard.

### Session model alias expansion
- `packages/cuttlefish/src/sessions/session-patch.ts`
- The session create and session-patch API now accept short Claude model aliases,
  matching the `claude --model` aliases: `fable` → `claude-fable-5-2`,
  `opus` → `claude-opus-5-5`, `sonnet` → `claude-sonnet-5-5`,
  `haiku` → `claude-haiku-5-5`. Each alias expands
  to its newest candidate that the registry actually lists, so an older
  `config.yaml` without the newest id keeps working. A registry that lists the
  literal alias id (the shipped template lists `opus`) keeps it unexpanded.
  Aliases are expanded before registry validation so callers using convenience
  names receive a valid session instead of an "unknown model" rejection.
- Only the `claude` engine is affected; other engines pass the model string through unchanged.

### Agent process crash session status
- `packages/cuttlefish/src/engines/pi.ts`
- `packages/cuttlefish/src/sessions/manager-helpers.ts`
- When a Pi agent process exits with a non-zero code or a signal without producing
  a result, the session now transitions to `interrupted` status (not `idle`) with
  a `lastError` value prefixed `"Interrupted:"`.
- This matches the daemon restart recovery path (`recoverStaleSessions`) which uses
  the same `"Interrupted:"` prefix convention. Operator-visible session state now
  correctly distinguishes unexpected crashes from normal completion.

### Scheduled engine-exit status
- `packages/cuttlefish/src/cron/runner.ts`
- `packages/cuttlefish/src/cron/scheduler.ts`
- `packages/cuttlefish/src/gateway/run-web-session.ts`
- A cron session whose engine exits with an interrupted raw result is recorded as an
  error. Quiet preemption cleanup cannot erase that engine failure from the
  operator-visible cron outcome.
- A timed-out run sends the alert configured in `cron.alertConnector` and
  `cron.alertChannel`, like any other failed run. A reloaded `config.yaml`
  applies to the next run without a restart.
- Without an explicit job model, a run uses the employee's model only on the
  employee's own engine, then the default model of the engine that will run.
- When `maxRunMs` expires, the scheduler records one `timed_out` outcome and
  requests engine interruption. Its non-overlap guard remains active until the
  original run promise actually settles, preventing a second run from racing a
  child process whose termination has not been confirmed. Late success/error
  settlement cannot replace the persisted timeout.

### Settings engine configuration
- `packages/web/src/routes/settings/settings-config-sections.tsx` retains the compatibility exports.
- `packages/web/src/routes/settings/settings-engine-configuration.tsx` owns engine binary, model, and effort editing.
- Model dropdowns retain the configured selection when the registry omits it,
  without changing the draft until the operator selects another model. Existing
  Codex model-specific effort validation and the Grok legacy alias are preserved.

### Settings orchestration controls
- `packages/web/src/routes/settings/page.tsx`
- `packages/web/src/routes/settings/settings-config-sections.tsx`
- `/settings` now exposes first-class orchestration runtime controls including
  the enable toggle plus config/db/worktree paths, max worktrees, same-family
  reviewer fallback, and empirical routing.

### Settings email inbox controls
- `packages/web/src/routes/settings/page.tsx`
- `packages/web/src/routes/settings/settings-config-sections.tsx` (compatibility facade)
- `packages/web/src/routes/settings/settings-email-section.tsx`
- `/settings` now exposes operator configuration for up to 3 IMAP inboxes,
  including host/port/TLS, credentials, folder, polling cadence, unread-only,
  and auto-ingest toggles.

## CLI

### Lifecycle and skills resilience
- `packages/cuttlefish/src/cli/instances.ts`
- `packages/cuttlefish/src/cli/skills.ts`
- `packages/cuttlefish/src/cli/start.ts`
- `packages/cuttlefish/src/gateway/lifecycle.ts`
- Lifecycle commands and `cuttlefish list` resolve the active
  `CUTTLEFISH_HOME`, including a custom home, rather than displaying a stale
  default-home registry entry.
- Detached restart helpers are serialized by a restart lock, so repeated
  `cuttlefish restart` requests coalesce. Configuration-load failures from
  `cuttlefish start` are emitted as concise CLI errors.
- `cuttlefish start` is idempotent when the gateway is already running; only
  the explicit `restart` command interrupts active sessions. Detached starts
  preserve an in-memory `--port` override in the daemon child.
- The skills CLI reads the seeded object-shaped `skills.json` manifest and
  remains compatible with legacy flat-array manifests. Empty or whitespace-only
  `skills find` queries fail before starting the external registry client.
- `skills update` warns that installed skill files, including local edits, will be
  overwritten by the source package. Failed package updates return a nonzero exit
  while allowing independent packages to continue.
- Engine availability uses a bounded `--version` probe cached for up to30seconds
  by launcher identity and launch environment. Changed or removed launchers are
  rechecked immediately; indirect dependency changes may wait for cache expiry.
  Availability does not establish authentication or remaining quota.
- Onboarding submits effort only when the selected engine/model supports it.
- A bare `cuttlefish` invocation prints normal discovery help and exits zero.
  An unrecognized first word (for example `cuttlefish strat`) exits nonzero
  with `unknown command` and a "Did you mean" suggestion; extra arguments to a
  real command still name that command.
  Commands offering `--json` return a `{status:"error",message}` object on
  stdout with a nonzero exit for action and parser failures; human-mode errors
  remain concise on stderr.

### Startup (systemd) integration
- `packages/cuttlefish/src/cli/startup.ts`
- `packages/cuttlefish/bin/cuttlefish.ts`
- `cuttlefish startup enable` installs and enables a systemd user service
  (`~/.config/systemd/user/cuttlefish.service`) that runs `cuttlefish start`
  on login; `cuttlefish startup disable` disables and stops it;
  `cuttlefish startup status` reports whether the unit is installed and its
  `systemctl --user` enabled/active state.
- Linux-only: all three subcommands require `systemctl --user` to be
  available and exit with an error message on other platforms.

### Verified runs and handoffs

- [Approved TypeScript profiles](orchestration/README.md#typescript-validation-profiles) support a pinned compiler and opt-in [isolated Vitest suites](orchestration/README.md#isolated-vitest-suites). The CLI and dashboard display introduced, persistent and resolved test failures when both runs are complete.
- Review contracts support exact model-family mappings, structured findings on repository-relative Git paths, fresh dispositions on bounded opt-in revision passes and patch-bound gates before or after validation. Replay rechecks retained patches and receipts across linked revisions.
- Roles support optional scoped exploration and read-only tool policy. [Shadow routing](orchestration/README.md#outcome-metrics-and-shadow-routing) records recommendations only. [Offline comparisons](orchestration/experiments.md) and [portable workflow fixtures](orchestration/interop.md) run independently of providers.
- [Versioned run contracts](orchestration/README.md#verified-runs) add opt-in single-worker checks, diff review and dual-lane comparison plus final validation to the live run endpoint and CLI. Legacy execution remains unverified.
- Admin `POST /api/orchestration/gates/decide` resolves a pending decision against a specific evidence digest. Continuations, CLI output and the orchestration dashboard distinguish execution, verification and human decisions.
- Fallback handoffs preserve bounded untrusted history and session-specific host evidence. Connector retries retain screened input. Ollama, Kilo and Aider use the supplied handoff without reloading the session transcript. Implementation roles can enable local read-only `exploration`.
- Scheduler statistics, telemetry summary and the dashboard separate measured charges, estimates, unknown billing routes and capacity resets. Shadow comparisons retain assignments without patches and abstain on missing build evidence or conflicting rankings. `scripts/orchestration-contract-digest.mjs` computes an approval digest and `scripts/orchestration-pairs.mjs` runs a provider-free synthetic pilot. Live engines remain unqualified for this pilot.

### Provider-neutral matrix orchestration dry-runs and observe surfaces
- `packages/cuttlefish/src/orchestration/*`
- `packages/cuttlefish/src/cli/orchestration.ts`
- `packages/cuttlefish/bin/cuttlefish.ts`

> **CLI exposure (verified 2026-07-20):** the canonical `bin/cuttlefish.ts`
> registers the command groups below. Read-only inspection and dry-run commands
> require an explicit config path; live controls remain opt-in through their
> named commands and continue to require the running gateway's authentication.
- `cuttlefish workers list --config-dir <dir> [--json]` loads explicit matrix worker config and prints available workers.
- `cuttlefish scheduler allocate <task-file> --config-dir <dir> --dry-run [--json]` validates a task request and performs fake-worker allocation only.
- `cuttlefish scheduler simulate <scenario-file> --config-dir <dir> [--json]` runs deterministic allocation/release/heartbeat/expiry scenario steps against in-memory scheduler state. Simulation starts at the Unix epoch unless an ISO `startTime` is supplied; expiry steps advance logical time, and backward time is rejected. Live scheduling continues to use wall time.
- `cuttlefish scheduler plan <task-file> --config-dir <dir> [--db-path <path>] [--json]` expands a coordinator template into an observe-only allocation plan.
- `cuttlefish leases list --config-dir <dir> [--db-path <path>] [--json]` lists durable orchestration leases when a DB exists.
- `cuttlefish queue list --config-dir <dir> [--db-path <path>] [--json]` lists durable blocked-resource queue items when a DB exists.
- `cuttlefish queue pause-task|resume-task --task-id <id> --coordinator-id <id> [--json]` pauses or resumes one queued task through the live gateway.
- `cuttlefish run --mode single_worker|single_worker_with_review|dual_lane|architecture|local_heavy --task <file> [--json]` posts a live task brief to the running gateway; the daemon must have `orchestration.enabled: true`.
- `cuttlefish dual-lane select --task-id <id> --coordinator-id <id> --winner openai|anthropic [--json]` explicitly selects a completed dual-lane winner, archives the loser diff/metadata, and removes the loser worktree.
- `cuttlefish dual-lane apply --task-id <id> --coordinator-id <id> --winner openai|anthropic [--json]` applies the selected or selection-required winner patch to the base repo as unstaged changes only.
- `cuttlefish holds list|create|extend|cancel` manages TTL-bounded,
  manager-scoped holds for explicit worker IDs. Role-only holds are rejected
  until the allocator can enforce them. Cancelling or expiring a hold wakes
  queued continuations immediately.
- `cuttlefish artifacts view --task-id <id> --coordinator-id <id> --kind diff|prompt|output [--json]` displays raw dual-lane artifacts for authenticated operators.
- `cuttlefish continuations list [--json]` lists durable blocked/failed continuation records through the running gateway.
- `cuttlefish continuations retry --task-id <id> --coordinator-id <id> [--json]` re-attempts a previously failed live continuation through the running gateway.
- `cuttlefish scheduler stats [--path <file>] [--json] [--limit <n>] [--offset <n>] [--cutoff <utc>]` summarizes append-only orchestration run telemetry by provider, family, role, worker, and disposition.
- `cuttlefish recovery notices [--json]` lists recent corrupt orchestration DB recovery manifests.
- `cuttlefish recovery requeue --manifest <path> --task-id <id> --coordinator-id <id> --manager-name <name> [--json]` imports one parsed recovered continuation as queued and task-paused; it never dispatches automatically.
- `scripts/orchestration-smoke.mjs` is an opt-in live-daemon smoke script; without `CUTTLEFISH_ORCHESTRATION_SMOKE=1`, it prints a skip message and exits 0.
- `cuttlefish worktree create <task-file> [--lane <name>] [--json]` creates a managed git worktree for a task/lane when the task cwd is inside a git repo.
- `cuttlefish worktree diff <task-file> [--lane <name>] [--json]` prints the diff for a managed task/lane worktree.
- `cuttlefish worktree cleanup <task-file> [--lane <name>] [--json]` removes a managed task/lane worktree.
- Dry-run/list/plan commands remain inert and explicit-path based. `cuttlefish run` is opt-in live execution through the daemon-owned scheduler and existing Cuttlefish session path.
- `single_worker_with_review` run output includes reviewer-family policy explanations. Same-family reviewer fallback is forbidden by default and only enabled by `orchestration.sameFamilyReviewerFallback: true`.
- Live run output can now end in `ok: false, state: "failed"` when any leased role session errors; blocked runs remain `state: "blocked_resource"`.
- Fidelity gaps:
  - A SQLite store, persistent scheduler wrapper, and daemon runtime now exist for leases, allocations, queue items, and telemetry events.
  - Provider-adapter contract modules now exist for `stub`, `manual`, `local_echo`, `mock`, and experimental opt-in live adapter parity tests for existing Cuttlefish engine ids via an injected engine map. The default registry used by dry-runs remains inert-only, and production live orchestration does not route through the live adapter factory.
  - Live orchestration allocation applies usage-aware headroom before creating leases, filtering unavailable, exhausted, or below-threshold engines while simulation mode stays deterministic.
  - Worktree execution is task/lane-scoped: implementation lanes can run in isolated git worktrees, reviewers inspect generated diff bundles instead of the implementation tree, and the runtime reaper removes abandoned managed worktrees plus review bundles older than 24 hours.
  - Dual-lane mode allocates OpenAI and Anthropic implementer roles atomically, sends both lanes an identical prompt in isolated worktrees, returns a deterministic comparison report, requires explicit human selection keyed by `taskId + coordinatorId`, records raw prompt/output/diff artifacts, and can apply the selected patch as unstaged base-repo changes only.
  - Board-originated ticket dispatch is scheduler-aware when `orchestration.enabled: true`: manual dispatch and the board worker allocate an exact synthesized org worker role before session launch and release the lease after the run settles.
  - Durable telemetry is appended to `~/.cuttlefish/logs/orchestration-telemetry.jsonl` for scheduler-owned live runs, dual-lane selection outcomes, and scheduler-owned board/manual ticket dispatch. Prompts, raw model output, raw diffs, cwd/worktree paths, credentials, headers, and env are not logged.
  - `orchestration.empiricalRouting: true` lets runtime startup use decayed historical telemetry scores as a deterministic worker tie-break after hard constraints and explicit tier/cost preferences.
  - Runtime reload/shutdown paths preserve active orchestration work, replay deferred org/config refresh after drain, recover stale `dispatching` continuations, and release owned leases before closing persistent state.
  - Allocation lifecycle and retention are bounded: running allocations remain protected, terminal allocations default to 24-hour retention with a 1,000-record cap, internal scheduler telemetry defaults to 24-hour retention with a 2,000-event cap, append-only JSONL run telemetry is compacted to 90 days or 10,000 records, and recovery notices/quarantine sidecars are compacted to 30 days or 100 groups.
  - `architecture` mode requires architect, implementer, independent reviewer, adversarial reviewer, and QA roles in the resolved request. `local_heavy` rejects editing/coding roles and restricts allocation to local, near-zero, or low-cost workers.
  - The public CLI dry-runs and plans do not write the durable store; list commands read existing durable state only.
  - The `/orchestration` dashboard exposes failed-continuation retry, explicit dual-lane selection and apply, global and per-task queue pause/resume, raw artifact viewing, holds, recovery requeue, and strict running-lease stop.

## API

### Local speech model acquisition
- `packages/cuttlefish/src/stt/stt.ts`
- `packages/cuttlefish/src/talk/kokoro.ts`
- Whisper model URLs resolve through a repository-pinned upstream revision,
  and downloaded Whisper and Kokoro assets must match exact recorded byte sizes
  and SHA-256 digests before activation. Cached assets are verified on first use.
- The Kokoro Python environment installs exact dependency versions, and its
  synthesized-audio and error responses have explicit byte limits.

### Email inbox inspection and COO auto-ingest
- `packages/cuttlefish/src/email/*`
- `packages/cuttlefish/src/gateway/api.ts`
- `packages/cuttlefish/src/gateway/api/routes/status.ts`
- Cuttlefish now supports inbound IMAP inbox polling for up to 3 configured
  inboxes.
- New mail is normalized into a cached email store, attachments are persisted
  through the existing artifact/file registry, and auto-ingest opens or reuses
  a COO-owned session keyed by inbox/thread identity.
- Auto-ingest is **fail-closed**: an inbox drives an agent run only when it sets
  `autoIngest: true` explicitly (untrusted external mail must be opted in, not
  defaulted on), allowlists the visible sender with `allowFrom`, and configures
  the receiving MTA's exact `trustedAuthservIds`. The trusted MTA must strip
  untrusted incoming Authentication-Results headers and stamp an aligned
  `dmarc=pass header.from=<visible-from-domain>` result. A per-inbox
  `maxMessageBytes` caps raw message size. The message
  lifecycle is `cached -> dispatching -> ingested | error`, where `dispatching` is a
  durable pre-dispatch claim so a crash/replay never re-runs the agent (at-most-once);
  a message stuck in `dispatching` surfaces as degraded inbox health.
- A synchronous auto-ingest failure remains unread for the next IMAP poll.
  Attachment persistence rolls back registry rows and files as a unit when any
  attachment in the message fails.
- `GET /api/email/inboxes` lists configured inboxes plus health.
- `POST /api/email/inboxes/:id/check` performs an immediate authenticated poll
  for one inbox.
- `GET /api/email/inboxes/:id/messages?limit=N` lists cached messages for one
  inbox.
- `GET /api/email/messages/:messageId` returns one cached normalized message.
- `GET /api/healthz` is an unauthenticated liveness probe and only confirms the
  process can answer HTTP. `GET /api/readyz` is an unauthenticated readiness
  probe: it returns `200 { status: "ready" }` only when its dependency checks
  are healthy, otherwise `503 { status: "not_ready" }`; the public response is
  intentionally coarse. Enabled email inboxes participate in readiness; inbox
  errors fail readiness and unseen or degraded inbox health is reported as
  not-ready rather than silently healthy.
- Authenticated `GET /api/status` remains the detailed operator status payload,
  including checks, connector health, and redacted email inbox health.
- This is inbound-only in the current implementation. SMTP send/reply,
  threading replies back to providers, and mailbox mutation are not part of the
  shipped surface.

### Artifact registry routes
- `packages/cuttlefish/src/gateway/api/routes/artifacts.ts`
- `packages/cuttlefish/src/sessions/registry/files.ts`
- Uploaded files, downloaded files, session attachments, and explicitly
  registered local outputs are persisted in the SQLite file/artifact registry
  with artifact id, path, MIME/type, size, SHA256, created time, producing run id
  when known, source URL/path, tags, notes, and artifact kind.
- Supported artifact kinds are `generated`, `input`, `downloaded`, and `manual`.
- `GET /api/artifacts` lists registry entries with optional `runId`, `kind`,
  `tag`, `q`, `sourceUrl`, `sourcePath`, and `limit` filters.
- `GET /api/artifacts/:id` returns one artifact plus current on-disk existence
  and its `/api/files/:id` download URL.
- `POST /api/artifacts/register` records an existing local file as an artifact,
  computes its SHA256, and stores optional run/source/tags/notes metadata.
- `PATCH /api/artifacts/:id` updates mutable metadata fields without moving the
  file.
- `POST /api/artifacts/validate` checks expected artifact ids and paths against
  registry records and current disk existence.
- `GET /api/artifacts/bundle?runId=<id>` returns an exportable run-bundle
  manifest for artifacts produced by one run. It does not package bytes into an
  archive in this implementation.

### Session run-resource attachments
- `packages/cuttlefish/src/gateway/run-attachments.ts`
- `packages/cuttlefish/src/gateway/api/routes/session-write.ts`
- Sessions now support normalized run-resource attachments for local files,
  folders, URLs, and previously registered artifacts.
- Attachment metadata includes path or URL, artifact id when known, local-file
  SHA256 when available, `read_only` vs `writable` access, intended use, and
  producing run id when known.
- `POST /api/sessions` and `POST /api/sessions/:id/message` accept legacy
  attachment id arrays plus richer `resources` objects; normalized attachments
  are persisted on the session and reused for handoffs/subsequent turns.
- `GET /api/sessions/:id/resources` lists the session's normalized run resources.
- `POST /api/sessions/:id/resources` attaches resources to an existing run
  without sending a prompt.
- Security-officer content review is bounded to 10 seconds. A timed-out
  interruptible reviewer is stopped, and attachment handling continues through a
  visible deterministic-policy result while retaining the destructive-content
  quarantine floor.
- Engine dispatch still receives exact local file paths when available, while
  the prompt also includes a structured "Attached resources" block for folders,
  URLs, access mode, intended use, artifact linkage, and producing-run context.
- Follow-ups reconstruct saved local paths, and durable web queue replay restores
  allowed resource context and file arguments. A replay that reconsiders a
  checkpoint still withholds a quarantined resource set. Concurrent additions
  merge against the current persisted resource list.
- Follow-up attachment validation precedes turn supersession. Completion,
  checkpoint waits, and deletion during validation are checked before the
  request can interrupt a turn or persist its message.
- The chat composer retains draft text/files through failed uploads and rejected
  sends, clears the accepted draft on acknowledgment, and prevents another
  submission while that request is pending. File-only sends use the visible
  prompt "Please review the attached files." Browser preference-storage errors
  do not turn an accepted new chat into a failed send.

### Human checkpoints and approval gates
- `packages/cuttlefish/src/gateway/checkpoints.ts`
- `packages/cuttlefish/src/gateway/api/routes/checkpoints.ts`
- `packages/cuttlefish/src/gateway/api/routes/approvals.ts`
- Cuttlefish now exposes a generic human-checkpoint primitive on top of the existing
  approval store, so runs can pause for explicit human decisions without
  inventing producer-specific pause flows.
- Checkpoints record the decision needed, why it is needed, affected files,
  artifacts, and actions, allowed human options (`approved`, `rejected`,
  `deferred`, `revised`), approver identity when available, timestamp,
  decision notes, and resulting action.
- `POST /api/checkpoints` creates a checkpoint for a session and, by default,
  pauses the session in `waiting` with a visible notification trail.
- A pending human checkpoint keeps the session waiting through streamed output,
  heartbeats, completion, and restart. Followup messages remain in the durable
  queue until the checkpoint resumes; the requesting turn still records usage.
  Late engine recovery, thrown engine errors, and fallback/retry completion preserve the checkpoint; the rate-limit wait loop stops automatic retries when a human checkpoint appears. User followups queued before a checkpoint opens also remain paused until the decision resumes the queue.
- A session-scoped agent can create a checkpoint only for its own authenticated
  session; the gateway binds the checkpoint to that identity even when the body
  omits `sessionId`. Ordinary agent credentials cannot read or resolve
  checkpoints. A direct human can explicitly delegate `approve`, `decide`,
  `plan`, and/or `act` authority to a COO or Program Manager turn; only the
  decision scopes unlock checkpoint/approval reads and decisions.
- Context-budget summaries preserve injected-credential instructions, checkpoint
  creation, attachments and the turn's delegated-decision guidance. Trimming uses
  only shorter fallbacks and always retains essential context; `context.maxChars`
  is a best-effort budget when those retained sections exceed the limit.
- `GET /api/checkpoints` and `GET /api/checkpoints/:id` expose the checkpoint
  queue and history.
- `POST /api/checkpoints/:id/decision` records an operator or bounded delegated decision and either
  keeps the run paused, stops it, records the outcome only, or resumes the
  session through a stable, reviewed queue intent. A delegate must echo
  `reviewedRevision` and cannot replace the bound prompt/action; an operator may
  revise it through this decision path. Repeating the same terminal
  decision is explicitly idempotent; a conflicting terminal decision returns
  a machine-readable conflict and leaves the original decision unchanged.
- Decisions retain code-owned `human`, `operator_delegate` or
  `autonomous_dual_model` attribution. Delegated notifications/history badges
  identify the delegate; autonomous notifications identify the AI reviewers.
  The UI echoes the displayed review revision and retains drafts on core denial.
- Every decision response reads the session after its checkpoint metadata is
  persisted, so its top-level checkpoint and embedded `humanCheckpoint` state
  describe the same committed decision on the first response.
- Claude interactive Bash `PreToolUse` hooks now reuse this checkpoint flow for
  risky commands. Commands that are review-gated are denied at hook time,
  recorded as durable checkpoints with the blocked command and trigger
  categories, and generate review context for `senior-security-officer` by
  default.
- Existing fallback approvals continue to work through `/api/approvals/*`, but
  the underlying store now captures decision notes and resulting actions for the
  broader checkpoint model too.
- A session-authenticated chat can submit an org-change proposal. The gateway
  binds its approval to that originating session, so the same pending decision
  appears in the chat review card and the global Approvals queue. Both surfaces
  resolve the linked approval record through `/api/approvals/:id/approve` and
  `/api/approvals/:id/reject`; approval, rejection, and apply endpoints require
  an authenticated operator even on the default loopback deployment. Ordinary
  chat prose and scoped agent tokens cannot resolve their own changes. An
  explicitly authorized COO/Program Manager may resolve the linked approval
  record, but direct org approve, reject, and apply routes remain operator-only.
  On the default authenticated loopback gateway, the dashboard establishes a
  revocable local operator session before rendering these controls and retries
  a protected request once after local bootstrap.
- Human-delegated authority is fail-closed and turn-scoped. The directive must
  begin a direct human message (`/delegate-authority <scopes>` or the supported
  explicit “authorize/delegate/grant/give you … on my behalf” form), is bound to
  a unique issuance plus prompt digest, session/task generation, role/engine/model
  snapshot and maximum two-hour lifetime. Program Manager grants bind the actual
  YAML revision. Signed session credentials intersect the current grant;
  completion expires only its own issuance. Agent messages, quoted directives,
  other roles, stale/replayed tokens, changed policy and model changes fail
  authorization. Own/direct-child scope does not extend to grandchildren or all
  sessions sharing an employee.
- Delegated human authority is restricted to `codex/gpt-6-astra`, Claude Opus 5.5
  (`claude-opus-5-5` or `opus`), and Claude Fable 5.2 (`claude-fable-5-2`).
  Earlier models were removed from the allowlist on 2026-12-22. Decisions record an actor such as
  `operator-delegate:cuttlefish-coo:<sessionId>` or
  `operator-delegate:program-manager:<sessionId>`.
- The `/approvals` web UI (`packages/web/src/routes/approvals/page.tsx`) has been
  significantly enhanced:
  - Pending approvals and checkpoints are shown in a unified list with compact list items.
  - Decided items display a colored `DecisionBadge` (`approved` / `rejected` / `deferred` / `revised`) inline.
  - The detail panel is now scrollable and renders structured approval content, artifact lists, and file/action context. Org-change review identifies the employee, change type, risk and request id; its action is labelled Approve & apply.
  - Board-assignee validation now returns an error when a ticket is assigned to an unknown employee (not just a cross-department employee).
  - The page renders correctly inside a scrollable layout region.

### External knowledge export and lookup
- `packages/cuttlefish/src/knowledge/*`
- `packages/cuttlefish/src/gateway/api/routes/knowledge.ts`
- `packages/cuttlefish/src/sessions/registry/external-outbox.ts`
- Cuttlefish now exposes a provider-neutral external knowledge seam that stays
  fully optional for public installs.
- Checkpoint decisions and completed session summaries are exported as durable,
  versioned envelopes through a local SQLite `external_outbox` first.
- Supported sinks are:
  - `noop` for compatibility/default no-op delivery
  - `jsonl` for local append-only envelope capture under `~/.cuttlefish/knowledge/outbox.jsonl`
  - `webhook` for generic downstream POST batches
- Supported read providers are:
  - `none` for disabled/default empty responses
  - `webhook` for generic provider-backed search/context lookups
- `GET /api/knowledge/outbox` lists stored outbox items.
- `POST /api/knowledge/outbox/flush` runs one best-effort relay pass.
- `POST /api/knowledge/search` and `POST /api/knowledge/context` proxy
  provider-neutral lookup requests when a read provider is configured.
- Webhook reads and acknowledgements enforce configured timeouts and explicit
  response-body limits, including streamed responses without a declared length.
- Local SQLite/session state remains authoritative; no downstream service is
  required for core Cuttlefish workflows.

### Remote file transfer
- `packages/cuttlefish/src/gateway/files/transfer.ts`
- `POST /api/files/transfer` sends a managed or explicitly allowed local file
  to a configured remote gateway. Destinations must match the `remotes`
  allowlist, individual source files are capped at 50 MiB, and remote requests
  have a two-minute timeout plus bounded success and error response bodies.

### Gateway evidence and execution authority

- Public sessions expose versioned host `executionBoundary` and invalid-state
  indication. Creation admits `executionRequirement: standard | read_only`;
  scoped child requests can narrow and inherit the actual parent's requirement.
- Durable queue rows bind generation, exact payload, live issuance and optional
  producer/decision references. Denied/uncertain rows are retained; pending queue
  APIs remain pending/running views. Session status, `lastError`, recovery metadata
  and `execution_authority_denied` events explain protected dispatch failures.
- Restart quarantines claimed running rows and revokes turn delegation. Operator
  queue-resume acknowledges recovery without dispatching the uncertain row again.
  Stopped sessions require an authenticated operator renewal for a fresh task.
- Knowledge envelopes and run bundles retain safe historical evidence references;
  summary derivation is bounded to 32 available input references. The knowledge
  outbox status filter accepts `uncertain`; changing its configured destination
  never redirects an old row to the new destination.
- Outbound A2A sends recheck the task and current destination revision after
  discovery and before the outbound call; known task reconciliation remains
  available without initiating a revoked taskless replay.
- The [maintained handoff](evidence-execution-authority.md) records source/action
  coverage, migration/legacy limits, actual fixtures and external CLI/connector
  residual boundaries. Upstream runtime conformance remains unverified.

### Exportable run bundles
- `packages/cuttlefish/src/gateway/run-bundles.ts`
- `packages/cuttlefish/src/gateway/api/routes/session-write.ts`
- `POST /api/sessions/:id/bundle` exports a completed session into a portable
  run bundle under managed Cuttlefish runtime storage.
- Each bundle includes `run.json`, `summary.md`, `artifacts/`, `logs/`,
  `manifest.json`, and `errors.json`.
- `run.json` captures the serialized session, messages, attachments, approvals,
  and checkpoints at export time.
- `summary.md` provides a human-readable overview of the run, prompt, resource
  attachments, checkpoints, and exported artifact counts.
- `artifacts/` copies only files produced by the run or explicitly attached as
  concrete files; folder attachments remain references in metadata and are not
  recursively copied.
- `logs/gateway.log` contains redacted lines correlated by durable session or
  engine-session IDs only; user-controlled titles/source refs cannot pull
  unrelated workspace activity into a bundle.
- `manifest.json` is the atomically written completion marker. It inventories
  every payload file (excluding itself) from the bytes actually copied, with
  SHA-256 hashes, sizes, and high-level counts for later import/replay work.

### Provider-neutral matrix orchestration observe routes
- `packages/cuttlefish/src/gateway/api/orchestration-routes.ts`
- `GET /api/orchestration/status` returns enabled/runtime-bound state, degraded
  reason, queue pause state, active counts, recent corrupt-DB recovery notices,
  and recent expired-lease interruption diagnostics.
- CLI `scheduler plan`, `leases list`, and `queue list` read committed snapshots without migrating, advancing the boot generation, expiring leases, or quarantining a corrupt store. Missing stores remain absent; unsupported/corrupt stores fail visibly. SQLite may create or update its WAL shared-memory coordination sidecars during a read.
- `GET /api/orchestration/workers` returns configured workers.
- `GET /api/orchestration/leases` returns existing durable orchestration leases.
- `GET /api/orchestration/queue` returns blocked-resource queue items, per-task pause records, missing roles, and resume triggers.
- `GET /api/orchestration/holds` returns active and inactive TTL-bounded hold records.
- `GET /api/orchestration/allocations` returns existing durable allocations.
- `GET /api/orchestration/continuations` returns durable blocked/failed continuation records.
- `GET /api/orchestration/telemetry/summary` returns bounded, summarized
  telemetry without raw records. The default log joins a bounded page of eligible tasks and reports evidence coverage, verification, recovery and resource samples. Use `limit`, `offset` and `cutoff` to page. Custom CLI logs omit the join.
- `GET /api/orchestration/worktrees` returns managed worktree metadata without
  diffs.
- `GET /api/orchestration/dual-lane` returns sanitized dual-lane manifest summaries. Saved comparison checks are historical and separate from final applied validation.
- `GET /api/orchestration/artifacts/:taskId/:kind?coordinatorId=<id>` returns bounded raw
  prompt, output, diff, or patch-apply artifact content for one run identity.
- `POST /api/orchestration/continuations/retry` re-attempts a failed continuation through the live runtime. An admitted retry returns HTTP 202, including paused and resource-blocked work. Inspect the returned state before assuming dispatch.
- `POST /api/orchestration/queue/pause` persists a global queue pause with an optional reason.
- `POST /api/orchestration/queue/resume` clears the global queue pause and retries queued work through live headroom.
- `POST /api/orchestration/queue/pause-task` and `POST /api/orchestration/queue/resume-task` persist and clear one queued task pause keyed by `taskId + coordinatorId`.
- `POST /api/orchestration/holds`, `POST /api/orchestration/holds/:id/extend`, and `POST /api/orchestration/holds/:id/cancel` manage TTL-bounded holds with `managerName` authorization.
- `POST /api/orchestration/leases/stop` interrupts the Cuttlefish session mapped to a running lease, or releases immediately when the mapped session is terminal.
- `POST /api/orchestration/run` executes `single_worker`, `single_worker_with_review`, `dual_lane`, `architecture`, and `local_heavy` tasks through the daemon runtime.
- `POST /api/orchestration/dual-lane/select` selects a completed dual-lane winner keyed by `taskId + coordinatorId` and archives/discards the loser lane.
- `POST /api/orchestration/dual-lane/apply` applies a selected or selection-required winner patch keyed by `taskId + coordinatorId` to the base repo as unstaged changes only.
- `POST /api/orchestration/recovery/requeue` imports one parsed recovered continuation from an explicit recovery manifest by `taskId + coordinatorId` and atomically restores its scheduler queue entry, leaving it task-paused until explicitly resumed (including after restart).
- Run responses include `reviewPolicy.explanations` for reviewer selection, explicit same-family fallback, and blocked reviewer allocation.
- Runtime refresh treats allocation requests awaiting provider headroom as active work, keeping their database open until those requests settle.
- Blocked live runs persist a durable continuation keyed by task/coordinator and auto-resume on later resource availability.
- These routes inherit the existing `/api/*` gateway token gate; unsupported methods on each path return `405`.
- Fidelity gaps:
  - GET routes observe state only; POST controls require an enabled live runtime.
  - The run route allocates leases, creates sessions, heartbeats leases on the existing 5s runner interval, passes isolated worktree cwd values to eligible implementation sessions, hands reviewers diff bundles, and releases leases on terminal paths.
  - If no orchestration runtime exists, state routes retain the no-daemon/test fallback; the run route fails instead of opening its own live scheduler.
  - Corrupt orchestration DB recovery quarantines the DB/WAL/SHM sidecars, writes an operator manifest under `~/.cuttlefish/orchestration-recovery/`, includes the manifest path in `store_corrupt_recovered` telemetry, and starts from an empty trusted store. Explicit requeue imports only parsed continuation/hold records and leaves work paused.
  - Lease stop does not release a running lease directly; the mapped run/session `finally` path remains release owner after interruption.
  - Runtime employee mutation and hold creation/extension/cancellation require `managerName`; managers can affect their hierarchy and executives can affect anyone.

### Kanban ticket dispatch scheduler bridge
- `packages/cuttlefish/src/gateway/org-worker-bridge.ts`
- `packages/cuttlefish/src/gateway/ticket-dispatch.ts`
- `packages/cuttlefish/src/gateway/board-worker.ts`
- `packages/cuttlefish/src/gateway/orchestration-runtime-factory.ts`
- When `orchestration.enabled: true`, manual ticket dispatch and the background board worker allocate an exact in-memory org-derived scheduler role before creating/running the board-linked session.
- Exact-worker dispatch applies live engine headroom before creating the lease,
  so unavailable, exhausted, or below-threshold engines do not get leased.
- A busy exact worker returns `orchestration-busy` and leaves the ticket in `todo`; no orchestration queue item is created because the board is already the durable backlog.
- Missing runtime or missing org-worker mapping returns `orchestration-unavailable` or `orchestration-worker-unmapped` and does not fall back to legacy direct dispatch.
- The manual dispatch route maps scheduler-specific failures to HTTP `409`.
- When orchestration is disabled, ticket dispatch keeps the legacy direct dispatch behavior.

### Internal session notification delivery
- `packages/cuttlefish/src/sessions/notification-sink.ts`
- `packages/cuttlefish/src/gateway/notification-sink.ts`
- Gateway-owned session callbacks use an injected in-process notification sink for
  parent-session, attached-talk, rate-limit, completion, and connector notifications.
- The direct sink avoids localhost loopback HTTP calls and repeated config file parsing
  on gateway hot paths. Callback helpers retain the old loopback path as a fallback
  for non-gateway and compatibility contexts.

### Kiro headless engine and estimated credit gauge
- Known diagnostic note: `docs/known-diagnostics.md` records the Kiro quota
  endpoint and Kiro-to-AWS routing gaps as accepted non-actionable diagnostics
  for future audits unless explicitly scoped.
- `kiro` is a registered headless engine. Work turns spawn:
  - `kiro-cli chat --no-interactive --trust-all-tools --model <model> [--effort <level>] [--resume-id <engineSessionId>] <prompt>`
- Session continuity is wired through Kiro's `--resume-id` flag. For fresh sessions, Cuttlefish attempts a bounded `kiro-cli chat --list-sessions --format json` lookup and stores the newest returned session id when available.
- Kiro stdout is ANSI-stripped and the `Credits: X.XX - Time: ...` / `Credits: X.XX • Time: ...` footer is removed from the assistant answer. The footer value is accumulated in `~/.cuttlefish/usage/kiro-credits.json`.
- The Kiro usage gauge is an estimate, not an authoritative provider quota. It uses `engines.kiro.creditBudget` and `engines.kiro.billingAnchorDay` to calculate remaining percentage, state, and reset time. If Kiro reports credit exhaustion during an actual turn, the normal usage-limit recovery path treats it as a blocking limit even if the local estimate was stale.
- Fidelity gaps:
  - Kiro credit usage depends on the CLI footer text; if Kiro changes that footer, the local ledger may stop updating until the parser is updated.
  - No stable local Kiro quota endpoint is wired, so the gauge cannot verify account-side credit balance.
  - This source tree does not contain a scheduler/provider map architecture for routing Kiro to AWS. No Kiro-to-AWS provider mapping was added.

### Codex CLI compatibility

- New installs default to `gpt-6-astra` (GPT-6 Astra) and also list
  `gpt-6.1-sol` and `gpt-6-sol`; Grok lists `grok-4.7` beside the 4.6 default.
  GPT versions before 6 were removed on 2026-12-22. Live discovery remains authoritative
  for availability and effort support; explicit engine/catalog defaults still
  take precedence over the shipped default.
- The built-in escalation ladder uses Haiku 5.5 and Gemini 4 Carbon in the small
  tier, Sonnet 5.5 in the middle tier and Astra in the top tier. Same-tier
  recovery uses another provider; it does not downgrade Astra to an older Codex model. Explicit
  agent/global fallback chains retain their configured order.
- The top tier also lists Claude Opus 5.5, the Gemini 4 Neon tier and, last,
  Claude Fable 5.2. A Fable worker therefore recovers sideways to another
  provider's top-tier model instead of being treated as an unknown tier-0 model
  and routed down to a cheaper tier.
- Autonomous authorization pairs the fixed `claude-fable-5-2` and
  `gpt-6-astra` reviewers, retaining judge-only execution and the requirement
  that both approve. Historical approval badges describe the independent
  reviewers generically so old Sol decisions are not relabeled as Astra.
- The Astra setup context budget is a conservative 272,000 tokens, matching
  local Codex CLI metadata observed on 2026-09-04; operators can override
  `models.codex.models[].contextWindow`. This is not a claim about an API limit.
  The Sol budgets follow the same rule, from the default windows in OpenAI's
  published Codex model catalog (checked 2026-12-22): 500,000 for
  `gpt-6.1-sol` and 272,000 for `gpt-6-sol`.

- `packages/cuttlefish/src/engines/codex.ts`
- Authentication failures containing `401 Unauthorized` retain the provider diagnostic and add a `codex login` remedy before retry.
- Headless Codex turns place workspace sandbox and approval-policy options at
  the CLI's top level before `exec` or `exec resume`, matching current Codex
  argument parsing while retaining `workspace-write` and `never` approval
  policy.

### Context manager MVP
- `packages/cuttlefish/src/engines/ollama.ts`
- Internal prompt/context assembly can run in `context.managerMode: off | shadow | on`, with `CUTTLEFISH_CONTEXT_MANAGER` as an environment override.
- `off` is the default and preserves existing behavior. `shadow` logs structured context metadata without changing engine input. `on` applies managed Cuttlefish-history selection only for synthetic-history engines: Ollama, Kilo, and Aider.
- Ollama invocations request hidden thinking and no terminal word wrapping. A
  chunk-aware sanitizer removes CSI, OSC, carriage-return, and other terminal
  controls before assistant deltas are streamed or retained, while preserving
  ordinary text, Unicode, newlines, and tabs.
- Native-resume engines such as Claude, Codex, and Grok remain unmodified in `on` mode; they still rely on their CLI-owned session/thread state.
- V1 metadata includes estimated before/after tokens, model context limit, reserved response/safety budget, slot usage, dropped/summarized records, and an empty retrieved-memory placeholder. No persistent memory, vector retrieval, or MCP memory dependency is added.

### Smart manager delegation discipline
- Manager and executive sessions receive a default-on manager delegation discipline block in their runtime context. The block requires a delegate-vs-inline decision before substantive work, lists concise direct-report specialties when present, and distinguishes smart delegation from delegation just for appearances.
- Any manager may ask Program Manager, Cuttlefish (COO), or both for a second opinion through a child session even when they are not a direct report. Consultation does not transfer any human-delegated approval authority.
- Managers read the complete task before choosing explicit delegation through the existing session API. Runtime context requires each child brief to include its own assignment, acceptance criteria, and inputs. The gateway no longer creates child tasks from keyword fragments before the manager runs. Parent prompts, attachments, and resource context are not implicitly forwarded. Persisted barriers on existing delegated batches remain respected by callback and synthesis handling.
- A completed or failed child report contacts its direct supervisor first. If the report remains unacknowledged for `gateway.leaderAckTimeoutMs`, the gateway sends that same supervisor a second notice and starts a fresh timeout window. Executive or manual-review escalation occurs only after the second contact also goes unanswered; a supervisor reply after either contact acknowledges the handoff and prevents escalation.
- Claude child completion callbacks are deferred while reported upstream streams remain active and released after the engine's quiet-window signal, using the latest normalized assistant result. This signal describes network activity; it does not establish completion of every native background task. A September2026 live test found a native Agent result missing from the normalized child/parent completion (open PLAY-RESUME-20260905-R22). A completed synthesis marker applies only to its named child batch/generation.
- Session API responses expose a derived `jobState` (`idle`, `working`,
  `needs_attention`, `finished`, or `failed`) that aggregates nested child,
  queue, and background activity without changing the reusable chat session's
  internal `idle` lifecycle. The chat sidebar renders explicit lifecycle text
  and accessible status dots, including persistent "Needs your attention" and
  "Job finished" states.
- Session API responses also expose `lastAgentMessageAt`, derived from the
  latest durable assistant reply or notification. The chat sidebar compares
  that timestamp with a browser-local per-session read watermark, so a later
  agent message makes an already-read chat visibly unread again. It renders an
  accessible pulsing `New agent message` indicator ahead of ordinary working or
  finished lifecycle text; opening the chat acknowledges the latest message.
  Live `session:notification` events refresh the session list so this does not
  depend on a later completion event or page reload.
- The chat sidebar defaults to a **Team** lane organized by project/session
  trees. A project is derived from one durable root session plus every loaded
  recursive descendant. Expanding a project reveals the concrete sessions with
  their tree depth; opening a project selects its root session. This is a
  projection. Selecting a project opens its unified feed; selecting a nested
  session filters that feed and opens the session inspector. Existing transport,
  transcript ownership, parent links, and session authorization remain intact.
- Missing-parent and cyclic graphs remain visible in Team with integrity-warning
  affordances. Project rows aggregate descendant activity, participants,
  running work, and needs-attention state, and sort by the newest activity in
  the whole tree.
- The sidebar's **Management** lane opens a unified operator feed for manager,
  executive, and direct Cuttlefish conversations. It supports structured
  recipients, explicit multi-recipient delivery receipts, optional project
  context, lead-first default routing, and eligible one-turn authority scopes.
- Lifecycle text is color-coded consistently everywhere it renders: an expanded
  agent row's nested chats use the same "Needs your attention"
  (orange) / "Job failed" (red) / "Job finished" (green) / "New agent message"
  (blue) treatment as top-level flat rows, via one shared color-class lookup
  instead of per-component copies that could drift out of sync.
- A collapsed project or legacy agent row's status dot reflects the single most urgent state
  across *all* of its sessions (needs-attention outranks failed,
  which outranks working, which outranks finished), not just its most-recently-
  active or first-unread session — an older chat still blocked on the operator
  is never hidden behind a newer chat that has since finished.
- A persistent "N need you" badge sits in the sidebar header next to the
  Team/Management lane switch whenever at least one durable session currently
  needs operator attention (`jobState: "needs_attention"` or the legacy
  `status: "waiting"`), regardless of view mode, scroll position, or which
  agent group is expanded. Clicking it opens the first such session.
- The prior department Rooms projection remains in source for compatibility but
  is no longer offered by the sidebar lane control. Team and Management
  composers expose active recipients in a pulldown (including a guarded
  message-all action); only selected structured recipient IDs drive routing.
- Informational agent-to-human communication does not require a Kanban ticket.
  Approvals/checkpoints remain the durable surface when the agent is blocked on
  a human action or decision; Kanban remains optional work tracking rather than
  a prerequisite for operator visibility.
- Runtime execution logs a debug-only `manager_delegation` telemetry record for eligible manager sessions with child-session counts before and after the engine run.
- Manual live behavior can be sampled with `node packages/cuttlefish/scripts/delegation-live-harness.mjs --employee <manager-slug>` against a running gateway. The harness is not part of CI because it depends on live model behavior and local credentials.

### Stopped Grok session recovery

- Stopping a running Grok session clears its stale engine resume id before the next operator message is queued, so the next Grok turn starts fresh instead of restoring a locally terminated CLI session.
- A late completion from the stopped or superseded turn cannot restore its old resume id.

### `GET /api/org/departments/:name/tickets/:id/session`
- Best-effort ticket-to-session resolver for the kanban panel.
- Returns `200 { found:false }` when no live or recent matching session can be resolved.
- When a match exists, returns compact session state plus the latest transcript tail (capped to 8 messages).
- Matching prefers the most recently active session and resolves by:
  - `session.transportMeta.boardTicketId === ticket.id`
  - persisted `ticket.sessionId` matching the session id or engine session id
  - channel/session keys containing the ticket id

## Runtime Paths

### Live Cuttlefish path context
- `packages/cuttlefish/src/shared/paths.ts`
- Runtime path exports remain import-compatible, but they now refresh from a shared
  path context instead of being fixed permanently at first module evaluation.
- Tests and runtime helpers can call `setCuttlefishHomeForTest(<path>)` or
  `refreshCuttlefishPaths()` to redirect `CUTTLEFISH_HOME`-derived paths without a module reset.
- `getCuttlefishPaths()` returns an explicit snapshot for code that should avoid reading
  mutable module bindings directly.
### Command Center overview
- `packages/web/src/routes/command/page.tsx`
- `packages/web/src/hooks/use-command-center.ts`
- `packages/cuttlefish/src/gateway/api/routes/status.ts`
- `/command` is an executive summary page showing linked counts for agents, running agents, tickets, and cron jobs.
- The manager panel exposes direct-chat launch buttons that reuse the existing chat deep-link shape `/?employee=<slug>` instead of a new messaging flow.
- `packages/cuttlefish/src/gateway/command-center-usage.ts` totals reported charges and turns by attempt completion time over the past 24 hours, 7 days and 30 days. It includes activity in older sessions and counts newly opened chats. Summed `lastContextTokens` remains a snapshot of context size. Dated usage begins with the upgrade.
- Ticket status counts are board-derived and link back to `/kanban`; cron count links to `/cron`; agent counts link to `/org`.

### Session limits and recovery (2026-12-19)

- Web, connector and scheduled turns share `sessions.maxConcurrentRuns` (default 12). Quota waits release capacity. Queued turns stay eligible when the cap changes and both status and ticket reconciliation recognize them.
- `sessions.maxDurationMinutes` measures cumulative engine time. `sessions.maxCostUsd` uses lifetime reported charges. `budgets.employees` maps employee names to monthly UTC limits in USD, including internal paired roles. Limits apply to retries and fallback attempts. See [upgrade notes](../README.md#run-limits-and-upgrade-notes).
- `sessions.modelLadder` accepts tiers in ascending order, each containing engine and model pairs. `sessions.maxModelEscalations` defaults to two and zero disables escalation. Built-in choices require a known rank at least as high as the current model. Explicit agent and global chains retain priority. Employee CLI flags stay with the employee's engine. `cron.maxRunMs` sets the scheduled run watchdog in milliseconds and zero disables it.
- The gateway warns on startup and reload about compatibility settings that have no effect. These include `modelFallback.returnPolicy`, `modelFallback.handoff` options and `connectors.slack.shareSessionInChannel`. The dashboard no longer offers the Slack toggle.
- An engine interrupted by its execution budget or an unrecovered stall reports an error. Ordinary stops and superseded turns remain quiet. Linux launches reject individual arguments of 128 KiB or more with a message about reducing the prompt.
- The gateway tracks terminal and headless engine PIDs until exit. On restart it checks process identity before signaling a recorded engine. Unverifiable identities are skipped.
- Antigravity waits for a fresh answer after tool or planner activity. If the terminal serving the turn exits, the turn is interrupted. New conversations require a unique match between the first transcript request and the submitted prompt. Discovery times out after 30 seconds. Identical prompts sent by another CLI can still be indistinguishable if only one transcript is visible. Resumed turns read from the end of the known transcript.
- Chat refresh failures keep the last transcript for the selected session and show a retry action. Kanban edits send one save per action. Watchdog alerts preserve the ticket description, show the last update before flagging, and exclude earlier watchdog alerts.

### Security-patch pass (2026-07-08)
- `packages/cuttlefish/src/gateway/api/routes/session-write.ts`
- `POST /api/sessions` can now return `429 { error, retryAfterMs }` before creating a
  session row when the gateway-wide concurrent-run cap is exhausted. New config field
  `sessions.maxConcurrentRuns` (default 12) sets the cap.
- Inbound email that fails untrusted-content screening now opens a human-review
  checkpoint instead of always auto-dispatching the agent turn; see the checkpoints UI.
- `PATCH /api/org/employees/:name` with `managerName` set now returns `403` when a
  session-scoped caller claims a manager identity other than its own bound employee.
- Employee execution budgets are enforced at runtime: `execution.maxToolCalls`
  is enforced through Claude's internal hook endpoint and through stream-visible
  tool-use deltas for other engines, `execution.maxWallClockMs` interrupts
  interruptible engine turns, and `execution.maxEstimatedCostUsd`/`maxCostUsd`
  marks over-budget reported-cost turns as errors.


### Security hardening for scoped sessions and connector turns

- Session-scoped agent tokens cannot access operator-wide email, artifact, knowledge,
  filesystem-discovery, oversight, orchestration, or work-summary collections; they
  remain limited to documented own-session/delegation, connector-send, roster/status,
  and attachment operations. They also cannot archive sessions, remove installed
  skills, or change the shared Talk engine/model configuration. Talk delegation
  verifies that a scoped token’s body-supplied Talk session id is its own.
- A session-scoped parent can poll the normalized API transcript view of a direct
  child from that delegation run with `GET /api/sessions/:childId?last=N`. The
  persisted `parentSessionId` edge is the run-local capability boundary: siblings,
  unrelated sessions, grandchildren, raw engine transcripts, child subresources,
  and cross-session writes remain denied for ordinary employee sessions.
- A non-Talk COO session can send a follow-up to any existing session with
  `POST /api/sessions/:id/message`. The capability is derived from server-owned
  session identity and does not grant cross-session reads, raw transcripts,
  attachments, resets, stops, deletion, or other lifecycle actions. Employee
  sessions and the Talk voice orchestrator remain under ordinary confinement.
- With no `gateway.fileReadRoots` configured, local-file reads are restricted to Cuttlefish-managed storage. Operators can add explicit project roots or use the documented `allowArbitraryFileRead` escape hatch for a local install.
- Content that passed inbound screening remains wrapped as untrusted data. Automatic connector replies redact secret-shaped text before delivery.
- Per-session API credentials are supplied only to the engine subprocess as `CUTTLEFISH_SESSION_TOKEN`; their raw value is not embedded in model-visible context.
- Connector and email attachments are security-screened before an engine receives a
  local file path. Unsupported, oversized, or unreadable files open a human-review
  checkpoint instead of being passed through; supported text is delivered as screened
  prompt context rather than a raw file argument.

### Template migration preparation
- `cuttlefish migrate --auto` copies missing migration files without overwriting existing files. It leaves the instance version and staged migrations intact, reports incomplete preparation with exit status 1, and directs the operator to `cuttlefish migrate` to finish the prose instructions and verify completion. File copying alone does not certify that required merges were applied.

- Current session tabs retain their underlying chat and model selection on reload. Versioned tab storage distinguishes new tabs from legacy tabs that require one-time conversion to project tabs. Explicit project and Management links continue to take precedence over restored tabs.
