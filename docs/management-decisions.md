# Management assessments

Cuttlefish can ask Cloudflare Workers AI for bounded HR and Program Manager
assessments. Each role opts in independently under **Settings → Management
assessments** or through `managementDecisions` in the active `config.yaml`.
Existing installations default to their current engine behavior.

## Start with HR shadowing

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_AUTH_TOKEN` in the gateway process
environment. Use a token scoped to Workers AI for that account. Start the
gateway with those variables available. The Settings form accepts model
selection and policy values. It has no credential field.

```yaml
managementDecisions:
  hr:
    mode: shadow
    primary:
      provider: clef
      model: "@cf/cloudflare/clef-2"
    timeoutMs: 10000
    minProbability: 0.65
    maxAttemptsPerHour: 30
  programManager:
    mode: deterministic
```

| Mode | Behavior |
| --- | --- |
| `existing` | Use the existing HR critique and Management conversations. |
| `shadow` | Keep the existing HR critique for review and attach a separate decision receipt. Applies to HR. |
| `advisory` | Use one structured assessment. An optional secondary runs once after primary failure or abstention. |
| `compare` | Ask both providers with the same snapshot. A recommendation is shown when both give the same qualified answer. |
| `deterministic` | Skip inference. HR sends the proposal to review and Management shows project state. |

Clef 2 is the default model once Clef is selected. Flash and Omni can be
selected for text and JSON assessments. Media input and automatic Flash routing
are later work. Workers AI publishes per-input-token rates. The assessment
records returned tokens and an estimated invocation cost based on the published
model rate. Actual account charges may differ. [Cloudflare decision model documentation](https://developers.cloudflare.com/workers-ai/concepts/decision-models/) and [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

The deadline covers both attempts. Sequential fallback reserves part of the
deadline for the secondary. The budget counts attempts in a rolling hour per
role in the running gateway. It resets on restart. Four provider calls can be
in flight gateway-wide. Quota errors or repeated provider failures temporarily
open the provider circuit. Attempts that time out, abstain, hit a budget, or
fail validation have distinct receipts. A probability threshold controls whether
an answer is presented as a recommendation. The threshold defaults to 0.65
and awaits calibration on labeled management cases.

## HR and Program Manager

HR submits assessment work through the existing asynchronous critique
dispatcher. The provider receives selected employee and roster metadata,
proposed before/after policy fields, and counts or flags indicating whether
supporting evidence exists. Raw YAML, persona text, rationale text, evidence
references, CLI arguments, tool-server names, and credentials stay local.
The request binds those omitted proposal materials by a local hash. The
structured critique and its receipts appear on the request and corresponding
approval card.

With structured advisory or comparison enabled, an unavailable, stale, or
unresolved critique requires the existing review gate and does not start an
autonomous verdict. A valid advisory assessment leaves deterministic change
classification and the independent dual-model verdict in control. Structured
assessments are excluded from autonomous verdict prompts. After a gateway
restart, interrupted structured HR requests use the review path without
replaying provider calls.

To request a Program Manager assessment, select a project in Team, switch to
**Management**, and select **Assess project**. The project must have a valid
session hierarchy, and the organization must already have an active
`program-manager` employee. The assessment uses compact session status,
queue state, and linked ticket metadata. It excludes conversation messages,
ticket descriptions, paths, and attachments. Project changes during assessment
mark the receipt stale. The assessment view compares the sampled input revision
and the decision policy hash with the saved receipt. Changed inputs, a changed
policy or an older receipt without a policy hash require a fresh assessment
before a recommendation is current. Coverage reports the sample size (up to
35 sessions and 35 tickets) and unavailable boards. Changes outside the sample
can be invisible if they do not affect the summary.
Management shows provider
status, recent fallback frequency, the last successful assessment, and per-attempt
usage. A deterministic-only policy shows status counts and skips provider calls.

The direct-operator API is `GET /api/management/projects/:rootSessionId/assessment`
for status and `POST` on the same path for assessment. Program Manager receipts
are stored under `management-assessment` in the existing run ledger. They are
distinct from employee turns and orchestration runs. Neither call issues
delegated authority or changes a project, ticket, employee, or allocation.

## Muse and generative work

For interactive reviews, planning, and long-form synthesis, set the role's
engine and model through its existing Org profile. Muse uses Cuttlefish's
qualified subscription transport and its existing model and permission checks.
[Cuttlefish Muse setup](engines-muse.md).

The management policy accepts Muse as primary or secondary, and reports an
`unqualified` attempt before sending any prompt. Cuttlefish's conversational
Muse host permits some native tools. The documented experimental empty
built-in tool allowlist requires verified host enforcement before Cuttlefish
can use it for automatic assessments. A Clef secondary can still serve a
Muse-first policy. The supported host version remains the one documented on
the existing engine guide. Selecting Muse creates no new grant or approval lane.
[Meta session configuration](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/types/sessionconfig/).

## Qualification and rollout

- Start by reviewing paired HR results in shadow mode. Record operator labels
  and downstream outcomes against each request ID. Measure false escalation,
  missed escalation, disagreements, latency, and usage before changing models or
  thresholds.
- Use appropriately sanitized labeled cases to compare Clef 2, Flash, the
  existing employee critique, and deterministic baselines. Live entitlement,
  probability calibration, and automatic Muse remain qualification work.
- Carry forward project event triggers, broader milestone and quality signals,
  media input, and scheduler ranking after the first assessments are evaluated.
  MatrixScheduler owns filtering and allocation. Any later task-specific score
  should enter through its existing worker score path after eligibility filtering.

Set a role to `existing` or remove its policy to roll back its assessments.
Existing review and run history remain available.
