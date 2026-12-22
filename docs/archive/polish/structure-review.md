# Structure Review

## Current Structure

- `packages/cuttlefish`: gateway daemon, CLI, runtime orchestration, sessions, connectors, and templates.
- `packages/web`: Vite/React dashboard.
- `docs`: operator-facing docs, plans/specs, orchestration examples, and governance/polish records.
- `governance` and `schemas`: repo governance configuration and schema surfaces.
- `scripts` and `e2e`: repo-level operational helpers and Playwright tests.
- Local/generated artifacts are expected to be ignored rather than published.

## Issues Found

- `.playwright-mcp/` contained tracked browser automation logs and page snapshots. These are local generated artifacts and add noise to the public repository.
- `packages/cuttlefish/dist/`, `packages/web/out/`, `.giles/`, local logs, audit logs, and state artifacts are present on disk but ignored or untracked as intended.

## Changes Applied

- Removed a stale `TEMPLATE_DIR` import from `packages/cuttlefish/src/cli/instances.ts`.
- Added a polish TODO ledger. Its closed items moved to `docs/TODO_HISTORY.md` on 2026-12-13, and the separate file was retired.

## Deferred Recommendations

- Consider a future, dedicated report-only pass for whether `.claude/` and `.agents/` should remain public tooling surfaces or move to a documented local-artifact model. `.fissure/` is local-only tooling and is ignored.
- Consider a future docs archival pass for old planning/spec docs if public repo noise becomes a concern.

## Public Path Risks

- No public import paths, CLI commands, package exports, HTTP routes, config keys, or database migrations changed.
