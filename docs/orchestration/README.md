# Provider-Neutral Matrix Orchestration

> **CLI exposure (verified 2026-08-31):** the orchestration command groups are
> registered on the canonical Cuttlefish binary — `workers`, `scheduler`,
> `leases`, `queue`, `run`, `dual-lane`, `holds`, `artifacts`, `continuations`,
> `recovery`, and `worktree` all appear in `cuttlefish --help`
> (`packages/cuttlefish/bin/cuttlefish.ts`). Their presence in shipped help is
> pinned by `src/cli/__tests__/orchestration-cli-registration.test.ts`
> (TS-RIG-001). The CLI examples below are usable; the authenticated
> orchestration API and dashboard remain available for the same operations.

Status: implemented as a provider-neutral foundation with durable
scheduler-state, provider-adapter contract modules, opt-in live-adapter
plumbing, coordinator planning, observe surfaces, and the first opt-in live run
modes. The live modes are daemon-gated by `orchestration.enabled` and route
through the existing Cuttlefish session path. Git worktree execution is implemented
for isolated implementation lanes plus diff-only review bundles. Live
cross-family reviewer policy is implemented with fail-closed same-family
fallback and structured explanations. Dual-lane competition is implemented for
explicit OpenAI/Anthropic lane runs with deterministic comparison reports and a
human selection gate. Board-originated ticket dispatch is scheduler-aware when
`orchestration.enabled: true`. Durable JSONL telemetry, `cuttlefish scheduler stats`,
and optional empirical-routing tie-breaks are implemented. The operations
dashboard exposes safe controls for failed-continuation retry, explicit
dual-lane winner selection/apply, global and per-task queue pause/resume,
TTL-bounded holds, raw artifact viewing, recovery requeue, and strict
running-lease stop. Terminal allocation and internal scheduler telemetry
retention are bounded by default. Corrupt orchestration DB recovery remains
conservative: the DB is quarantined, an operator recovery manifest is written,
and Cuttlefish starts with an empty orchestration store rather than reconstructing
from untrusted state; explicit requeue imports parsed records back to paused
queued state only.

## Verified runs

Version 1 is opt-in and partially validated with disposable Git repositories
and mock workers. It separates execution, verification and human decisions.
Legacy tasks retain their previous routing and report `unverified`. A worker
can complete normally while the task fails. Only a complete set of current
host receipts for the required stages can establish a pass.

### Enable a reviewed task

Use a trusted local Git root, a configured isolated implementation worker,
`orchestration.enabled: true` and the gateway admin credential. Save the
following JSON outside the working tree as `answer.json`. Replace the absolute
path and role with local values. The example checks an import-free binary
module even though the fixture names it `implemented.txt`.

```json
{
  "schemaVersion": "1",
  "taskId": "answer",
  "coordinatorId": "coord",
  "mode": "single_worker",
  "cwd": "/absolute/path/to/repo",
  "prompt": "Fix the function",
  "routing": { "requiredRoles": ["seniorImplementer"] },
  "completionPolicy": "evidence_required",
  "sourceDriftPolicy": "block",
  "successCriteria": [{
    "id": "correct",
    "statement": "returns 42",
    "evidence": [{ "kind": "validation_step", "stepId": "answer" }]
  }],
  "validation": { "steps": [{
    "id": "answer",
    "argv": ["wasm-i32", "implemented.txt", "answer", "42"],
    "timeoutMs": 2000,
    "environment": "minimal",
    "network": "require_denied"
  }] }
}
```

Review the prompt, worker restrictions, target, expected result and every
step. From a built checkout, compute the digest of the parsed task including
schema defaults. The helper only prints the digest.

```sh
pnpm build
node scripts/orchestration-contract-digest.mjs /path/to/answer.json
```

Set `CUTTLEFISH_RUN_CONTRACT_SHA256` in the **daemon** environment to the
reviewed digest or a comma-separated list of approved digests and restart
the daemon. This authorizes repeat submissions of each matching definition.
Changes require a newly reviewed digest. Keep this list under operator
control. Do not derive it automatically from queued requests. Submit with
`cuttlefish run --mode single_worker --task /path/to/answer.json --json`
only when ready to invoke the configured engine.

For the offline example, run the following from the repository root. It
uses a fake engine and a real validation child. No provider account is needed.

```sh
pnpm --filter cuttlefish-cli exec vitest run src/orchestration/__tests__/run-mode.test.ts -t "frozen function"
```

When the function returns 41, execution is `completed`, verification is
`failed`, and the check reports exit 1 with `expected 42, got 41`. The
CLI prints the result before returning an error. Inspect
`sessions[0].patchPath` and `verification.patch` in the JSON. The fixture
applies the retained patch to a disposable checkout and compares its bytes.
A separate run returning 42 passes. This proves only the specified checks.

### Execution limits

- Version 1 supports `single_worker`, `single_worker_with_review` and
  `dual_lane`. Unsupported versions, process-only V1, architecture,
  local-heavy and unsupported criteria are rejected at admission. Existing
  unversioned modes remain available.
- Single-file checks accept the example form or
  `["sha256", "relative/file", "64-lowercase-hex-digits"]` with the actual
  expected digest. Use regular Git blobs up to 4 MiB, root-relative paths,
  minimal environment and exit 0. Scripts, shells, arbitrary argv, symlinks,
  repository test scripts and custom working directories are unsupported.
  Use the [isolated Vitest profile](#isolated-vitest-suites) for approved suites.
- The `wasm-i32` check requires an export with zero arguments and one
  `i32` result. A floating-point result of the same numeric value fails.
  The checker program is part of the verification policy. After a checker
  update, older receipts appear stale. Submit a fresh reviewed run and use
  a new task ID if an old dual-lane decision is still pending.
- The host reconstructs the frozen binary patch over the pinned base in a
  private Git index. A fixed Node 24 permission-mode child gets the input
  bytes through stdin and has an empty environment. The module gets no host
  imports, WASI or networking. Timeouts and lost claims terminate the child.
  Diagnostics are bounded. This relies on trusted host Git configuration,
  hooks, Node and worker isolation. A worktree gives no OS sandbox. Keep
  untrusted repositories and workers off the daemon host.
- Nonignored untracked and dirty contents participate in single-worker
  source identity. The retained patch includes that starting delta. Inspect
  against its recorded base and avoid applying it over the dirty original.
  Use `block` for drift. A reproducible warning-mode change can proceed
  without earning a verified pass. Dual lanes require a clean base.

### TypeScript validation profiles

The V1 provider registry in `contracts/validation-profiles.ts` supports an
operator-authorized, bounded TypeScript project. For example, replace the
step in the previous contract with the following and change the success
criterion to reference `math`. Recompute and approve its digest.

```json
{
  "id": "math",
  "argv": ["profile-v1", "typescript", "{\"files\":[\"math.ts\"],\"category\":\"unit\",\"tests\":[{\"id\":\"increment\",\"symbol\":\"add\",\"args\":[1,2],\"expected\":3}],\"baseline\":true}"],
  "timeoutMs": 10000,
  "environment": "minimal",
  "network": "require_denied"
}
```

The third argument is one JSON string of at most 4,096 characters. List
1–32 regular TypeScript files with the entry first. A unit case can check
`export function add(a: number, b: number) { return a + b }`. Supply up to
64 explicit cases. Zero discoveries block test-based completion. Optional
`protectedFiles` entries bind each `path` to its operator-supplied `sha256`.

| Category | What the host checks |
|---|---|
| `compile`, `typecheck` | Strict TypeScript with an in-memory file map and pinned ES5 library. Compilation also requires emitted output. |
| `lint`, `format` | Compiler checks for unused locals and parameters, implicit returns and fallthrough. Format checks require LF, a final newline and no trailing spaces or tabs. |
| `unit`, `integration`, `regression`, `acceptance` | A bounded evaluator checks exported functions over primitive arguments and results. Integration can traverse listed local modules. Unsupported expression semantics cannot pass. |

The child uses fixed Node permissions, a bounded heap and a hash-pinned
TypeScript 6.0.3 compiler. A source checkout can use the development
dependency. For an installation without it, set
`CUTTLEFISH_VALIDATION_TYPESCRIPT` to the absolute path of the trusted
`lib/typescript.js` with its matching `lib.es5.d.ts`. Both hashes must match.
The checker reads frozen blobs, ignores repository configurations and
plugins, and never executes candidate JavaScript. Only use a trusted host.
This does not provide an OS sandbox for arbitrary commands. pnpm scripts,
pytest, Cargo, SwiftPM and Xcode require separate qualified isolation.
Unqualified profiles cannot verify work.

#### Isolated Vitest suites

For trusted TypeScript suites, set `argv` to `["profile-v1", "vitest", JSON.stringify(profile)]`
when constructing a step. Use `environment: "minimal"` and `network: "require_denied"`.
The following example constructs the profile from an operator-approved image
and the approved test file. Compute the digest from the admitted source
before dispatch. Reapprove the contract whenever you change the inputs.

```js
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const suite = "math.test.ts";
const profile = {
  category: "unit",
  image: process.env.CUTTLEFISH_VITEST_IMAGE,
  files: ["math.ts", suite],
  testIds: ["addition"],
  protectedFiles: [{ path: suite, sha256: createHash("sha256").update(readFileSync(suite)).digest("hex") }],
  baseline: true
};
```

Supply all imported project modules explicitly. Each `.test.ts` file needs
a protected hash. Protect test helpers and fixtures too. List the exact,
unique Vitest full names, including enclosing suites. Keep punctuation,
spaces and Unicode exactly as reported. Each name must fit on one line
without control characters and be 1–128 UTF-16 code units long.
The profile allows 1–64 names, 1–32 `.ts` files totaling up to 4 MiB,
and up to 16 protected files. The serialized profile must also fit the
4,096 UTF-16 code unit limit for one argument. Unit, integration, regression
and acceptance suites share these limits. The step deadline covers
baseline and candidate together.

Build an operator-owned Linux image outside the checkout. Use a reviewed
Node 24 base pinned by digest, `WORKDIR /suite` and an independently
reviewed `package.json` and `package-lock.json` with exact `vitest@5.1.0`
and required dependencies. Install with `npm ci --ignore-scripts --no-audit --no-fund`
for the target platform. Keep both manifests and `node_modules` in `/suite`.
Exclude credentials, project code and repository config. Set
`CUTTLEFISH_VITEST_IMAGE` on the daemon and in the contract to the same
local image ID (`sha256:` followed by 64 lowercase hex digits). To qualify
the image from the repository root, export that variable and run

```sh
pnpm --filter cuttlefish-cli exec vitest run src/orchestration/contracts/__tests__/validation-profiles.test.ts
```

Image-dependent tests skip when the variable is absent. The daemon uses
a local Docker engine with Linux cgroup v2. It mounts only staged frozen
blobs read-only, checks their hashes inside the container, disables network
access and capabilities, and runs as UID 65534 with a read-only root,
one CPU, 512 MiB memory, 64 processes and 64 MiB temporary storage.
It never pulls images or runs repository scripts. The harness and reporting
channel assume trusted projects. A hostile program could interfere with
its own test process. Missing isolation, changed protected inputs, missing
or unexpected tests, skips, broken hooks and cancellation prevent a pass.

#### Reading baseline results

`baseline: true` compares the candidate to the admitted Git HEAD using the
same profile. A dirty starting delta is part of the candidate. Existing
failures still block a pass. An inconclusive comparison does not establish
a regression. For complete matching test sets, `testChanges` separately
lists `introduced`, `persistent` and `resolved` failure IDs in the API, CLI and dashboard. A single patch
can contain all three. Interpret each ID within its own step. Inspect the disposition, test counts, bounded diagnostic,
location, evidence reference and profile revision. A single isolated worker
without a gate can report an error yet leave a changed patch that passes.
Its execution and task still fail. A missing patch, cancellation, expired
lease or provider mismatch cannot take that path.

### Review, selection and recovery

One optional single-worker gate can follow `implement`. A reviewed run
can gate after `review`, or after `validate` for evidence-required completion.
The latter opens only on successful validation. Declare its `id`,
`reason`, `afterStage` and `allowedDecisions` in `humanGates`. For human-only
acceptance set `completionPolicy` to `human_acceptance` and omit checks
and validation criteria. While the request waits, inspect
`GET /api/orchestration/continuations`. Review the patch, then send an
authenticated admin `POST /api/orchestration/gates/decide` with the row's
`verification.contractId`, `gate.evidence` and an allowed decision as
`{"contractId":"…","evidence":"…","decision":"approve"}`. The gate waits up
to five minutes. The host checks the current implementation receipt, preceding
review and validation receipts where required, and retained patch bytes
before recording approval and again before using it.
Expired, unreadable or superseded evidence blocks approval. Only approval releases any downstream checks. Human-only approval leaves tests unverified.
Reject, revise, defer and expiry stop
the attempt. Submit a new reviewed task for changed work.

For review mode, require an implementer then a reviewer in routing and set
`review.required` to true, `independence` to `different_family_required`,
`blockingSeverities` to the desired list and `maxRevisionPasses` to 0.
The reviewer gets a diff bundle and must return JSON with the patch digest,
an approve or reject verdict and a `findings` array. Each structured finding
uses a unique `id`, `severity`, `category`, repository-relative `file`,
1-based `startLine` and `endLine`, `reason`, `expectedBehavior` and
`suggestedCheck`. Cite at most 100 lines inside one new-side diff hunk.
Use the actual UTF-8 path with forward slashes, such as
`.github/workflows/ci.yml` or `src/[id]/page.tsx`. Omit Git's `b/` prefix
and quoting. The host matches paths against the patch without opening
files named by the reviewer.
Use up to 12 findings, 384 characters per explanation and 8,192 characters
for the whole response. The host checks the digest and locations, redacts
recognized secrets and marks review text as untrusted. Suggested checks
are descriptive. Legacy severity strings still block when configured.

A revision receives the rejected patch and its findings. A fresh review
must include a `previous` entry for every prior ID with status `resolved`,
`unresolved` or `superseded`. Restate each unresolved ID at its new location.
Only unresolved IDs can recur. Replay checks every linked rejection,
including the implementation receipt and retained patch at each revision.
Missing or stale evidence anywhere in that chain blocks verification.
For strict family independence, configure each worker in `workers.yaml`
with `modelFamilies` mapping exact reported model IDs to its `family`.
The host records the allocated worker, session, provider, execution adapter,
requested and reported model, retry reason and invocation times. Unknown,
conflicting or absent mappings, matching providers or families, matching
models and truncated traces cannot establish independence. The adapter
must report a resolved model. A requested alias alone is insufficient.
For `operator_selected`, the separate reviewer still needs a read-only
bundle and an eligible allocation. Same-family allocation also requires
explicit scheduler permission. Read-only Codex review can use the registered
restricted batch adapter. Ordinary turns retain their interactive preference
and Claude keeps its subscription PTY. A switch away and back during a
contracted role still withholds verification. No live adapter is certified
by these fixtures.

Revision passes default to zero. Older definitions that omitted the count
parsed with a default of two and were ineligible for live review. Recompute
the operator digest for those definitions. Explicit zero remains compatible. Only an explicit `automaticRevisions: true`
with `maxRevisionPasses` from 1 through 3 enables resubmission after a
current rejection or blocking severity with structured findings.
Severity strings alone cannot trigger automatic resubmission. The daemon's resume
handler creates a new admission linked to the rejected one and restores
its retained patch. The patch must change and receive fresh review.
The continuation retry ceiling also applies. The first request reports
its own failure. Follow the continuation for subsequent revisions.
Malformed reviews, unavailable reviewers and stale evidence cannot trigger
a loop. Disable the flag and return the count to zero to stop opting in.

`ContractAttempt` owns the durable stage and attempt before dispatch.
The gateway runs the role under its scheduler lease. The host freezes and
persists that role's output before releasing its lease or beginning its
successor. Boot recovery checks the allocation, generation and current
receipts. Completed siblings remain available. An uncertain dispatch or
application requires operator inspection. Recovery never replays it.

Both dual lanes receive the same advisory checks. Inspect both results and
use the existing `dual-lane select` then `dual-lane apply` commands.
Selection alone does not apply changes. If cleanup was interrupted, repeat
selection of the same winner to finish it. Application requires a selected
manifest, a current decision for the requested winner and both retained
lane patches. It runs fresh checks on the resulting state. An applied patch
can fail validation and remains in
the checkout for operator review. Inspect the recorded patch, base and
pending-apply marker before any retry. Never repeat an uncertain apply.
Use a different task ID while a decision remains pending.

Use `cuttlefish continuations list --json` or the dashboard for outcomes.
A failed continuation retry requires matching source and policy and writes
a new revision. Missing, corrupt, expired or interrupted evidence cannot
authorize a pass. Preserve the patch or retained worktree before cleanup.
Submit a fresh reviewed contract after quarantine or source drift.
Quarantined V1 jobs cannot be imported through legacy recovery. To roll
back, pause new submissions, drain or explicitly interrupt active work,
clear the digest list and restart. Keep the database and artifacts. Schema
7 retains the existing tables with additional admission indexes. Historical
reviews lacking host provenance and obsolete validation policies require
fresh evidence. Older binaries must not resume these jobs. Do not downgrade it in place.

### Handoffs and measurement

Provider changes use bounded, redacted handoffs. Prior claims are untrusted,
unavailable evidence stays unknown and approvals never transfer. Fresh ranges
are available only for eligible live turns. Final checks belong to the
implementation session that produced the evaluated patch. Connector retries
reuse the screened prompt. Ollama, Kilo and Aider build their own transcripts.
They omit the raw current connector message and use a supplied fallback
handoff without adding a second copy of session history. A legacy approval
without a handoff still uses the session transcript. Native resume remains
engine-owned.
Live handoffs distinguish recent tool errors from host results. A retry
can carry a prior validation failure for the same task and source as
historical evidence. Verify current file hashes before reusing locations.
Queued approvals and old observations confer no new authority. Context
savings are estimates. Native resume remains engine-owned.

For optional scoped exploration, set
`exploration: { files: [src/example.ts], results: 8, tokens: 1500 }` on
a role in `roles.yaml`. List at most 32 regular files. Hints require an
isolated workspace, filesystem permission and read-only adapter capability.
Local syntax analysis and lexical fallback report coverage, confidence,
source hashes and limitations. References can cover definitions, callers,
tests, configuration and matching diagnostics. They grant no tools.
`toolPolicy: read_only` requires a capable adapter. Remove the optional
configuration or set the evidence budget to zero to disable exploration.

### Outcome metrics and shadow routing

`cuttlefish scheduler stats --json`, `GET /api/orchestration/telemetry/summary`
and the dashboard separate role turns, task outcomes and selection.
The database groups admitted V1 tasks by task ID, coordinator, mode,
prompt and working directory. A retry is another revision. Legacy turns
do not supply a complete admission population.

| Measure | Numerator and denominator |
|---|---|
| Initiation and submission | Started tasks or tasks with changed patches divided by all eligible tasks. |
| First-pass resolution | First submitted patches resolving their tasks divided by all eligible tasks, including tasks with no patch. |
| First-submission success | The same successes divided by tasks submitting a patch. With 100 eligible, 60 submitted and 45 resolved, the two rates are 45% and 75%. |
| Coverage and pass rate | Conclusive verification divided by submissions, then passes divided by conclusive results. A passing check alone cannot override failed execution. |
| Eventual resolution and recovery | Tasks ever resolved divided by eligible tasks. Recovery counts resolved retries among retried tasks that initially failed to resolve. |
| Cost and timing | Measured charges across all attempts divided by resolved tasks when the join is complete. Times start at admission. Validation time, turns, tool calls, estimated charges, context occupancy and observed token usage are separate. |
| Follow-up | Regression rate uses accepted implementations with reported follow-up. Missing reports remain unknown. Human intervention counts tasks with decisions. |

Dual candidates have separate advisory checks. Only the selected and
applied result can earn final credit. Mixed-provider turns stay separate.
Provider changes on retry compare the same role across adjacent revisions
with available host traces. Within-role fallbacks are counted separately.
An adapter can report `measuredCost` separately from an estimated `cost`.
Only explicitly measured amounts count toward new charge totals. Incomplete
billing prevents a complete cost per success. Reports show unknown billing
observations separately from live headroom and reset times. A provider
name alone cannot identify a billing route. Older logs retain their
historical cost conventions and lack confirmed build evidence.

The role trace separates the requested model, returned model and confirmed
immutable revision. It records host, adapter version, transport, effort,
tool configuration hash, reported skill hash, context policy and billing
route where available. A moving alias alone leaves the revision unknown.
Build comparisons require independent registry and execution evidence.
Standard discovery without a build ID therefore produces no build ranking.

Use `--limit 100 --offset 0`, then reuse the returned UTC `--cutoff` and
`nextOffset` until it is null. The API accepts `limit`, `offset` and `cutoff`.
Sum counts across pages before computing rates. The cutoff freezes admissions
and included revisions. Evidence is evaluated at read time. A page covers up
to 250 tasks, 32 revisions per task, 64 attempts per revision and 64 MiB
of patch reads. Interactive role logs are limited to 5,000 records and
1,000,000 bytes. Inspect partial, stale, expired, missing and truncation
indicators. `--path` reads only a custom log. Historical resource blocks may
be unavailable after a task starts.

Set `CUTTLEFISH_SHADOW_ROUTING=1` on the daemon to record an experimental
comparison with the actual allocation. Unset it to disable. The scheduler
never applies recommendations. Only existing registry and admission
observations are used. The comparison requires at least five distinct
recent tasks per alternative within 30 days, matching role, task class,
model revision, host, project, repository condition and routing configuration.
The comparison groups similar check families, sizes and budgets. Exact
check definitions still govern verification. A changed build starts a new
comparison. Mixed configurations, missing joins or conflicting rankings
cause abstention. The advisor checks every pair of qualifying workers,
including alternatives that both outperform the assigned worker.

Inspect `profiles` on the role record. `assignments` counts implementation
attempts, including retries and attempts without patches. `samples` counts
distinct tasks per worker. Compare resolution over all assignments with
submission rate, verification among submissions, first-attempt resolution
and eventual resolution. Unknown outcomes reduce coverage. Cancellations,
blocks, interruptions, execution errors and failures outside implementation
remain visible. Usage includes unsuccessful attempts where observed.
The advisor compares the first assignment per worker and task so retries
cannot inflate its sample size. Keep `empiricalRouting` disabled during
qualification. The shadow flag has no effect on that separate setting.

See [offline comparisons](experiments.md) for the frozen corpus, uncertainty
and regression cases and [workflow compatibility](interop.md) for portable
evidence fixtures. Neither requires another repository or a provider.

### Local acceptance

On December 13, the offline [acceptance scenario](../../packages/cuttlefish/src/orchestration/__tests__/phase2.test.ts)
reproduced a failing TypeScript check, interrupted persistence, restarted,
replaced an unavailable worker, obtained a fresh review and passed validation.
The operator could then approve the current evidence. A second restart
preserved the decision. Removing the validation receipt made the outcome
stale. Two additional tests terminate a controlled local adapter child
during implementation or review. Restart leaves the task stopped until an
explicit retry, with a new worker, fresh approval and no duplicate dispatch.
These runs used simulated adapters. See the [test ledger](../TEST_LEDGER.md) for results and limits.

```sh
pnpm --filter cuttlefish-cli exec vitest run src/orchestration/__tests__/phase2.test.ts
```

## Intent

The matrix layer is the first Cuttlefish-hosted foundation for a later Cuttlefish
scheduler. It models a central scheduler, persistent worker pool, ephemeral
coordinators, exclusive leases, blocked-resource queueing, provider-aware
routing, and deterministic QA gates.

The first slices exist to make scheduler behavior and restart recovery testable
before real provider execution is added. Tests and validation remain the
authority; model confidence does not grant runtime authority.

## Terminology

Use these terms in code and operator-facing orchestration docs:

- Worker: provider/model/tool/workspace capability slot.
- Coordinator: ephemeral task owner requesting capabilities.
- Scheduler: central allocator that grants leases.
- Lease: exclusive permission for one worker to handle one role for one task.
- Allocation: workers assigned to a task.
- Queue: suspended blocked task state.
- ProviderLane: provider or local compute family.
- Capability: named skill or execution capability.

Do not use employee, manager, department, boss, or reportee in the orchestration
module. The existing Cuttlefish org system maps to workers through a gateway-side
bridge so orchestration core vocabulary stays provider-neutral.

## Config Files

The CLI dry-runs load an explicit config directory. Code-level loaders also
support the default operator directory at `~/.cuttlefish/orchestration/`, but the
current CLI commands still require `--config-dir`. See
`docs/orchestration/examples/` for complete examples.

`cuttlefish setup` seeds `~/.cuttlefish/orchestration/` with a default config from
`packages/cuttlefish/template/orchestration/` (a curated five-worker pool whose teams
are all staffable — see "Default config" below). Setup skips files that already
exist, so re-running it backfills older local homes and never overwrites
operator edits.

Required files:

- `workers.yaml`
- `roles.yaml`
- `coordinators.yaml`

Optional file:

- `quotas.yaml`

Worker records describe provider, family, tier, capabilities, tools,
concurrency, cost class, and workspace policy. Roles describe required
capabilities/tools and routing constraints. Coordinator templates define the
minimum viable team for a task class. Quotas bound active provider/family leases.

#### Role kinds

A role may declare `kind:` — one or more of `implementer`, `reviewer`,
`independent_reviewer`, `adversarial_reviewer`, `architect`, `qa`. The kind
drives real execution controls: a reviewer kind receives a generated read-only
review bundle instead of a working directory, gets a "Review-only pass. Do not
modify files." prompt prefix, and is never selected as the implementation
workspace; an implementer kind determines which families the cross-family
reviewer policy must avoid.

The review-bundle or declared read-only workspace also persists a gateway-owned
`read_only` execution requirement. The last dispatch check validates the current
lease and requires a capable adapter; Codex batch supplies restrictive arguments,
while unsupported adapters refuse before invocation. Generated bundles and prompt
prefixes do not themselves establish a sandbox. See
[evidence and execution authority](../evidence-execution-authority.md) for the
capability map, stale-attempt fencing and uncertain recovery behavior.

`kind:` is optional and authoritative when present. A role that omits it falls
back to inference from its id and then its capabilities, which misfires in both
directions — a role named `preview-generator` is classified as a reviewer
because its id contains "review", and a role named `verifier` matches nothing at
all. Declare it. An explicitly empty `kind: []` means "none of these kinds" and
is the way to keep a role out of the controlled sets regardless of its name.

### Default config

The seeded default (`packages/cuttlefish/template/orchestration/`) is a curated
five-worker pool whose `provider` values are live Cuttlefish engine adapter ids and
whose `family` values are model vendors used for cross-family review:

| Worker | provider / family | Staffs role(s) |
| --- | --- | --- |
| `codexImplementer` | codex / openai | seniorImplementer |
| `codexArchitect` | codex / openai | architect |
| `claudeReviewer` | claude / anthropic | independentReviewer |
| `antigravityReviewer` | antigravity / google | adversarialReviewer (+ backup code_review) |
| `localWorker` | pi / local | qaGate, localTriage |

Every role in every coordinator template can be staffed by a distinct worker;
`orchestration/__tests__/template-config.test.ts` asserts this. Notably,
`architectureChange` needs `independentReviewer` and `adversarialReviewer` as two
different workers in one allocation — `antigravityReviewer` exists so that team is
satisfiable (the earlier roster had only one review-capable worker and blocked).
Each worker is also declared as a governed agent surface in
`governance/agent_registry.yaml` with instructions under
`docs/orchestration/agent-instructions/`.

## CLI

Dry-run and observation commands require an explicit `--config-dir`.
State-observation commands accept `--db-path`; tests and examples should pass a
temp DB path instead of reading live `~/.cuttlefish`. `cuttlefish run` is different: it
requires a running gateway with `orchestration.enabled: true` and sends the task
brief to the daemon-owned scheduler.

```bash
cuttlefish workers list --config-dir docs/orchestration/examples
cuttlefish workers list --config-dir docs/orchestration/examples --json

cuttlefish scheduler allocate docs/orchestration/examples/task-standard.yaml \
  --config-dir docs/orchestration/examples \
  --dry-run

cuttlefish scheduler simulate docs/orchestration/examples/scenario-blocked-resource.yaml \
  --config-dir docs/orchestration/examples \
  --json
cuttlefish scheduler stats --json
cuttlefish scheduler stats --path /tmp/orchestration-telemetry.jsonl

cuttlefish leases list --config-dir docs/orchestration/examples --db-path /tmp/orchestration.db --json
cuttlefish queue list --config-dir docs/orchestration/examples --db-path /tmp/orchestration.db --json
cuttlefish scheduler plan docs/orchestration/examples/task-standard.yaml \
  --config-dir docs/orchestration/examples \
  --db-path /tmp/orchestration.db \
  --json

cuttlefish run --mode single_worker --task docs/orchestration/examples/task-live.yaml
cuttlefish run --mode single_worker_with_review --task docs/orchestration/examples/task-live.yaml --json
cuttlefish run --mode dual_lane --task docs/orchestration/examples/task-live.yaml
cuttlefish run --mode architecture --task docs/orchestration/examples/task-architecture.yaml
cuttlefish run --mode local_heavy --task docs/orchestration/examples/task-local-heavy.yaml
cuttlefish dual-lane select --task-id task-live --coordinator-id task-live-review --winner openai
cuttlefish dual-lane apply --task-id task-live --coordinator-id task-live-review --winner openai
cuttlefish queue pause-task --task-id task-live --coordinator-id task-live-review
cuttlefish holds list --json
cuttlefish artifacts view --task-id task-live --coordinator-id task-live-review --kind diff
cuttlefish continuations list
cuttlefish continuations retry --task-id task-live --coordinator-id task-live-review
cuttlefish recovery notices --json
cuttlefish recovery requeue --manifest ~/.cuttlefish/orchestration-recovery/<manifest>.json --task-id task-live --coordinator-id task-live-review --manager-name <manager>

cuttlefish worktree create docs/orchestration/examples/task-live.yaml --lane seniorImplementer
cuttlefish worktree diff docs/orchestration/examples/task-live.yaml --lane seniorImplementer
cuttlefish worktree cleanup docs/orchestration/examples/task-live.yaml --lane seniorImplementer
```

Simulation uses logical time, starting at `1970-01-01T00:00:00.000Z` by
default. A scenario can set an ISO `startTime`; each `expire.now` advances that
clock for expiry, queued retries, and later steps. Backward clock movement is
rejected. Identical scenarios produce identical JSON without consulting live
engines or the wall clock.


`scheduler allocate` intentionally requires `--dry-run`. Without it, the command
fails because real provider execution is out of scope for this slice.

`scheduler plan` turns a task brief plus coordinator template into an allocation
plan. It supports `matrix`, `single_worker`, `single_worker_with_review`,
`architecture`, and `local_heavy` planning modes. It may account for persisted
leases/queue when `--db-path` points to an existing orchestration database, but
it does not persist the plan or run any provider.

`cuttlefish run` accepts task YAML containing allocation fields plus `prompt`. The CLI
does not open the scheduler DB directly; it posts the task to
`POST /api/orchestration/run` with the gateway token. The daemon allocates on
its single runtime scheduler, creates normal Cuttlefish sessions with lease metadata in
`transportMeta`, heartbeats the lease on the existing 5s session heartbeat, and
releases leases in `finally` after each role turn settles.
For `single_worker_with_review`, JSON output includes `reviewPolicy.explanations`.
Text output prints the reviewer policy decision so same-family fallback or a
blocked reviewer is not silent. If any leased role session errors, the live run
returns `ok: false, state: "failed"` with the session evidence preserved.
`dual_lane` runs allocate OpenAI and Anthropic implementation roles atomically
using `openaiRole` and `anthropicRole` task fields, defaulting to
`openaiImplementer` and `anthropicImplementer`. Both lanes receive the identical
prompt in separate managed git worktrees. Successful runs return
`state: "selection_required"` with a deterministic comparison report and raw
prompt/output/diff artifacts. Dual-lane operator actions use the strict run
identity `taskId + coordinatorId`. Use `cuttlefish dual-lane select --task-id <id>
--coordinator-id <id> --winner openai|anthropic` to explicitly choose the
retained lane and archive then remove the loser lane. Use `cuttlefish dual-lane apply
--task-id <id> --coordinator-id <id> --winner openai|anthropic` to apply the
winner patch to the base repo as unstaged changes only; dirty base worktrees,
missing winner worktrees, empty patches, and patch conflicts are refused.
`cuttlefish continuations list` inspects durable blocked/failed continuation records
through the live gateway. `cuttlefish continuations retry` re-attempts a continuation
only when it is already in `failed` state; queued continuations remain
scheduler-owned and resume on resource events.
`architecture` requires architect, implementer, independent reviewer,
adversarial reviewer, and QA roles in the resolved task/template and runs those
roles through the same session, lease, telemetry, queue, pause/resume, retry,
and persistence paths as other live modes. `local_heavy` is limited to
local/near-zero or low-cost non-editing roles; roles requiring `repo_edit` or
`coding` are rejected before allocation.

`cuttlefish recovery notices` lists recent corrupt orchestration DB recovery manifests
from `~/.cuttlefish/orchestration-recovery/`. `cuttlefish recovery requeue` imports one
operator-selected recovered continuation from a manifest by `taskId +
coordinatorId`, keeps it queued, and adds a per-task pause so it cannot dispatch
until explicitly resumed.

`cuttlefish worktree create|diff|cleanup` uses the live `config.yaml`
`orchestration.worktreeRoot` and `orchestration.maxWorktrees` settings. The
helpers operate only on directories with Cuttlefish's managed worktree marker.

`cuttlefish scheduler stats` reads the tail of
`~/.cuttlefish/logs/orchestration-telemetry.jsonl` and joins the default
database's [admission cohort](#outcome-metrics-and-shadow-routing).
`--json` returns `tasks`, `totals`, `byProvider`, `byFamily`, `byRole`,
`byWorker`, `byCohort`, `skippedLines` and `logTruncated`. Check
`tasks.page` for pagination and evidence limits. Only the task population
is paginated. The role log covers the same recent window on each page.
`--path <file>` reads a custom log with the same limits, sets `tasks` to
`null` and rejects task filters. Malformed records are skipped and counted.

## API

Gateway routes under `/api/orchestration/` inherit the existing `/api/*`
gateway token gate.

- `GET /api/orchestration/status`
- `GET /api/orchestration/workers`
- `GET /api/orchestration/leases`
- `GET /api/orchestration/queue`
- `GET /api/orchestration/allocations`
- `GET /api/orchestration/continuations`
- `GET /api/orchestration/telemetry/summary`
- `GET /api/orchestration/worktrees`
- `GET /api/orchestration/dual-lane`
- `GET /api/orchestration/holds`
- `GET /api/orchestration/artifacts/:taskId/:kind?coordinatorId=<id>`
- `POST /api/orchestration/queue/pause`
- `POST /api/orchestration/queue/resume`
- `POST /api/orchestration/queue/pause-task`
- `POST /api/orchestration/queue/resume-task`
- `POST /api/orchestration/holds`
- `POST /api/orchestration/holds/:id/extend`
- `POST /api/orchestration/holds/:id/cancel`
- `POST /api/orchestration/leases/stop`
- `POST /api/orchestration/continuations/retry`
- `POST /api/orchestration/run`
- `POST /api/orchestration/gates/decide`
- `POST /api/orchestration/dual-lane/select`
- `POST /api/orchestration/dual-lane/apply`
- `POST /api/orchestration/recovery/requeue`

The GET routes return status, configured workers, scheduler state, bounded
telemetry summaries, managed worktree summaries, and sanitized dual-lane
manifest summaries. Raw prompt, model output when available, diff, and patch
apply artifacts are returned only through the explicit artifact route. Headers,
secrets, and env values are not returned. When the daemon runtime exists,
scheduler-state routes read that shared instance; otherwise they use the old
no-daemon/test fallback that opens a scheduler for read-only inspection.
`GET /api/orchestration/status` also includes `recoveryNotices`, a bounded list
of recent corrupt-DB recovery manifests with paths and operator guidance
metadata only, and `expiredLeaseHandling`, the last best-effort session
interruption outcomes for leases that expired before normal release.

`POST /api/orchestration/run` executes `single_worker`,
`single_worker_with_review`, `dual_lane`, `architecture`, and `local_heavy`
tasks through the existing session runner. It does not create dashboard
controls. When an implementation worker has
`workspacePolicy: isolated_worktree` and the resolved task `cwd` is inside a git
repo, the run path creates a task/lane-scoped worktree and passes that path as
the session `cwd`. Reviewer turns do not run in that worktree; they receive a
generated diff bundle directory containing `patch.diff` and `metadata.json`.
`POST /api/orchestration/dual-lane/select` explicitly selects the winning lane,
archives the loser diff/metadata, and removes the loser worktree.
`POST /api/orchestration/dual-lane/apply` applies a selected or
selection-required winner patch to the base repo as unstaged changes only.
Non-supported methods return `405`.
Run responses include structured `reviewPolicy.explanations` when reviewer
family policy selects, falls back, or blocks a reviewer. Blocked live runs
persist a durable continuation and auto-resume on later resource availability.
Failed continuations remain inspectable and can be retried explicitly through
the continuation routes. Manual retry does not target still-queued
continuations, which continue to resume only on scheduler resource events.
Manual failed-continuation retry applies live engine headroom before creating a
new lease. Orchestration-backed ticket dispatch also applies live headroom before
exact-worker allocation for both manual and board-worker dispatch.
`POST /api/orchestration/queue/pause` persists a global queue pause reason in
the orchestration DB. While paused, release/expiry/retry events leave queued
continuations dormant. `POST /api/orchestration/queue/resume` clears that state
and resumes through the normal live-headroom-aware retry path.
`POST /api/orchestration/queue/pause-task` and
`POST /api/orchestration/queue/resume-task` persist and clear a queue pause for
one `taskId + coordinatorId`; resume retries only that matching queued task.
`POST /api/orchestration/holds`, `extend`, and `cancel` require `managerName`.
Managers can hold workers in their hierarchy; executives can hold any worker.
`POST /api/orchestration/leases/stop` resolves a running lease to its mapped
Cuttlefish session via `transportMeta.orchestrationLease.leaseId`. If the session is
running and its engine is interruptible, the route interrupts the engine,
clears that session queue, marks the session `interrupted`, and leaves lease
release to the run/session `finally` path. If the mapped session is already
terminal, the route releases the lease immediately. Missing mappings or
non-interruptible engines return `409` and leave the lease running.

## Retention And Recovery

Allocations stay `allocated` while any lease is running. Once all leases are
terminal, an allocation becomes `completed` when all leases were released or
`expired` when no lease is running and at least one lease expired. Terminal
allocations are retained for 24 hours by default and capped at 1,000 newest
terminal records. Running allocations are never pruned. Internal scheduler
telemetry is retained for 24 hours and capped at 2,000 newest events. The
append-only JSONL run telemetry file is retained for 90 days or 10,000 newest
valid records by default, and is compacted on runtime boot/reaper ticks rather
than on every append.

If the orchestration SQLite DB is corrupt, Cuttlefish moves the DB plus any WAL/SHM
sidecars to quarantine paths, writes a recovery manifest under
`~/.cuttlefish/orchestration-recovery/`, emits `store_corrupt_recovered` telemetry
with the manifest path, and starts with an empty orchestration DB. Operators
must inspect the manifest and quarantined files manually if recovery is needed.
Recovery manifests and quarantined DB sidecars are pruned on runtime boot/reaper
ticks after 30 days or beyond the newest 100 notice groups.

## Smoke Test

`scripts/orchestration-smoke.mjs` is opt-in:

```bash
node scripts/orchestration-smoke.mjs
CUTTLEFISH_ORCHESTRATION_SMOKE=1 node scripts/orchestration-smoke.mjs
```

Without `CUTTLEFISH_ORCHESTRATION_SMOKE=1`, it prints a skip message and exits 0.
When enabled, it requires a running daemon with `orchestration.enabled: true`,
uses `CUTTLEFISH_GATEWAY_URL`/`CUTTLEFISH_GATEWAY_TOKEN` or the existing gateway info file,
and posts one `single_worker` smoke task to `/api/orchestration/run`.

## Web Dashboard

`/orchestration` is an observe-first operations dashboard. It reads the API
routes above and shows runtime status, workers, running leases, blocked queue
items, durable continuations, dual-lane selection manifests, managed worktrees,
and telemetry/cost summaries.

The mutating dashboard actions are:

- retry a continuation whose state is exactly `failed`;
- select `openai` or `anthropic` for a dual-lane manifest whose state is exactly
  `selection_required`;
- apply a dual-lane winner as unstaged base repo changes;
- pause or resume the global orchestration queue or one queued task;
- create, extend, cancel, and list TTL-bounded holds;
- view raw prompt, output, and diff artifacts;
- requeue selected recovered continuations from recovery notices;
- stop a running lease through the mapped Cuttlefish session interruption path.

## Org Board Dispatch

When `orchestration.enabled: true`, manual kanban ticket dispatch and the
background board worker allocate an exact scheduler role for the selected org
assignee or department manager before creating/running the board session. The
gateway-side bridge reads `scanOrg()` output, synthesizes deterministic
workers/roles in memory, and never writes org YAML or user orchestration YAML.

Board tickets stay the durable backlog. Board-originated dispatch uses an
immediate allocation path: if the exact org worker is busy or quota-constrained,
Cuttlefish does not create a scheduler queue item. The ticket remains `todo` and the
dispatch returns/logs `orchestration-busy`. If orchestration is enabled but the
runtime or org-worker mapping is unavailable, dispatch returns/logs
`orchestration-unavailable` or `orchestration-worker-unmapped` and does not fall
back to legacy direct dispatch. When orchestration is disabled, manual dispatch
and board-worker dispatch retain the legacy direct path.

Board-linked sessions keep their existing `employee`, `model`, `effortLevel`,
board metadata, ticket status, and idempotent retry behavior. The scheduler
lease metadata is added to `session.transportMeta.orchestrationLease`, so the
existing run heartbeat renews the lease while the session runs. Ticket dispatch
owns release: setup failures release immediately, and launched runs release in a
`finally` handler after `dispatchWebSessionRun()` settles.

Kanban board saves use per-ticket optimistic concurrency. The web client sends
the last observed server `updatedAt` as `baseUpdatedAt`, and the gateway rejects
stale board updates or stale active-ticket deletions with HTTP `409` and
`reason: "board-conflict"`. This prevents an operator layout loaded before a
background dispatch from silently moving a running ticket back to `todo` or
dropping its `sessionId`.

## Scheduler Behavior

- Required roles allocate atomically: all required leases are created, or no
  leases are created and the task enters `blocked_resource`.
- Optional roles are attempted after required roles and may be skipped.
- Workers are matched by required capabilities, required tools, allowed family,
  family constraint, max concurrency, and provider/family quota.
- Default routing is deterministic: preferred tier/cost first when configured,
  otherwise lower cost class first, then lexical worker id.
- Opposite-family reviewers compare against already selected implementer roles.
- Same-family reviewer fallback is forbidden by default. Setting
  `orchestration.sameFamilyReviewerFallback: true` lets live review allocation
  use a same-family reviewer only after no qualified opposite-family reviewer is
  available. Opposite-family candidates still win when present.
- Setting `orchestration.empiricalRouting: true` makes the runtime read durable
  telemetry at boot and compute per-worker scores. Scores are deterministic
  tie-breakers only: they run after hard constraints and explicit tier/cost
  preferences, and cannot bypass capability, quota, family, lease, or cost
  ordering rules.
- Reviewer selection and blocked-reviewer allocation return structured
  explanations with candidate ids, implementer families, the selected worker
  when any, and the policy decision.
- Queued tasks do not keep a model running. They resume only when the scheduler
  is asked to retry after a resource event such as release or expiry.
- Lease validation rejects missing, expired, released, foreign-worker,
  foreign-task, and foreign-coordinator leases.

## Runtime Policy Config

The live daemon runtime reads these optional `config.yaml` keys:

```yaml
orchestration:
  enabled: true
  sameFamilyReviewerFallback: false
  empiricalRouting: false
```

`sameFamilyReviewerFallback` and `empiricalRouting` default to `false`. Both are
boolean only; invalid types are rejected by config validation.

## Durable State

`packages/cuttlefish/src/orchestration/store.ts` is the durable store facade for a
dedicated SQLite database at `~/.cuttlefish/orchestration.db` by default.
`store-schema.ts` owns WAL setup, migrations, and corrupt-DB quarantine;
`store-snapshot.ts` owns scheduler snapshot load/save/delta SQL; and
`store-continuations.ts` owns live continuation and queue-control SQL. Tests
pass explicit temp database paths and do not write live `~/.cuttlefish`.

`packages/cuttlefish/src/orchestration/persistent-scheduler.ts` hydrates a
`MatrixScheduler` from stored rows, persists mutations with incremental
upserts/deletes, and expires stale leases deterministically on hydrate. The
daemon constructs one runtime scheduler when `orchestration.enabled: true`,
starts an expiry/retry timer, and prepares the scheduler before shutdown by
stopping new queued resumes, marking in-flight continuations failed, and releasing
running leases before closing the store. Plain CLI inspection still uses explicit
temp paths or read-only fallbacks. On config or org reload, the gateway keeps an
active runtime bound and defers replacement until active leases, queued work, and
dispatching continuations drain; the deferred refresh is replayed by the status
reconciler after drain. Stale `dispatching` continuations from a prior daemon are
recovered on boot so they cannot keep the runtime permanently active.

## Durable Telemetry

Scheduler-owned role turns append records to
`~/.cuttlefish/logs/orchestration-telemetry.jsonl`, created with mode `0600`.
These include reviews, queued continuations, dual candidates and leased
board dispatches. Selection and discard records annotate the corresponding
turn in summaries without adding another charge. The log records identifiers,
role, strategy, task class, provider path, available model and host details,
timing, resource observations, disposition and optional shadow recommendations.
Worktree changes contribute counts. The telemetry writer omits raw diffs,
prompts, model output, workspace paths and environment values.

Inspect sample counts alongside totals. Input, cached input, output and
reasoning counts can overlap. Context occupancy is a snapshot, including
older board records that stored occupancy in `tokens`. On new role traces
only explicit measured charges contribute to the measured total. Generic
costs without that evidence are estimates. Legacy records can still use
the older subscription estimate convention. Records without a confirmed
revision stay in the totals and out of build-specific cohorts. Turns with recorded provider transitions contribute to the `mixed`
provider bucket. Older records may lack transition data. Headroom and
utilization are percentages from 0 to 100 when available.

With `orchestration.empiricalRouting: true`, completed and selected
dispositions improve the worker score. Failures, blocks, discards, review
blockers and reported regressions reduce it. Runtime scoring uses a 14-day
half-life, ignores records older than 90 days and treats future timestamps
as age zero. Runtime scoring, CLI stats and the summary API read at most
the last 1,000,000 bytes and 5,000 valid records. A partial initial line
is discarded. Hot-path telemetry appends omit per-record `fsync`.
Orchestration control events also append hash-chained `audit.jsonl` records for
queue pause/resume, per-task pause/resume, holds, artifact records, dual-lane
apply attempts, and recovery requeue imports.

## Admission and recovery

A task key with active work returns a conflict even for an identical request.
Inspect the original work before retrying. Admission records the allocation
and continuation together. A queue claim carries the current process generation
and a promoted request links its earlier ledger entry to the new run. Stops
and lease expiry interrupt the captured session. Missing, cancelled and
preempted role results cannot establish successful completion.

## Worktrees

Implementation workers with `workspacePolicy: isolated_worktree` run in a
managed git worktree rooted at `orchestration.worktreeRoot` (default:
`~/.cuttlefish/worktrees`). `orchestration.maxWorktrees` bounds the number of managed
worktrees that can exist at once. If the resolved task `cwd` is not inside a git
repo, Cuttlefish logs a downgrade and uses the current shared-cwd behavior.

For `single_worker_with_review`, the reviewer receives a generated diff-only
bundle outside the repository/worktree after the implementer lease has been
released. The bundle contains `patch.diff` plus `metadata.json`, so the patch
remains inspectable without handing the reviewer the implementation tree as its
session `cwd`. An isolated implementation exports a run-specific patch
before cleanup. Its artifact records the base commit and SHA-256 digest.
The diff captures committed and uncommitted changes plus non-ignored new
files. Ignored files and the contents of submodules need separate inspection.

Patches are stored as the exact bytes Git produced, so files in any text encoding
survive export and apply. To recover work by hand, pass the saved file to
`git apply` without opening and re-saving it. `cuttlefish worktree diff <taskFile>`
prints the same bytes and can be redirected to a file. Its `--json` form and the
artifact API return readable text, which is not safe to apply for files that are
not UTF-8.

The gateway sets its own patch, apply and status options, so personal Git settings
such as `diff.noprefix`, `color.ui` or `apply.whitespace` do not affect it. They do
affect a patch applied by hand. Use `git apply --whitespace=nowarn <file>` to keep
the content exactly as exported. Patches exported by an earlier version under
`diff.noprefix=true` need `git apply -p0`.

Before a worker starts, the gateway writes a sibling `.retain` marker.
If export fails or Git linkage is lost, inspect the retained worktree and
preserve its contents before cleanup. Retained directories count toward the
worktree limit even when the marker inside the checkout has disappeared.
The reaper skips them. Explicit managed cleanup releases the sibling marker.
If a directory was removed manually, reconcile any remaining marker before
reusing that task and lane.

A shared workspace has weaker attribution. Dirty starting state or a known
overlap can leave only a summary or an omitted diff with a reason. A clean
baseline cannot rule out edits by unrelated processes.

For `dual_lane`, OpenAI and Anthropic lanes always require managed git
worktrees; non-git cwd downgrade is rejected instead of silently sharing a
workspace. The runtime reaper protects dual-lane worktrees while a selection is
pending or after a winner is selected. Explicit selection archives the loser
lane's diff and metadata under `~/.cuttlefish/tmp/orchestration-dual-lane/<task>/`
and removes the loser worktree. The selected winner worktree remains for manual
inspection/integration.

If one lane fails, the gateway exports run-specific patches from both
returned lanes before removing their worktrees. A failed pair cannot be
selected. If a worker throws before returning or export fails, inspect
retained work before retrying.

Selection checks patch digests against the comparison evidence. If a lane
changed or an older manifest lacks evidence, inspect it and repeat comparison
on a fresh run before integration. Direct apply also archives the other lane.
Apply verifies the archive and its metadata. A subdirectory target is
refused if Git would silently skip some of the reviewed changes.
If cleanup stopped with `cleanupPending`, select the recorded winner again
to verify the archive and finish cleanup. Application requires a clean base
at the recorded commit. A pending apply blocks another attempt. Compare its
attempt ID, saved patch and digest with the base working tree and operation
history before manual reconciliation. An applied attempt cannot be repeated.

## Provider Adapters

`packages/cuttlefish/src/orchestration/adapter/` defines the provider-neutral adapter
contract. Adapters receive lease validation through an injected function, so the
adapter layer can validate against either `MatrixScheduler` or
`PersistentMatrixScheduler` without importing the store.

The default adapter registry remains inert and registers only:

- `local_echo` and `mock`: validate the lease, then run the deterministic
  `MockEngine`.
- `manual`: validates the lease, then returns `manual_required`.
- `stub`: validates the lease, then returns `unsupported_operation`.

`real-adapter.ts` plus `createLiveProviderAdapterRegistry` are experimental,
opt-in parity infrastructure. They are not the production orchestration
execution contract. If explicitly constructed by tests or future experiments,
live adapters receive the gateway's existing engine `Map` as a dependency and
register supported Cuttlefish engine ids (`claude`, `codex`, `antigravity`,
`grok`, `hermes`, `pi`, `kiro`, `muse`) that are present in the injected map; unknown
providers still fail closed with `adapter_not_found`.

Live adapter behavior is intentionally narrow:

- `startTask` validates the lease first, then requires `EngineRunOpts.sessionId`
  and delegates to the injected engine.
- `cancel` uses the captured session id and `InterruptibleEngine.kill` when the
  engine supports interruption.
- `streamOutput` registers a callback against the live run's stream tee.
- Claude workers reject explicit headless bypass flags and rely on the gateway's
  injected interactive PTY engine.

This is not a live scheduler mode. No route, CLI command, dashboard control, or
daemon startup path calls the live adapter factory; production live
orchestration continues through the daemon-owned scheduler and existing Cuttlefish
session path.

## Usage-Aware Routing

`packages/cuttlefish/src/orchestration/routing-headroom.ts` provides an opt-in
`engineHasHeadroom(worker, config)` predicate and a worker filter helper. It
reuses the existing `usage-status.ts` engine limit snapshots and the
`boardWorker.usage.minRemainingPercent` default. Known live engines are filtered
when unavailable, exhausted, or below the configured remaining-percent floor.
Muse also requires a fresh observation when the configured floor is positive.
See the [Muse engine guide](../engines-muse.md) for its runtime limits.
Inert providers such as `local_echo` are allowed through so dry-runs and
simulation remain deterministic.

## Failure Modes

- Invalid config fails during schema validation with a clear path-specific
  message.
- Unknown roles fail allocation before provider execution can exist.
- Provider quota exhaustion blocks the whole required allocation instead of
  reserving a partial team.
- Lease heartbeat renews `leaseExpiresAt` with a sliding TTL, so long turns do
  not free a worker mid-run while the 5s heartbeat is alive.
- Lease expiry releases worker capacity deterministically when `expireLeases`
  runs, when the persistent wrapper hydrates stale leases, or when the runtime
  reaper fires.
- Corrupt DB recovery quarantines the DB and surfaces recovery telemetry instead
  of silently presenting an ordinary empty state.
- Adapter start rejects invalid leases before any inert engine can run.
- Same-family reviewer fallback is never implicit. If fallback is disabled and
  only same-family reviewers qualify, allocation returns `blocked_resource` with
  a `same_family_fallback_forbidden` explanation.
- Observe-only API routes reject mutating HTTP methods and return existing
  workers/leases/queue/allocations only.
- Durable scheduler state, adapter contracts, opt-in live adapters, headroom
  predicates, daemon runtime ownership, first live run modes, git worktree
  isolation, live cross-family reviewer policy, dual-lane competition,
  board-worker integration, and durable telemetry aggregation are implemented.
  Dashboard controls for failed-continuation retry, dual-lane selection/apply,
  global and per-task queue pause/resume, holds, artifacts, recovery requeue,
  and strict lease stop are implemented.

## Later Milestones

- Optional per-human identity integration beyond the existing gateway auth
  boundary and explicit `managerName` authorization field.
