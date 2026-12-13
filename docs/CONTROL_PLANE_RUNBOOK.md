# Control-Plane Remediation Runbook

This runbook has the commands for the GitHub and npm items in
[TODO_LEDGER.md](TODO_LEDGER.md#release-and-repository-controls). Every command
under a "Fix" heading changes live settings. Run them as a repository admin.

Last reviewed 2026-12-13. The payloads were checked against GitHub's published
fields and parsed as JSON. None of them has been sent.

Suggested order: restore npm authority, protect the publishing environment,
publish `v0.23.9`, then protect `main`. Protecting `main` first would block the
Homebrew workflow, as described under RSP-CUT-001.

## State readback (2026-12-13)

| Signal | Value | Read with |
|---|---|---|
| Branch protection on `main` | none (`404`) | `gh api repos/cephalopod-ai/cuttlefish/branches/main/protection` |
| Repository rulesets | `[]` | `gh api repos/cephalopod-ai/cuttlefish/rulesets` |
| Secret scanning, push protection | `disabled` | `gh api repos/cephalopod-ai/cuttlefish --jq .security_and_analysis` |
| `npm-production` environment | no protection rules, no branch or tag policy, admins can bypass | `gh api repos/cephalopod-ai/cuttlefish/environments/npm-production` |
| CLI manifest | `0.23.9`, not tagged | `packages/cuttlefish/package.json`, `git tag` |
| npm `latest` | `0.23.6` | `npm view cuttlefish-cli version` |
| Homebrew formula | `0.23.6` | `Formula/cuttlefish.rb` |
| GitHub releases | `v0.23.7` is latest with no assets, plus a duplicate draft | `gh release list` |
| CI on `main` at `18c8c91` | all checks green | `gh api repos/cephalopod-ai/cuttlefish/commits/main/check-runs` |

---

## REL-CUT-001: publish v0.23.9 (P1)

The `v0.23.7` publish failed on npm authority. The log reported that tokens
bypassing 2FA are being restricted, followed by `E404`. The package itself
exists. `v0.23.9` supersedes `v0.23.7` and the unpublished `v0.23.8`, so do not
rerun the old workflow. See [RELEASING.md](RELEASING.md).

**Fix: move to trusted publishing.** npm's
[token documentation](https://docs.npmjs.com/about-access-tokens) says legacy
automation tokens have been removed, and direct publishing with granular tokens
that bypass 2FA will be removed in January 2027.
[Trusted publishing](https://docs.npmjs.com/trusted-publishers) uses the
workflow's identity and needs no stored npm token.

1. In the `cuttlefish-cli` package settings on npmjs.com, add a GitHub Actions
   trusted publisher: organization `cephalopod-ai`, repository `cuttlefish`,
   workflow `release-npm.yml`, environment `npm-production`. npm expires a new
   configuration that has not published within two days, so do this when the
   release is ready.
2. `release-npm.yml` already grants `id-token: write`. Confirm that the job has
   npm 11.5.1 or later, then remove `NODE_AUTH_TOKEN` from the publish step in a
   reviewed change.
3. Follow [RELEASING.md](RELEASING.md) to validate, tag and publish `v0.23.9`.
4. After that publish succeeds, disallow token publishing for the package and
   delete the `NPM_TOKEN` secret.
5. Find the duplicate `v0.23.7` draft and confirm that it is the draft before
   deleting it. Deletion cannot be undone.

   ```bash
   gh api repos/cephalopod-ai/cuttlefish/releases --jq '.[] | select(.tag_name=="v0.23.7") | {id, draft, published_at}'
   ```

   ```bash
   gh api -X DELETE repos/cephalopod-ai/cuttlefish/releases/<DRAFT_ID>
   ```

**Verify:**

```bash
npm view cuttlefish-cli version
```

```bash
gh release view v0.23.9 --json tagName,isDraft,assets
```

```bash
grep cuttlefish-cli- Formula/cuttlefish.rb
```

**Done when** npm, the tag, the manifest, the release assets, the formula and
the docs agree on one version, and the draft's disposition is recorded.

---

## RSP-CUT-002: protect the npm-production environment (P2)

`release-npm.yml` runs on a published release, so its ref is a tag. The
environment policy must allow `v*` tags. A policy that allows only `main`
rejects every release.

**Fix:**

```bash
gh api -X PUT repos/cephalopod-ai/cuttlefish/environments/npm-production --input - <<'JSON'
{
  "wait_timer": 0,
  "prevent_self_review": false,
  "reviewers": [{ "type": "User", "id": 209696398 }],
  "deployment_branch_policy": {
    "protected_branches": false,
    "custom_branch_policies": true
  }
}
JSON
```

```bash
gh api -X POST repos/cephalopod-ai/cuttlefish/environments/npm-production/deployment-branch-policies -f name='v*' -f type=tag
```

Confirm that the reviewer ID belongs to the intended person with
`gh api user/209696398 --jq .login`. With one maintainer, preventing
self-review would leave no one able to approve a release. Decide whether admins
may bypass the rule and record the choice.

**Verify:**

```bash
gh api repos/cephalopod-ai/cuttlefish/environments/npm-production --jq '{protection_rules, deployment_branch_policy, can_admins_bypass}'
```

```bash
gh api repos/cephalopod-ai/cuttlefish/environments/npm-production/deployment-branch-policies
```

**Done when** the reviewer and tag policy read back correctly, the bypass choice
is recorded, and a release has passed through the gate.

---

## RSP-CUT-001: protect `main` (P1)

Settle these three points first. Each one changes the payload.

- **Homebrew updates.** `bump-formula.yml` pushes its commit to `main` as
  `github-actions[bot]`. A pull-request rule rejects that push. Change the
  workflow to open a pull request, or grant a deliberate bypass.
- **Merge style.** `required_linear_history` rejects merge commits, and `main`
  has recent ones. Keep the rule only if branches will be squashed or rebased.
- **Reviews.** Authors cannot approve their own pull requests. With one
  maintainer, a required count of 1 blocks every change without a bypass.

**Fix:**

```bash
gh api -X POST repos/cephalopod-ai/cuttlefish/rulesets --input - <<'JSON'
{
  "name": "main-protection",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": {
    "ref_name": { "include": ["refs/heads/main"], "exclude": [] }
  },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [
          { "context": "build" },
          { "context": "typecheck" },
          { "context": "unit-tests" },
          { "context": "windows" },
          { "context": "e2e" },
          { "context": "Run Gitleaks Scan" },
          { "context": "giles" }
        ]
      }
    }
  ]
}
JSON
```

The contexts match the check names on `18c8c91`. The `giles` job passes without
evaluating any rule when the tool is missing from the runner, so it adds no
protection today.

**Emergency path:** name a bypass actor in `bypass_actors` and record who may
use it. Do not leave enforcement at `evaluate` as the normal state.

**Verify:**

```bash
gh api repos/cephalopod-ai/cuttlefish/rulesets --jq '.[] | {id, name, enforcement}'
```

```bash
gh api repos/cephalopod-ai/cuttlefish/rulesets/<ID> --jq '{conditions, rules, bypass_actors}'
```

**Done when** the readback matches the chosen policy, the emergency path is
recorded, and the Homebrew workflow has a working route.

---

## SEC-CUT-016: push protection (P2)

The Gitleaks CLI scan runs on push, pull request and schedule over the full
history, and is green. GitHub's own secret scanning and push protection are off.

**Fix:**

```bash
gh api -X PATCH repos/cephalopod-ai/cuttlefish --input - <<'JSON'
{
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}
JSON
```

**Verify:**

```bash
gh api repos/cephalopod-ai/cuttlefish --jq '.security_and_analysis | {secret_scanning, secret_scanning_push_protection}'
```

**Done when** both report `enabled`, or their absence is recorded as accepted in
[DECISION_LOG.md](DECISION_LOG.md).

---

## Closed here

`DEP-CUT-002` and `TST-CUT-004` are closed in [TODO_HISTORY.md](TODO_HISTORY.md).
Newer dependency advisories are tracked as `DEP-CUT-003`, which needs a code
change rather than a settings change.
