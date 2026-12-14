# Offline orchestration experiments

## Comparison plan

This is an exploratory engineering check. The earlier replay in
`scripts/orchestration-pairs.mjs`, the operator guide and the December 13
verified-runs record describe the original 20 historical declaration edits.
They do not establish that every treatment changed the input or execution.
The existing paired report and session records remain the evidence surfaces.

The question for each comparison is whether the selected option changes the
mock worker's observable workflow on a fixed task and how often the final
artifact or decision meets a separate, withheld check. The matched control
runs the same task without that option. A treatment with no observable change
fails the exercise requirement, even when both outputs pass. The known-answer
controls cover an improvement, a regression, an unchanged pair, a missing arm
and unequal repetition counts. Failure of a control invalidates interpretation.

Freeze the corpus, mock versions, budgets, environment and scoring rules
before the first pair. Run three repeats per task by default. Alternate
which arm runs first, starting from a hash of the stable task identifier.
Use all 60 cases once per repeat and finish the schedule regardless of the
direction of the results. Diagnostic runs select one task per comparison.
There are eight separate comparisons with distinct eligible tasks. Never
pool them for a routing decision.

Report the absolute difference of paired success rates, averaging first
within task, then over tasks with complete pairs. Use a two-sided 95%
Hoeffding bound for task differences in [-1, 1]. Report the relative change
only for a positive baseline. Also report incomplete pairs and cases helped
and harmed, including changes that cancel out on average. With five to ten
tasks per comparison, the unconstrained interval half-width is about
0.86 to 1.22. Even a single changed task matters for regression inspection.
This convenience sample cannot reliably detect small differences. Intervals
are descriptive under independent task sampling, with no family-wide test.

Fixtures and mock policies are agent-authored, deliberately short and
purpose-selected. The host scores without seeing worker claims. Workers
never receive the withheld result or tests. Reusing a corpus during
development spends it for confirmatory testing. A mock can favor a particular
implementation by construction. Shared host load, pair ordering and extra
review or competing work can also change elapsed time. Record those limits
alongside observed outcomes. These checks do not measure model quality,
subscription savings or production performance.

### Review adjustment

Independent review identified dependence among related templates. The first
development run used simpler two-line edits. The revised corpus includes
several syntax structures, multi-site changes and additional reference kinds.
Both handoff arms now use one decoder. The final report adds a second level of
clustering for shared decision patterns, such as tool fallback and omission.
The point estimate retains equal weight per task. With family weight equal to
its share of observed tasks, the interval radius is the square root of
`2 × log(40) × sum(weight²)`, clipped at the feasible endpoints. This allows
arbitrary dependence inside a family and assumes independence between families.
The corpus is developmental and the results below describe the revised run.

## Running the comparisons

Use a full Git checkout, Node 24 and the current build of the CLI package.
Build with the repository's pinned toolchain before running these commands.

```sh
node scripts/orchestration-pairs.mjs
node scripts/orchestration-pairs.mjs --suite diagnostic --repeats 1
node scripts/orchestration-pairs.mjs --suite corpus
node scripts/orchestration-pairs.mjs --suite corpus --timing
node --test scripts/orchestration-pairs.test.mjs
pnpm --filter cuttlefish-cli exec vitest run src/orchestration/__tests__/paired-report.test.ts
```

With no options, the historical smoke test runs its original two repeats and
six simulated conditions. It now records actual directory listings and leaves
provider cost unknown. It still uses a declaration pattern as its review proxy.
The new suites support one through ten repetitions. Omit the suite to return
to the smoke test. No daemon, provider, credentials or persistent settings are
involved. Only the exploration and historical fixtures write files, in fresh
temporary directories removed after each arm.

The manifest records Git HEAD, hashes of the local runner and relevant built
modules, Node version, mock model versions and budgets. Rebuild after changing
sources. The input digest covers each selected fixture including its private
check. Tasks run in a stable hash order. Within each pair, `order` records
execution order and `arms` always lists control first. Compare the trace and
artifact digest separately. Two different workflows may produce identical
artifacts. Identical activity traces abort the run as a broken comparison.

## Fixtures and scoring

Add fixtures in `scripts/pairs/corpus.mjs` under a stable task ID. Keep the
oracle outside the input passed to `scripts/pairs/adapters.mjs`. The host in
`scripts/pairs/run.mjs` compares exact outputs or executes a withheld vector.
These are trusted, checked-in JavaScript fixtures, never downloaded code.
The input split prevents accidental leakage to these adapters, without
providing process isolation against a malicious adapter.

- Ten readability, syntax and comment edits use a local checklist to classify
  code, comment and string spans using the TypeScript scanner. The treatment checks the read-only approval and workflow
  revision with the offline workflow inspector. No external skill runs.
- Ten multi-file API migrations use the same proposed replacements with ordinary
  lookup or scope-limited exploration. The host checks all complete fragments, including tests and re-exports.
- Ten planning tasks offer the full catalog or its role intersection.
  A separate simulated host rejects unauthorized operations in both arms.
  A denied attempt counts as a violation and fails the task.
- Five recovery decisions use either the transcript or the structured handoff
  with patch and workspace evidence. Five more compare ordinary history with
  host context selection under a 256-token estimate.
- Ten review cases use a separate public-vector reviewer with a candidate
  digest and one possible revision. Its acceptance cannot override the host.
- Five defect repairs compare a single candidate with independent opposite-order
  candidate selection followed by a public check. Five more compare the default
  mock with the alternative selected by the advisory router from five synthetic
  prior results per actor. This affects only the disposable simulation.

The paired report counts every scheduled pair in `eligible`. A missing second
arm is `missing`. Any absent or unknown outcome makes the pair `incomplete`.
Coverage divides complete pairs by eligible pairs. Per-arm coverage instead
counts known results in that arm. Differences subtract control from treatment.
Cost per verified success divides all recorded arm costs, including failures,
by verified successes in that arm. A missing cost or no successes leaves it
unknown. Provider tokens and subscription capacity are unavailable here.
Timing is opt-in so untimed output can be compared byte for byte. Measured
latency includes the adapter, any local file work and the held-out check.

## Local observations

A December 13 development run on Node 24.13.0 observed all 180 pairs, with
three identical outcomes per task. Counts below refer to distinct tasks.
All eight descriptive 95% intervals included zero.

| Comparison | Tasks | Families | Control passed | Treatment passed | Helped | Harmed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Checklist | 10 | 4 | 2 | 10 | 8 | 0 |
| Exploration | 10 | 5 | 2 | 10 | 8 | 0 |
| Role tools | 10 | 2 | 1 | 9 | 9 | 1 |
| Handoff | 5 | 2 | 0 | 5 | 5 | 0 |
| History | 5 | 2 | 0 | 5 | 5 | 0 |
| Review | 10 | 10 | 3 | 8 | 5 | 0 |
| Competition | 5 | 5 | 1 | 4 | 3 | 0 |
| Shadow routing | 5 | 5 | 1 | 4 | 4 | 1 |

The full catalog prompted 27 blocked attempts across 30 runs, versus zero
with narrowed tools. In `restricted-test-role` the narrower catalog omitted
a required test. In `safe-product` the shadow choice returned zero for the
empty product. Both are deliberate probes of decision risk. The separate
historical replay observed 240 pairs. Its tools condition made 40 control
listings and zero treatment listings. Provider cost and cost per verified
success were unknown throughout. These results support no rollout decision.

## Supervised provider pilot

This protocol is pending live qualification. The offline command never
dispatches live work. Before starting, obtain an explicit spending and
subscription allowance. Record an absolute stop time, maximum calls,
token and charge limits, review and retry limits, the quality target
and the largest acceptable correctness loss for an efficiency gain.
Stop on insufficient remaining allowance or unverifiable usage.

1. Freeze a held-out task list, base commits, permitted tools and guidance,
   acceptance checks, scoring, repeated trials and arm order. Keep scoring
   inputs separate from worker prompts. Schedule the same tasks for Codex,
   then Claude, then Gemini where qualified. Preserve each provider's
   approved transport. Vary one strategy at a time within a deployment.
2. Keep automatic revisions, empirical allocation changes and automatic
   fallback off. Run separately supervised interruptions of an implementer
   and a reviewer in disposable checkouts. Record leases and sessions before
   and after restart. Require no duplicate dispatch, fresh review and checks,
   a deliberate retry including a provider change, and inspection of checkout
   and retained patch bytes. Keep provider changes out of single-build claims.
3. Record both arms of every assignment, including failed attempts. Pass
   each pair to [pairedReport](../../packages/cuttlefish/src/orchestration/paired-report.ts)
   with a shared `frozen` SHA-256 for that task's inputs and oracle, and
   `pilot` fields `provider`, `modelRevision`, `adapterVersion` and `budgetHash`
   (SHA-256 of the approved budget). The report rejects identity or budget
   changes. Keep unknown builds in the assignment ledger outside build
   comparisons. Use `passed: null` for unresolved observations with unknown
   outcomes. Use a null second arm for a missing treatment.
4. Supply total `durationMs`, `inputTokens`, `outputTokens`, `agentTurns`,
   `humanInterventions` and measured `cost` for each arm across implementation,
   review and retries. Missing measurements make the corresponding total
   unknown. Examine `assigned`, `unresolved`, `failed`, `unknown` and
   `resolutionRate` alongside paired differences, regressions, coverage,
   human interventions and resource totals. Preserve capacity observations
   separately. Report unpaired and unqualified assignments explicitly.

Review the uncertainty interval and individual losses before any change.
Require credible correctness improvement or measured savings within the
predeclared correctness margin. A paired report cannot change scheduling.
