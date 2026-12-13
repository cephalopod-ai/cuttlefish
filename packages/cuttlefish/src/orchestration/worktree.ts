import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CUTTLEFISH_HOME, ORCH_WORKTREE_ROOT } from "../shared/paths.js";
import { safeRmSync } from "../shared/safe-delete.js";
import type { CuttlefishConfig } from "../shared/types.js";

export const WORKTREE_MARKER = ".cuttlefish-worktree.json";
// Written *beside* the (not-yet-created) worktree directory before `git worktree
// add` runs — see the two-phase marker comment in createImplementationWorktree.
export const PENDING_WORKTREE_MARKER_SUFFIX = ".cuttlefish-worktree.pending.json";
/** Sibling marker that tells every reaper to keep a worktree whose output may be unexported. */
const RETAIN_MARKER_SUFFIX = ".retain";
// Git reads the operator's configuration on every call. These options pin whatever
// would change a patch, or what counts as a change, so a personal setting cannot.
const PATCH_FORMAT_ARGS = [
  "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3",
  "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", "--submodule=short",
];
/** Apply content as exported. `apply.whitespace=fix` would otherwise rewrite it silently. */
const APPLY_ARGS = ["apply", "--whitespace=nowarn"];
const STATUS_ARGS = ["status", "--porcelain", "--untracked-files=normal"];

export const DEFAULT_MAX_WORKTREES = 8;
export const DEFAULT_REVIEW_BUNDLE_RETENTION_MS = 24 * 60 * 60 * 1_000;

export type WorktreeMode = "implementation_worktree" | "shared";
export type WorktreeDowngradeReason = "non_git_cwd";

export interface WorktreeOptions {
  root: string;
  maxWorktrees: number;
}

export interface WorktreeHandle {
  taskId: string;
  lane: string;
  path: string;
  baseCwd: string;
  gitRoot: string;
  branch: string;
  baseRevision?: string;
  createdAt: string;
}

export interface ReviewBundleHandle {
  path: string;
  patchPath: string;
  metadataPath: string;
  sourceCwd: string;
  sourceWorktreePath?: string;
  createdAt: string;
}

export type WorktreePreparation =
  | { mode: "implementation_worktree"; cwd: string; handle: WorktreeHandle }
  | { mode: "shared"; cwd: string; downgradeReason: WorktreeDowngradeReason };

export interface WorktreeCleanupResult {
  path: string;
  removed: boolean;
}

export interface ReviewBundleReapOptions {
  root?: string;
  now?: Date;
  maxAgeMs?: number;
}

/** Read the worktree root and cap from config. An invalid cap falls back to the default. */
export function resolveWorktreeOptions(config: CuttlefishConfig): WorktreeOptions {
  const configuredMax = config.orchestration?.maxWorktrees;
  return {
    root: path.resolve(config.orchestration?.worktreeRoot ?? ORCH_WORKTREE_ROOT),
    maxWorktrees: typeof configuredMax === "number" && Number.isFinite(configuredMax) && configuredMax > 0
      ? Math.floor(configuredMax)
      : DEFAULT_MAX_WORKTREES,
  };
}

/**
 * Resolve a task directory through symlinks and require it to sit inside an
 * allowed workspace root when any roots are configured.
 */
export function resolveTaskBaseCwd(cwd: string | undefined, config: CuttlefishConfig): string {
  const candidate = cwd ?? config.workspaces?.defaultCwd ?? CUTTLEFISH_HOME;
  const resolved = fs.realpathSync(candidate);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) throw new Error(`orchestration cwd is not a directory: ${candidate}`);

  const roots = config.workspaces?.roots ?? [];
  if (roots.length > 0) {
    const allowedRoots = roots.map((root) => fs.realpathSync(root));
    if (!allowedRoots.some((root) => isSameOrInside(root, resolved))) {
      throw new Error(`orchestration cwd is outside allowed workspace roots: ${candidate}`);
    }
  }
  return resolved;
}

/**
 * Create an isolated worktree on a generated branch at the current `HEAD`.
 *
 * A directory outside Git returns `shared` with a downgrade reason. The call
 * throws when the worktree cap is reached, the task and lane already have a
 * worktree, or retained output still needs reconciliation.
 */
export function createImplementationWorktree(opts: {
  taskId: string;
  lane: string;
  baseCwd: string;
  worktrees: WorktreeOptions;
  now?: () => Date;
}): WorktreePreparation {
  const gitRoot = findGitRoot(opts.baseCwd);
  if (!gitRoot) return { mode: "shared", cwd: opts.baseCwd, downgradeReason: "non_git_cwd" };

  const root = path.resolve(opts.worktrees.root);
  fs.mkdirSync(root, { recursive: true });
  // FSR-CF-011 defense-in-depth: reap any directory left behind by a daemon that
  // died mid-creation before counting toward the cap, so a marker-less orphan
  // can't silently consume a slot forever.
  sweepUnmarkedWorktreeDirs(root);
  const occupied = new Set(listManagedWorktrees(root).map(handle => handle.path));
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const dir = path.join(root, entry.name);
    if (entry.isDirectory() && GENERATED_WORKTREE_DIR_RE.test(entry.name) && fs.existsSync(retainMarkerPath(dir))) occupied.add(dir);
  }
  if (occupied.size >= opts.worktrees.maxWorktrees) {
    throw new Error(`orchestration worktree limit reached: ${occupied.size}/${opts.worktrees.maxWorktrees}`);
  }

  const lane = safeSegment(opts.lane);
  const taskId = safeSegment(opts.taskId);
  const worktreePath = path.join(root, `cuttlefish-${taskId}-${lane}`);
  assertInsideRoot(root, worktreePath);
  if (fs.existsSync(worktreePath)) throw new Error(`orchestration worktree already exists: ${worktreePath}`);
  const retainMarker = retainMarkerPath(worktreePath);
  if (fs.existsSync(retainMarker)) throw new Error(`Reconcile retained worktree evidence at ${retainMarker} before reuse`);

  const createdAt = (opts.now?.() ?? new Date()).toISOString();
  const branch = `cuttlefish/${taskId}/${lane}/${Date.now()}`;
  const handle: WorktreeHandle = {
    taskId: opts.taskId,
    lane: opts.lane,
    path: worktreePath,
    baseCwd: opts.baseCwd,
    gitRoot,
    branch,
    baseRevision: runGit(["rev-parse", "HEAD"], gitRoot).trim(),
    createdAt,
  };

  // Two-phase marker write (FSR-CF-011): a hard kill (SIGKILL/OOM/reboot) between
  // `git worktree add` and the marker write used to leave a real worktree on disk
  // with no trace of it at all — invisible to listManagedWorktrees, the reaper, and
  // the maxWorktrees cap. We can't write the final marker before the directory
  // exists (git hasn't created it yet), so instead we record intent to a *sibling*
  // pending marker in `root` first. If the daemon dies before `git worktree add`
  // ever runs, only that small sibling file is left behind (no worktree, nothing to
  // reap). If it dies after `git worktree add` succeeds but before the final marker
  // is written inside the directory, the directory itself now matches the generated
  // naming convention and is picked up by the sweep in reapOrphanedWorktrees /
  // sweepUnmarkedWorktreeDirs as a defense-in-depth backstop.
  const pendingMarkerPath = `${worktreePath}${PENDING_WORKTREE_MARKER_SUFFIX}`;
  fs.writeFileSync(pendingMarkerPath, JSON.stringify(handle, null, 2));
  try {
    runGit(["worktree", "add", "-b", branch, worktreePath, handle.baseRevision!], gitRoot);
    fs.writeFileSync(path.join(worktreePath, WORKTREE_MARKER), JSON.stringify(handle, null, 2));
    removePendingMarker(pendingMarkerPath);
    return { mode: "implementation_worktree", cwd: worktreePath, handle };
  } catch (err) {
    safeRmSync(worktreePath, { within: root, label: "orchestration worktree" });
    removePendingMarker(pendingMarkerPath);
    throw new Error(`failed to create orchestration worktree: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function removePendingMarker(pendingMarkerPath: string): void {
  try {
    fs.rmSync(pendingMarkerPath, { force: true });
  } catch {
    // Best effort — a stray pending marker with no matching directory is harmless
    // and is swept up on the next pass (see sweepUnmarkedWorktreeDirs).
  }
}

/** Readable view of {@link patchWorktree}. Lossy for non-UTF-8 files, so never store, hash or apply it. */
export function diffWorktree(handle: WorktreeHandle): string {
  return patchWorktree(handle).toString("utf8");
}

/**
 * Export everything the worker changed since the allocation base, committed or not.
 * The result is Git's exact output. Keep it as bytes wherever it is stored or applied.
 * Throws if the directory no longer resolves to its own Git worktree, so a broken
 * link cannot produce a diff of some other repository.
 */
export function patchWorktree(handle: WorktreeHandle): Buffer {
  const root = findGitRoot(handle.path, 30_000);
  if (!root || fs.realpathSync(root) !== fs.realpathSync(handle.path)) {
    throw new Error("Cannot export worktree without its original Git linkage");
  }
  return captureGitDiff(handle.path, [WORKTREE_MARKER], 30_000, handle.baseRevision);
}

/** Starting point for attributing changes in a shared workspace. */
export interface ReviewBase {
  /** Clean commit to diff against. Absent when the start could not be attributed. */
  revision?: string;
  /** Why a diff must be withheld. May be set later if another run overlaps. */
  reason?: string;
  /** Stop tracking this run. Callers must invoke it when the run settles. */
  release: () => void;
}

/** Runs currently writing to each shared Git root. Process-local by design. */
const writers = new Map<string, Set<ReviewBase>>();

/**
 * Register a run in a shared workspace and capture its clean starting commit.
 *
 * Overlap marks every active run in that Git root, including ones that started
 * clean. Only runs in this process are visible; other writers are not detected.
 */
export function beginWorkspaceReview(cwd: string | null | undefined, config: CuttlefishConfig): ReviewBase {
  const base: ReviewBase = { release: () => {} };
  if (!cwd) return base;
  try {
    const dir = resolveTaskBaseCwd(cwd, config);
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: dir, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const root = git("rev-parse", "--show-toplevel");
    const active = writers.get(root) ?? new Set<ReviewBase>();
    writers.set(root, active);
    active.add(base);
    base.release = () => {
      active.delete(base);
      if (!active.size) writers.delete(root);
    };
    if (active.size > 1) {
      for (const writer of active) writer.reason = "overlapping employee runs in shared workspace";
    } else if (git(...STATUS_ARGS)) base.reason = "pre-existing workspace changes";
    else base.revision = git("rev-parse", "HEAD");
  } catch {
    base.reason = "workspace baseline unavailable";
  }
  return base;
}

/** Full commit ID of `HEAD` in `cwd`. */
export function gitHeadRevision(cwd: string): string {
  return runGit(["rev-parse", "HEAD"], cwd, 10_000).trim();
}

/** True when Git reports staged, unstaged or untracked changes. */
export function isGitWorkspaceDirty(cwd: string): boolean {
  return runGit(STATUS_ARGS, cwd).trim().length > 0;
}

/**
 * Apply a patch to the working tree without staging or committing it.
 * The `--check` pass runs first, so a patch that does not apply changes nothing.
 */
export function applyPatchToGitWorkspace(cwd: string, patch: Buffer): void {
  // git apply from a subdirectory silently skips edits outside that prefix.
  // Compare the paths Git would actually consume before allowing any writes.
  const root = runGit(["rev-parse", "--show-toplevel"], cwd, 10_000).trim();
  if (fs.realpathSync(cwd) !== fs.realpathSync(root)) {
    const paths = (dir: string) => execFileSync("git", [...APPLY_ARGS, "--numstat", "-z"], {
      cwd: dir, input: patch, timeout: 10_000, stdio: ["pipe", "pipe", "pipe"],
    });
    if (!paths(root).equals(paths(cwd))) throw new Error("Patch includes changes outside the target directory");
  }
  execFileSync("git", [...APPLY_ARGS, "--check"], {
    cwd,
    input: patch,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  execFileSync("git", APPLY_ARGS, {
    cwd,
    input: patch,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** {@link patchWorktree} for a managed worktree found by task and lane. Throws if none exists. */
export function patchWorktreeByTaskLane(root: string, taskId: string, lane: string): Buffer {
  return patchWorktree(requireManagedWorktree(root, taskId, lane));
}

/** Record the retention decision before a worker produces anything. Its own
 * git clean may remove the in-tree marker, and the daemon may stop mid-export. */
export function retainWorktreeOutput(handle: WorktreeHandle, runId: string): void {
  fs.writeFileSync(retainMarkerPath(handle.path), runId, { flag: "wx" });
}

/** Drop the retention marker. Call this only after the output is stored elsewhere or discarded on purpose. */
export function releaseWorktreeOutput(handle: WorktreeHandle): void {
  fs.rmSync(retainMarkerPath(handle.path), { force: true });
}

function retainMarkerPath(worktreePath: string): string {
  return `${worktreePath}${RETAIN_MARKER_SUFFIX}`;
}

/**
 * Remove a worktree and its generated branch, discarding any unexported output.
 * `removed` is false only when the directory was already gone. The retention marker
 * is left for the caller to release.
 */
export function cleanupWorktree(handle: WorktreeHandle): WorktreeCleanupResult {
  if (!fs.existsSync(handle.path)) return { path: handle.path, removed: false };
  makeWritable(handle.path);
  // AR-03: the marker lives inside an agent-writable worktree, so its self-reported
  // `gitRoot`/`branch` are untrusted. Derive the owning repository and the branch
  // from the worktree's *real* git linkage instead — a tampered marker must never
  // be able to aim `git worktree remove` / `git branch -D` at another repository or
  // an arbitrary branch (e.g. `main`).
  const gitRoot = resolveWorktreeGitRoot(handle.path);
  // Read the branch from the worktree's own HEAD *before* removing it.
  const branch = gitRoot ? resolveWorktreeBranch(handle.path) : null;
  if (!gitRoot) {
    // No resolvable owning repo (broken linkage / never a worktree) — remove the
    // directory contained to itself; never fall back to the marker's gitRoot.
    safeRmSync(handle.path, { label: "orchestration worktree" });
    return { path: handle.path, removed: true };
  }
  try {
    runGit(["worktree", "remove", "--force", "--", handle.path], gitRoot);
  } catch {
    safeRmSync(handle.path, { label: "orchestration worktree" });
  }
  // Only delete a branch that matches the strict generated-name pattern, and pass
  // `--` so a crafted value can never be parsed as a git option. A branch named
  // `main`/`master`/etc. simply does not match and is left untouched.
  if (branch && isGeneratedWorktreeBranch(branch)) {
    try {
      runGit(["branch", "-D", "--", branch], gitRoot);
    } catch {
      // The branch may already be gone or may not have been created.
    }
  }
  return { path: handle.path, removed: true };
}

/** Explicit operator cleanup by task and lane. Also releases the retention marker. */
export function cleanupWorktreeByTaskLane(root: string, taskId: string, lane: string): WorktreeCleanupResult {
  const worktreePath = worktreePathForTaskLane(root, taskId, lane);
  if (!fs.existsSync(worktreePath)) return { path: worktreePath, removed: false };
  const handle = readManagedWorktree(worktreePath);
  const result = cleanupWorktree(handle);
  if (result.removed) releaseWorktreeOutput(handle);
  return result;
}

/**
 * Write a reviewer-only directory holding `patch.diff` and `metadata.json`.
 * A `frozenPatch` wins over a live diff, so the reviewer sees what was exported.
 */
export function createReviewBundle(opts: {
  taskId: string;
  role: string;
  workerId: string;
  sourceCwd: string;
  sourceWorktree?: WorktreeHandle;
  frozenPatch?: Buffer;
  reviewBase?: ReviewBase;
  now?: () => Date;
}): ReviewBundleHandle {
  const bundleRoot = reviewBundleRoot();
  fs.mkdirSync(bundleRoot, { recursive: true });
  const bundlePath = fs.mkdtempSync(path.join(bundleRoot, `review-${safeSegment(opts.taskId)}-${safeSegment(opts.role)}-`));
  const createdAt = (opts.now?.() ?? new Date()).toISOString();
  const patchPath = path.join(bundlePath, "patch.diff");
  const metadataPath = path.join(bundlePath, "metadata.json");
  const patch = opts.frozenPatch ?? (opts.sourceWorktree
    ? patchWorktree(opts.sourceWorktree)
    : patchGitWorkspace(opts.sourceCwd));
  fs.writeFileSync(patchPath, patch);
  fs.writeFileSync(metadataPath, JSON.stringify({
    taskId: opts.taskId,
    role: opts.role,
    workerId: opts.workerId,
    createdAt,
    sourceCwd: opts.sourceCwd,
    sourceWorktreePath: opts.sourceWorktree?.path ?? null,
    baseRevision: opts.sourceWorktree?.baseRevision ?? opts.reviewBase?.revision ?? null,
    omittedReason: opts.reviewBase?.reason ?? null,
    exclusions: ["ignored files", "worktree marker", "uncommitted submodule contents"],
  }, null, 2));
  return {
    path: bundlePath,
    patchPath,
    metadataPath,
    sourceCwd: opts.sourceCwd,
    sourceWorktreePath: opts.sourceWorktree?.path,
    createdAt,
  };
}

/** Delete one review bundle. */
export function cleanupReviewBundle(handle: ReviewBundleHandle): void {
  // Contain against the bundle's own parent (always the root it was created or
  // reaped from) so a custom reap root still cleans up while catastrophic and
  // symlinked targets are still rejected.
  safeRmSync(handle.path, { within: path.dirname(path.resolve(handle.path)), label: "review bundle" });
}

/** Delete bundles older than the retention window. Bundles with unreadable metadata are kept. */
export function reapExpiredReviewBundles(opts: ReviewBundleReapOptions = {}): ReviewBundleHandle[] {
  const root = path.resolve(opts.root ?? reviewBundleRoot());
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const nowMs = (opts.now ?? new Date()).getTime();
  const maxAgeMs = typeof opts.maxAgeMs === "number" && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0
    ? opts.maxAgeMs
    : DEFAULT_REVIEW_BUNDLE_RETENTION_MS;
  const removed: ReviewBundleHandle[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("review-")) continue;
    const bundlePath = path.join(root, entry.name);
    const handle = readReviewBundle(bundlePath);
    if (!handle) continue;
    const createdAtMs = Date.parse(handle.createdAt);
    if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs < maxAgeMs) continue;
    cleanupReviewBundle(handle);
    removed.push(handle);
  }
  return removed;
}

/** Remove worktrees that belong to no active task. Retained output is always skipped. */
export function reapOrphanedWorktrees(root: string, activeTaskIds: Set<string>): WorktreeHandle[] {
  const removed: WorktreeHandle[] = [];
  for (const handle of listManagedWorktrees(root)) {
    if (activeTaskIds.has(handle.taskId) || fs.existsSync(retainMarkerPath(handle.path))) continue;
    cleanupWorktree(handle);
    removed.push(handle);
  }
  // FSR-CF-011 defense-in-depth backstop: also sweep directories that match the
  // generated worktree naming convention but never got (or lost) a valid marker.
  removed.push(...sweepUnmarkedWorktreeDirs(root));
  return removed;
}

// Directories created by createImplementationWorktree are always named
// `cuttlefish-<taskId>-<lane>` with safeSegment'd parts (same charset as the
// generated branch name below). Matching this shape is only ever a *filter* for
// candidates to inspect — sweepUnmarkedWorktreeDirs still confirms real git
// linkage before removing anything, exactly like cleanupWorktree does for marked
// worktrees.
const GENERATED_WORKTREE_DIR_RE = /^cuttlefish-[A-Za-z0-9._-]+$/;

/**
 * Defense-in-depth backstop for FSR-CF-011: find directories under `root` that
 * look like managed worktrees (by name) but have no valid `WORKTREE_MARKER` —
 * e.g. because the daemon was killed between `git worktree add` and the marker
 * write. A directory is only ever removed after its *real* git linkage
 * (`--git-common-dir`) confirms it is genuinely a git worktree; name matching
 * alone never triggers deletion. Also clears out stray pending markers
 * (see PENDING_WORKTREE_MARKER_SUFFIX) that no longer have a matching directory.
 */
function sweepUnmarkedWorktreeDirs(root: string): WorktreeHandle[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirNames = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const markedDirNames = new Set(listManagedWorktrees(root).map((handle) => path.basename(handle.path)));

  const removed: WorktreeHandle[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (markedDirNames.has(entry.name) || !GENERATED_WORKTREE_DIR_RE.test(entry.name)) continue;
      if (fs.existsSync(retainMarkerPath(path.join(root, entry.name)))) continue;
      const handle = reapUnmarkedWorktreeDir(path.join(root, entry.name));
      if (handle) removed.push(handle);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(PENDING_WORKTREE_MARKER_SUFFIX)) {
      const dirName = entry.name.slice(0, -PENDING_WORKTREE_MARKER_SUFFIX.length);
      if (!dirNames.has(dirName)) removePendingMarker(path.join(root, entry.name));
    }
  }
  return removed;
}

function reapUnmarkedWorktreeDir(worktreePath: string): WorktreeHandle | null {
  // No marker to trust or distrust here — confirm the same way cleanupWorktree
  // does, from the worktree's real git linkage, before touching anything. If it
  // doesn't resolve as an actual worktree (mid pending-creation, or unrelated
  // clutter that happens to match the naming convention), leave it alone.
  const gitRoot = resolveWorktreeGitRoot(worktreePath);
  if (!gitRoot) return null;
  makeWritable(worktreePath);
  const branch = resolveWorktreeBranch(worktreePath);
  let createdAt: string;
  try {
    createdAt = fs.statSync(worktreePath).birthtime.toISOString();
  } catch {
    createdAt = new Date(0).toISOString();
  }
  try {
    runGit(["worktree", "remove", "--force", "--", worktreePath], gitRoot);
  } catch {
    safeRmSync(worktreePath, { label: "orchestration worktree" });
  }
  // Same strict-name + real-linkage guard as cleanupWorktree: only ever delete a
  // branch matching the generated shape, from the repo git itself resolved.
  if (branch && isGeneratedWorktreeBranch(branch)) {
    try {
      runGit(["branch", "-D", "--", branch], gitRoot);
    } catch {
      // The branch may already be gone or may not have been created.
    }
  }
  const [taskId, lane] = splitGeneratedWorktreeDirName(path.basename(worktreePath));
  return { taskId, lane, path: worktreePath, baseCwd: gitRoot, gitRoot, branch: branch ?? "", createdAt };
}

// Best-effort split of `cuttlefish-<taskId>-<lane>` back into its parts for
// reporting purposes only (taskId/lane may themselves contain hyphens, so this
// is not guaranteed to exactly recover the original segments — it is never used
// for anything security-sensitive, unlike the git-linkage checks above).
function splitGeneratedWorktreeDirName(dirName: string): [taskId: string, lane: string] {
  const rest = dirName.slice("cuttlefish-".length);
  const idx = rest.lastIndexOf("-");
  if (idx <= 0) return [rest || "unknown", "unknown"];
  return [rest.slice(0, idx), rest.slice(idx + 1)];
}

function reviewBundleRoot(): string {
  return path.join(CUTTLEFISH_HOME, "tmp", "orchestration-review");
}

function readReviewBundle(bundlePath: string): ReviewBundleHandle | null {
  const metadataPath = path.join(bundlePath, "metadata.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Partial<{
      createdAt: unknown;
      sourceCwd: unknown;
      sourceWorktreePath: unknown;
    }>;
    if (typeof parsed.createdAt !== "string" || typeof parsed.sourceCwd !== "string") return null;
    return {
      path: bundlePath,
      patchPath: path.join(bundlePath, "patch.diff"),
      metadataPath,
      sourceCwd: parsed.sourceCwd,
      sourceWorktreePath: typeof parsed.sourceWorktreePath === "string" ? parsed.sourceWorktreePath : undefined,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

/** List worktrees under `root` that have a valid marker. Invalid markers are skipped. */
export function listManagedWorktrees(root: string): WorktreeHandle[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const worktreePath = path.join(root, entry.name);
      const markerPath = path.join(worktreePath, WORKTREE_MARKER);
      if (!fs.existsSync(markerPath)) return [];
      try {
        return [parseWorktreeMarker(fs.readFileSync(markerPath, "utf-8"), worktreePath)];
      } catch {
        return [];
      }
    });
}

/** Path that {@link createImplementationWorktree} uses for a task and lane. */
export function worktreePathForTaskLane(root: string, taskId: string, lane: string): string {
  const resolvedRoot = path.resolve(root);
  const worktreePath = path.join(resolvedRoot, `cuttlefish-${safeSegment(taskId)}-${safeSegment(lane)}`);
  assertInsideRoot(resolvedRoot, worktreePath);
  return worktreePath;
}

function requireManagedWorktree(root: string, taskId: string, lane: string): WorktreeHandle {
  const worktreePath = worktreePathForTaskLane(root, taskId, lane);
  if (!fs.existsSync(worktreePath)) throw new Error(`orchestration worktree not found: ${worktreePath}`);
  return readManagedWorktree(worktreePath);
}

function readManagedWorktree(worktreePath: string): WorktreeHandle {
  const markerPath = path.join(worktreePath, WORKTREE_MARKER);
  if (!fs.existsSync(markerPath)) throw new Error(`not a managed orchestration worktree: ${worktreePath}`);
  return parseWorktreeMarker(fs.readFileSync(markerPath, "utf-8"), worktreePath);
}

function parseWorktreeMarker(raw: string, fallbackPath: string): WorktreeHandle {
  const parsed = JSON.parse(raw) as Partial<WorktreeHandle>;
  if (!parsed.taskId || !parsed.lane || !parsed.path || !parsed.baseCwd || !parsed.gitRoot || !parsed.branch || !parsed.createdAt) {
    throw new Error(`invalid orchestration worktree marker: ${fallbackPath}`);
  }
  return {
    taskId: parsed.taskId,
    lane: parsed.lane,
    // The worktree's path is authoritatively where its marker lives (a validated
    // child of the managed root), never the marker's self-reported `path` — a
    // tampered marker must not be able to point cleanup/git at an arbitrary dir.
    path: fallbackPath,
    baseCwd: parsed.baseCwd,
    gitRoot: parsed.gitRoot,
    branch: parsed.branch,
    baseRevision: parsed.baseRevision && /^[0-9a-f]{40,64}$/.test(parsed.baseRevision) ? parsed.baseRevision : undefined,
    createdAt: parsed.createdAt,
  };
}

// A managed worktree branch is always generated as
// `cuttlefish/<taskId>/<lane>/<timestamp>` with safeSegment'd parts. Recovery only
// ever deletes a branch matching this shape, so it can never remove a real branch
// even if asked to (AR-03).
const GENERATED_WORKTREE_BRANCH_RE = /^cuttlefish\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/\d+$/;

function isGeneratedWorktreeBranch(branch: string): boolean {
  return GENERATED_WORKTREE_BRANCH_RE.test(branch);
}

/**
 * The main repository that owns a linked worktree, derived from the worktree's
 * real git linkage (`--git-common-dir`), never from the agent-writable marker.
 * Returns null when the path is not a resolvable git worktree.
 */
function resolveWorktreeGitRoot(worktreePath: string): string | null {
  try {
    const commonDir = runGit(["rev-parse", "--git-common-dir"], worktreePath).trim();
    if (!commonDir) return null;
    const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(worktreePath, commonDir);
    return path.basename(absCommon) === ".git" ? path.dirname(absCommon) : absCommon;
  } catch {
    return null;
  }
}

/**
 * The branch checked out in a worktree, read from its real HEAD (never the
 * marker). Returns null for a detached HEAD or when git cannot be queried.
 */
function resolveWorktreeBranch(worktreePath: string): string | null {
  try {
    const ref = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], worktreePath).trim();
    return ref || null;
  } catch {
    return null;
  }
}

function findGitRoot(cwd: string, timeoutMs?: number): string | null {
  try {
    return runGit(["rev-parse", "--show-toplevel"], cwd, timeoutMs).trim();
  } catch {
    return null;
  }
}

function runGit(args: string[], cwd: string, timeoutMs?: number): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  });
}

function safeSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!safe) throw new Error(`invalid orchestration worktree path segment: ${value}`);
  return safe.slice(0, 80);
}

function assertInsideRoot(root: string, candidate: string): void {
  if (!isSameOrInside(root, candidate)) throw new Error(`orchestration worktree path escapes root: ${candidate}`);
}

function isSameOrInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function makeWritable(target: string): void {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  fs.chmodSync(target, stat.mode | 0o700);
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(target)) {
    makeWritable(path.join(target, entry));
  }
}

/** Use a disposable Git index. Do not stage or reset the operator's files.
 * Diff against the allocation base even if a worker committed during its turn. */
export function patchGitWorkspace(cwd: string, excluded: string[] = [], timeoutMs = 30_000, base = "HEAD"): Buffer {
  if (!findGitRoot(cwd, timeoutMs)) return Buffer.alloc(0);
  return captureGitDiff(cwd, excluded, timeoutMs, base);
}

/** Readable view of {@link patchGitWorkspace}, for prompts. Never store, hash or apply it. */
export function diffGitWorkspace(...args: Parameters<typeof patchGitWorkspace>): string {
  return patchGitWorkspace(...args).toString("utf8");
}

/**
 * Git copies text into a patch without converting it, so a patch can hold any
 * encoding. Decoding it here would replace bytes that the file needs (WT-ENC-001).
 */
function captureGitDiff(cwd: string, excluded: string[], timeoutMs: number, base = "HEAD"): Buffer {
  if (base !== "HEAD" && !/^[0-9a-f]{40,64}$/.test(base)) throw new Error("Invalid worktree base revision");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-index-"));
  // GIT_DIFF_OPTS overrides even explicit options, so it must not reach Git.
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, "index"), GIT_DIFF_OPTS: undefined };
  const git = (args: string[]) => execFileSync("git", args, {
    cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    git(["read-tree", "HEAD"]);
    const paths = ["--", ".", ...excluded.map(file => `:(exclude,literal)${file}`)];
    git(["add", "--intent-to-add", ...paths]);
    return git(["diff", ...PATCH_FORMAT_ARGS, base, ...paths]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
