# Optional workflow exchange

Cuttlefish implements an offline TypeScript reader for a proposed exchange format with Gosling and Agent Skills. Version 1 is local to Cuttlefish. Neither peer needs to be installed. There is no daemon listener, remote lookup, dispatch action, persistent state or configuration change. A consumer opts in by calling `inspectWorkflow(envelope, localPolicy)` and can stop calling it at any time.

The [Zod definitions](../../packages/cuttlefish/src/orchestration/interop.ts) and a [portable JSON example](../../packages/cuttlefish/src/orchestration/__tests__/fixtures/workflow-v1.json) define the wire format. Use JSON data and supply local policy separately. Validate the **whole envelope** with `workflowV1.parse(value)` so cross-record links are checked. Invalid versions, unknown fields, duplicate IDs within a collection, unresolved execution links and malformed spans fail parsing. Each consumer remains responsible for bounding input bytes before JSON decoding.

## Wire format

The root requires `schemaVersion` equal to the string `"1"`, `id`, `selection` and `authority`. The arrays `sources`, `executions` and `verification` default to empty. All five records inherit the envelope version. IDs use the run contract pattern of 1–64 ASCII letters, digits, underscores or hyphens. Hashes are lowercase SHA-256 hex. Labels are 1–256 characters. All identifiers, paths, labels and references are untrusted data. Never execute or automatically open them.

| Contract | Content |
| --- | --- |
| `selectionV1` | Status `selected`, `ambiguous` or `abstained`, provenance label and up to 32 ordered instances. Selected workflows require at least one instance. Each instance has `id`, `workflow`, `target`, `bodyHash`, `requested` and up to 32 ordered mandatory `guidance` entries with `id` and `hash`. A null guidance hash records missing content. Repeated workflow names retain independent targets and approvals. |
| `authorityV1` | Required `hostCeiling` and `repositoryCeiling` effect lists. Optional `planOnly` and `readOnly` default to false. Up to 64 optional `approvals` contain `id`, `workflowId`, `instanceId`, `revision` and `effects`. Imported approvals and the optional `effective` claim are descriptive only. |
| `sourceEvidenceV1` | Up to 64 sources. Each has repository-relative slash-separated `file`, `fileHash`, revision label, inclusive positive 1-based `start` and `end`, and numeric `confidence` between 0 and 1. |
| `executionEvidenceV1` | Up to 32 executions. Each supplies `instanceId`, `runId`, `sessionId`, positive `attempt`, `provider`, nullable `model` and status `interrupted`, `failed`, `completed` or `incomplete`. Optional `diagnostics` keep up to 32 ordered checks. Keep interrupted attempts when appending a replacement provider. |
| `verificationOutcomeV1` | Up to 64 outcomes. Each supplies `executionId`, status `passed`, `failed`, `blocked` or `incomplete`, reviewer `unavailable`, `independent`, `same_family`, `unknown` or `not_required`, and optional `receiptHash` and `policyHash`. |

All evidence and outcomes require `id`, a `partial` boolean and an opaque recoverable `ref` label. Optional `limitations` contain up to 16 labels. Executions and outcomes also carry `sourceHash` and `patch` hashes. A diagnostic has an operation ID, up to 16 argument labels in `args`, `signature`, `diagnostic` text (at most 1,024 characters), ISO timestamp `at`, and `status` of `passed`, `failed` or `incomplete`. Optional details include `testId`, nullable integer `exitCode`, `file`, positive `line`, `fileHash` and `ref`. The inspector hashes argument lists, redacts recognized diagnostic secrets and uses Cuttlefish's handoff logic to summarize repeated failures within an execution. Producers must omit credentials and raw transcripts.

## Local decisions

Effect lists contain distinct values from `read`, `write`, `execute`, `network`, `provider`, `preference` and `rebuild`. The local policy takes the same ceilings, flags and approval format as authority, plus optional `sourceHashes` keyed by file and `requiredGuidance` keyed by guidance ID. Build these from independently obtained local evidence. Hash the actual primary body and guidance bytes and compare them before issuing any local approval.

`workflowRevision(instance)` hashes the UTF-8 canonical JSON of the parsed instance with recursively sorted object keys, no whitespace and original array order. The target, requested effects and shared guidance all participate. Approvals bind that revision to the envelope ID and instance ID. Missing mandatory guidance, a local guidance mismatch, ambiguity or abstention yields no effective effects. Otherwise each surviving effect must be requested, allowed by all four ceilings and included in a matching local approval. Either side may restrict the calculation to reads via plan-only or read-only mode.

The result includes the original selection and authority, ordered `instances` with computed `effective` lists and `localApprovalIds`, and evidence annotated for inspection. Source freshness is `unknown`, `matching` or `stale` based solely on local file hashes. A hash match does not prove revision identity, completeness or applicability. `appliesToExecution` compares the linked source and patch hashes. Imported verification remains `trusted: false` even for a matching claimed pass. Live execution still requires separate Cuttlefish admission, authorization and host verification.

## Reproduce locally

```sh
pnpm --filter cuttlefish-cli exec vitest run src/orchestration/__tests__/interop.test.ts
```

The [fixture tests](../../packages/cuttlefish/src/orchestration/__tests__/interop.test.ts) vary the example to exercise audit, repair and repeat audit, denied mutation, changed or missing shared guidance, stale and partial results, recurrent diagnostics, provider interruption and a completed worker with failed validation and no independent reviewer. Peers can implement equivalent offline checks against the JSON example.

## Portable acceptance cases

Copy [workflow-v1.json](../../packages/cuttlefish/src/orchestration/__tests__/fixtures/workflow-v1.json)
and [workflow-acceptance-v1.json](../../packages/cuttlefish/src/orchestration/__tests__/fixtures/workflow-acceptance-v1.json)
together. The second file specifies the input envelope, local policy and
seven independent cases. For each case start with a fresh envelope, replace
`verification` if supplied and shallowly overlay the case's `local` fields
on the default local policy. Preserve `expectedOrder` and `expectedProviders`.
Only the middle instance receives the case's `effective` list. Compare
the first source to `freshness` (default `unknown`) and the ordered
`appliesToExecution` flags to `matches` (default `[true]`). Even a matching
imported pass remains untrusted. The command above checks the Cuttlefish
reader. Gosling and Agent Skills still need independent reader results.
