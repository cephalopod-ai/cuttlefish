# Releasing Cuttlefish

This document is the release contract for the npm package, GitHub platform
archives, and the in-repository Homebrew formula.

## Before Creating A GitHub Release

1. Choose a new, unpublished SemVer version.
2. Set `packages/cuttlefish/package.json` to that version and update
   `CHANGELOG.md`.
3. Run the normal root validation plus the package-content gate:

   ```bash
   pnpm typecheck
   pnpm lint
   pnpm test
   pnpm build
   pnpm --filter cuttlefish-cli verify:package
   ```

4. Commit those files and create a `v<same-version>` tag on that commit. For
   example, package version `0.24.0` requires tag `v0.24.0`.
5. Publish the GitHub Release from that tag. Do not reuse a tag or package
   version: npm versions are immutable.

## Automated Order

The release workflows deliberately run in this order:

1. **Publish npm Package** validates the tag/version match, runs the project
   checks, verifies the tarball contents (including the bundled shared runtime
   contract), and publishes with npm provenance. The job reads `NPM_TOKEN` from
   the `npm-production` GitHub environment, which has no protection rules yet.
   npm plans to remove direct publishing with tokens that bypass 2FA in January
   2027, so move to a trusted publisher before relying on this step. The
   [runbook](CONTROL_PLANE_RUNBOOK.md#rel-cut-001-publish-v0239-p1) has the steps.
2. **Release Artifacts** runs only after that workflow succeeds. It builds the
   platform-specific production dependency trees and uploads the archives to
   the existing GitHub Release:

   | Asset | Runner | Format |
   |-------|--------|--------|
   | `cuttlefish-cli-<ver>-linux-x64.tar.gz` | `ubuntu-latest` | tar.gz |
   | `cuttlefish-cli-<ver>-darwin-arm64.tar.gz` | `macos-latest` | tar.gz |
   | `cuttlefish-cli-<ver>-win32-x64.zip` | `windows-2022` | zip (+ `cuttlefish.cmd` launcher) |

   Local dry-run on Windows (no GitHub upload): `.\scripts\package-windows.ps1`.
   End-user Windows install: `.\scripts\install.ps1` (see [INSTALL.md](INSTALL.md)).
3. **Bump Homebrew Formula** runs only after successful npm publication. It
   retrieves the published tarball with an HTTP failure check, calculates its
   SHA-256, and commits the formula update.

This sequence means an npm failure cannot leave a release claiming binary
archives or a Homebrew formula for a tarball that does not exist.

It can still leave the triggering GitHub Release visible without an npm
package or downstream assets. Treat that release as incomplete, correct public
install guidance immediately, and follow the recovery procedure below.

## Recovery

If a release tag does not match `packages/cuttlefish/package.json`, the npm
and artifact jobs stop before publication. Correct the version on `main`, use
a new SemVer version and tag, and publish a new GitHub Release. Do not move or
reuse the failed tag.

`v0.1.0` is such a historical failed pre-release: it did not publish
`cuttlefish-cli` or release platform archives. It must not be presented as an
installable package release.

`v0.23.7` is the current incomplete-release example: its publish job passed the
repository/package checks and provenance step, then npm rejected the publish
for missing/expired authority. npm, platform archives, and the Homebrew formula
therefore remain at `0.23.6`. Restore the npm credential or trusted-publisher
connection before choosing the immutable-version-safe recovery path; reconcile
the duplicate draft and public release only with explicit release authority.

`v0.23.8` was selected as an immutable-version-safe recovery candidate but was
never tagged or published. `v0.23.9` supersedes it and includes both that
candidate's changes and the current CLI/model compatibility refresh. Do not
publish its GitHub Release until npm authority has been restored or
independently proven; publication is the event that starts the npm and
downstream artifact/formula workflows.
