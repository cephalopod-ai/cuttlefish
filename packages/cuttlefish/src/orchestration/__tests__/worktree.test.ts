import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyPatchToGitWorkspace,
  beginWorkspaceReview,
  cleanupReviewBundle,
  cleanupWorktree,
  cleanupWorktreeByTaskLane,
  retainWorktreeOutput,
  createReviewBundle,
  createImplementationWorktree,
  diffGitWorkspace,
  diffWorktree,
  isGitWorkspaceDirty,
  listManagedWorktrees,
  patchGitWorkspace,
  patchWorktree,
  PENDING_WORKTREE_MARKER_SUFFIX,
  reapExpiredReviewBundles,
  reapOrphanedWorktrees,
} from "../worktree.js";
import { OrchestrationRuntime } from "../runtime.js";
import type { CuttlefishConfig } from "../../shared/types.js";
import type { OrchestrationConfig } from "../types.js";
import { withTempCuttlefishHome } from "../../test-utils/cuttlefish-home.js";

let tmpDir: string;
let repoDir: string;
let worktreeRoot: string;

withTempCuttlefishHome("cuttlefish-worktree-home-");

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuttlefish-worktree-"));
  repoDir = path.join(tmpDir, "repo");
  worktreeRoot = path.join(tmpDir, "worktrees");
  initGitRepo(repoDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("orchestration worktrees", () => {
  it("refuses export when an isolated check-out loses its Git linkage", () => {
    const prepared = createImplementationWorktree({ taskId: "unlinked", lane: "one", baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 } });
    if (prepared.mode !== "implementation_worktree") throw new Error("Expected isolated worktree");
    fs.writeFileSync(path.join(prepared.cwd, "unsaved.txt"), "only copy");
    fs.renameSync(path.join(prepared.cwd, ".git"), path.join(prepared.cwd, "git-backup"));
    expect(() => diffWorktree(prepared.handle)).toThrow(/worktree/i);
  });

  it("protects a retained result when the in-tree marker disappeared, including the pre-create sweep", () => {
    const prepared = createImplementationWorktree({ taskId: "retained", lane: "one", baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 } });
    fs.writeFileSync(prepared.cwd + ".retain", "run");
    fs.unlinkSync(path.join(prepared.cwd, ".cuttlefish-worktree.json"));
    expect(reapOrphanedWorktrees(worktreeRoot, new Set())).toEqual([]);
    expect(() => createImplementationWorktree({ taskId: "other", lane: "one", baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 1 } })).toThrow(/limit/);
    expect(fs.existsSync(prepared.cwd)).toBe(true);
  });

  it("releases retained capacity after explicit lane cleanup", () => {
    const options = { taskId: "retain", lane: "one", baseCwd: repoDir, worktrees: { root: worktreeRoot, maxWorktrees: 1 } };
    const prepared = createImplementationWorktree(options);
    if (prepared.mode !== "implementation_worktree") throw new Error("Expected isolated worktree");
    retainWorktreeOutput(prepared.handle, "run");
    expect(reapOrphanedWorktrees(worktreeRoot, new Set())).toEqual([]);
    expect(cleanupWorktreeByTaskLane(worktreeRoot, "retain", "one").removed).toBe(true);
    expect(fs.existsSync(prepared.cwd + ".retain")).toBe(false);
    expect(createImplementationWorktree(options).mode).toBe("implementation_worktree");
  });

  it("refuses partial application when Git would silently skip a path outside the target subdirectory", () => {
    const nested = path.join(repoDir, "sub");
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, "inside.txt"), "inside");
    fs.writeFileSync(path.join(repoDir, "outside.txt"), "outside");
    const patch = patchGitWorkspace(repoDir);
    fs.unlinkSync(path.join(nested, "inside.txt"));
    fs.unlinkSync(path.join(repoDir, "outside.txt"));
    expect(() => applyPatchToGitWorkspace(nested, patch)).toThrow(/outside/);
    expect(fs.existsSync(path.join(nested, "inside.txt"))).toBe(false);
    applyPatchToGitWorkspace(repoDir, patch);
    expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("outside");
  });

  it.each(["new", "edited"])("keeps %s non-UTF-8 text byte for byte through export, review bundle and apply", (kind) => {
    // "café" and "naïve" in ISO-8859-1. Git treats this as text, not binary.
    const before = Buffer.from("caf\xe9\n", "latin1");
    const after = Buffer.from("caf\xe9\nna\xefve\n", "latin1");
    if (kind === "edited") {
      fs.writeFileSync(path.join(repoDir, "legacy.txt"), before);
      git(["add", "legacy.txt"], repoDir);
      git(["commit", "-m", "legacy"], repoDir);
    }
    const prepared = createImplementationWorktree({ taskId: "legacy", lane: "one", baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 } });
    if (prepared.mode !== "implementation_worktree") throw new Error("Expected isolated worktree");
    fs.writeFileSync(path.join(prepared.cwd, "legacy.txt"), after);

    const patch = patchWorktree(prepared.handle);
    const bundle = createReviewBundle({ taskId: "legacy", role: "reviewer", workerId: "w",
      sourceCwd: prepared.cwd, sourceWorktree: prepared.handle });
    expect(fs.readFileSync(bundle.patchPath).equals(patch)).toBe(true);
    cleanupReviewBundle(bundle);

    applyPatchToGitWorkspace(repoDir, patch);
    expect(fs.readFileSync(path.join(repoDir, "legacy.txt"))).toEqual(after);
  });

  it.each([
    "diff.noprefix=true",
    "diff.mnemonicPrefix=true",
    "diff.srcPrefix=old/",
    "diff.dstPrefix=new/",
    "diff.context=0",
    "diff.interHunkContext=5",
    "diff.relative=true",
    "diff.renames=copies",
    "diff.suppressBlankEmpty=true",
    "diff.submodule=log",
    "diff.wsErrorHighlight=all",
    "diff.external=false",
    "color.ui=always",
    "color.diff=always",
    "core.quotePath=false",
    "apply.whitespace=fix",
    "apply.whitespace=error-all",
    "apply.ignoreWhitespace=change",
  ])("exports and applies the same files when Git is configured with %s", (setting) => {
    const read = (dir: string) => ["src/long.txt", "src/café.txt", "moved.txt"].map(file => fs.readFileSync(path.join(dir, file), "utf8"));
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    fs.mkdirSync(path.join(repoDir, "src"));
    fs.writeFileSync(path.join(repoDir, "src", "long.txt"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(repoDir, "original.txt"), lines.join("\n") + "\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "base"], repoDir);
    const [key, value] = setting.split("=");
    git(["config", key, value], repoDir);
    const prepared = createImplementationWorktree({ taskId: "configured", lane: "one", baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 } });
    if (prepared.mode !== "implementation_worktree") throw new Error("Expected isolated worktree");
    // Trailing spaces and a blank line are content. They must survive whitespace settings.
    lines.splice(5, 1, "changed   ", "", "\tindented \t");
    fs.writeFileSync(path.join(prepared.cwd, "src", "long.txt"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(prepared.cwd, "src", "café.txt"), "new  \n\n\n");
    fs.renameSync(path.join(prepared.cwd, "original.txt"), path.join(prepared.cwd, "moved.txt"));

    // Reports and telemetry parse this header, so the prefixes matter beyond apply.
    expect(diffWorktree(prepared.handle)).toContain("diff --git a/src/long.txt b/src/long.txt\n");
    applyPatchToGitWorkspace(repoDir, patchWorktree(prepared.handle));

    expect(read(repoDir)).toEqual(read(prepared.cwd));
    expect(fs.existsSync(path.join(repoDir, "original.txt"))).toBe(false);
  });

  it("ignores GIT_DIFF_OPTS, which Git applies after command-line options", () => {
    fs.writeFileSync(path.join(repoDir, "README.md"), "base\nkeep 1\nkeep 2\nkeep 3\n");
    git(["commit", "-am", "context"], repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "base\nkeep 1\nchanged\nkeep 3\n");
    vi.stubEnv("GIT_DIFF_OPTS", "--unified=0");
    try {
      expect(diffGitWorkspace(repoDir)).toContain(" keep 1\n-keep 2\n+changed\n keep 3\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sees untracked files when Git is configured to hide them", () => {
    git(["config", "status.showUntrackedFiles", "no"], repoDir);
    fs.writeFileSync(path.join(repoDir, "operator-notes.txt"), "not the worker's change\n");
    expect(isGitWorkspaceDirty(repoDir)).toBe(true);
    const base = beginWorkspaceReview(repoDir, {} as CuttlefishConfig);
    expect(base).toMatchObject({ reason: "pre-existing workspace changes" });
    expect(base.revision).toBeUndefined();
    base.release();
  });

  it("creates, diffs, and cleans up a managed implementation worktree", () => {
    const prepared = createImplementationWorktree({
      taskId: "task-one",
      lane: "seniorImplementer",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
      now: () => new Date("2026-06-23T12:00:00.000Z"),
    });

    expect(prepared.mode).toBe("implementation_worktree");
    if (prepared.mode !== "implementation_worktree") return;
    expect(fs.existsSync(path.join(prepared.cwd, ".cuttlefish-worktree.json"))).toBe(true);
    fs.writeFileSync(path.join(prepared.cwd, "feature.txt"), "hello\n");

    expect(diffWorktree(prepared.handle)).toContain("feature.txt");
    expect(diffWorktree(prepared.handle)).toContain("+hello");
    expect(git(["status", "--porcelain"], prepared.cwd)).toContain("?? feature.txt");
    git(["add", "feature.txt"], prepared.cwd);
    git(["commit", "-m", "implementation"], prepared.cwd);
    expect(diffWorktree(prepared.handle)).toContain("+hello");
    expect(listManagedWorktrees(worktreeRoot).map((item) => item.taskId)).toEqual(["task-one"]);
    expect(cleanupWorktree(prepared.handle)).toMatchObject({ removed: true });
    expect(fs.existsSync(prepared.cwd)).toBe(false);
  });

  it("diffGitWorkspace returns the same diff whether or not a timeoutMs bound is supplied", () => {
    fs.writeFileSync(path.join(repoDir, "changed.txt"), "hello\n");

    const unbounded = diffGitWorkspace(repoDir);
    const bounded = diffGitWorkspace(repoDir, [], 10_000);

    expect(unbounded).toContain("changed.txt");
    expect(bounded).toBe(unbounded); // a generous timeout doesn't change the result
  });

  it("downgrades non-git cwd to shared cwd without creating a worktree", () => {
    const nonGit = path.join(tmpDir, "non-git");
    fs.mkdirSync(nonGit);

    const prepared = createImplementationWorktree({
      taskId: "task-non-git",
      lane: "seniorImplementer",
      baseCwd: nonGit,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });

    expect(prepared).toEqual({ mode: "shared", cwd: nonGit, downgradeReason: "non_git_cwd" });
    expect(listManagedWorktrees(worktreeRoot)).toEqual([]);
  });

  it("enforces max worktree count before creating another lane", () => {
    const first = createImplementationWorktree({
      taskId: "task-one",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 1 },
    });
    expect(first.mode).toBe("implementation_worktree");

    expect(() => createImplementationWorktree({
      taskId: "task-two",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 1 },
    })).toThrow("worktree limit reached");
  });

  it("reaps only managed worktrees whose task has no active lease", () => {
    const active = createImplementationWorktree({
      taskId: "task-active",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    const orphan = createImplementationWorktree({
      taskId: "task-orphan",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(active.mode).toBe("implementation_worktree");
    expect(orphan.mode).toBe("implementation_worktree");
    if (active.mode !== "implementation_worktree" || orphan.mode !== "implementation_worktree") return;

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set(["task-active"]));

    expect(removed.map((item) => item.taskId)).toEqual(["task-orphan"]);
    expect(fs.existsSync(active.cwd)).toBe(true);
    expect(fs.existsSync(orphan.cwd)).toBe(false);
  });

  it("ignores a tampered worktree marker when recovering (AR-03)", () => {
    const prepared = createImplementationWorktree({
      taskId: "task-evil",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(prepared.mode).toBe("implementation_worktree");
    if (prepared.mode !== "implementation_worktree") return;

    // A second repository the agent must never be able to touch.
    const otherRepo = path.join(tmpDir, "other-repo");
    initGitRepo(otherRepo);
    git(["branch", "precious"], otherRepo);
    expect(listBranches(otherRepo)).toContain("precious");

    // The agent overwrites the in-worktree marker to aim recovery at
    // otherRepo/precious (deleting a branch elsewhere).
    const markerPath = path.join(prepared.cwd, ".cuttlefish-worktree.json");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
    marker.gitRoot = otherRepo;
    marker.branch = "precious";
    fs.writeFileSync(markerPath, JSON.stringify(marker));

    const realBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], prepared.cwd).trim();

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set());
    expect(removed.map((h) => h.taskId)).toContain("task-evil");

    // The other repo and its branch are untouched — the marker values were ignored.
    expect(fs.existsSync(otherRepo)).toBe(true);
    expect(listBranches(otherRepo)).toContain("precious");
    // The worktree's own generated branch was removed from its real owning repo.
    expect(listBranches(repoDir)).not.toContain(realBranch);
    expect(fs.existsSync(prepared.cwd)).toBe(false);
  });

  it("cleans up the pending marker after a successful two-phase worktree creation (FSR-CF-011)", () => {
    const prepared = createImplementationWorktree({
      taskId: "task-pending-ok",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(prepared.mode).toBe("implementation_worktree");
    if (prepared.mode !== "implementation_worktree") return;

    // The real marker round-trips normally...
    expect(fs.existsSync(path.join(prepared.cwd, ".cuttlefish-worktree.json"))).toBe(true);
    expect(listManagedWorktrees(worktreeRoot).map((item) => item.taskId)).toEqual(["task-pending-ok"]);
    // ...and the transient pending marker written before `git worktree add` is
    // gone once creation succeeds.
    expect(fs.existsSync(`${prepared.cwd}${PENDING_WORKTREE_MARKER_SUFFIX}`)).toBe(false);

    cleanupWorktree(prepared.handle);
  });

  it("reaps a worktree directory that was created but never got its marker, as if the daemon died between `git worktree add` and the marker write (FSR-CF-011)", () => {
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const worktreePath = path.join(worktreeRoot, "cuttlefish-task-crashed-implementation");
    git(["worktree", "add", "-b", "cuttlefish/task-crashed/implementation/123", worktreePath, "HEAD"], repoDir);

    // A real worktree exists on disk, but no marker was ever written for it —
    // it is invisible to listManagedWorktrees.
    expect(fs.existsSync(path.join(worktreePath, ".cuttlefish-worktree.json"))).toBe(false);
    expect(listManagedWorktrees(worktreeRoot)).toEqual([]);

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set());

    expect(removed.map((item) => item.path)).toContain(worktreePath);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(listBranches(repoDir)).not.toContain("cuttlefish/task-crashed/implementation/123");
  });

  it("does not remove a directory that merely matches the generated naming convention but isn't a real git worktree (FSR-CF-011)", () => {
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const fakeDir = path.join(worktreeRoot, "cuttlefish-task-fake-implementation");
    fs.mkdirSync(fakeDir);
    fs.writeFileSync(path.join(fakeDir, "not-a-worktree.txt"), "hi\n");

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set());

    expect(removed).toEqual([]);
    expect(fs.existsSync(fakeDir)).toBe(true);
    expect(fs.existsSync(path.join(fakeDir, "not-a-worktree.txt"))).toBe(true);
  });

  it("does not touch a directory under the worktree root that doesn't match the generated naming convention (FSR-CF-011)", () => {
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const unrelatedDir = path.join(worktreeRoot, "not-a-cuttlefish-worktree");
    fs.mkdirSync(unrelatedDir);
    fs.writeFileSync(path.join(unrelatedDir, "keep-me.txt"), "do not touch\n");

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set());

    expect(removed).toEqual([]);
    expect(fs.existsSync(unrelatedDir)).toBe(true);
    expect(fs.existsSync(path.join(unrelatedDir, "keep-me.txt"))).toBe(true);
  });

  it("cleans up a stray pending marker left with no matching worktree directory, as if the daemon died before `git worktree add` ran (FSR-CF-011)", () => {
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const strayPending = path.join(worktreeRoot, `cuttlefish-task-stray-implementation${PENDING_WORKTREE_MARKER_SUFFIX}`);
    fs.writeFileSync(strayPending, JSON.stringify({ taskId: "task-stray" }, null, 2));

    const removed = reapOrphanedWorktrees(worktreeRoot, new Set());

    expect(removed).toEqual([]);
    expect(fs.existsSync(strayPending)).toBe(false);
  });

  it("builds a diff-only review bundle outside the implementation worktree", () => {
    const prepared = createImplementationWorktree({
      taskId: "task-review",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(prepared.mode).toBe("implementation_worktree");
    if (prepared.mode !== "implementation_worktree") return;
    fs.writeFileSync(path.join(prepared.cwd, "feature.txt"), "hello\n");

    const bundle = createReviewBundle({
      taskId: "task-review",
      role: "independentReviewer",
      workerId: "mockReviewer",
      sourceCwd: prepared.cwd,
      sourceWorktree: prepared.handle,
    });

    expect(bundle.path).not.toBe(prepared.cwd);
    expect(fs.existsSync(path.join(bundle.path, "patch.diff"))).toBe(true);
    expect(fs.existsSync(path.join(bundle.path, "metadata.json"))).toBe(true);
    expect(fs.readFileSync(path.join(bundle.path, "patch.diff"), "utf-8")).toContain("feature.txt");
    cleanupReviewBundle(bundle);
    cleanupWorktree(prepared.handle);
  });

  it("reaps only review bundles older than the grace window", () => {
    const prepared = createImplementationWorktree({
      taskId: "task-review-reap",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(prepared.mode).toBe("implementation_worktree");
    if (prepared.mode !== "implementation_worktree") return;
    const oldBundle = createReviewBundle({
      taskId: "task-review-reap-old",
      role: "independentReviewer",
      workerId: "mockReviewer",
      sourceCwd: prepared.cwd,
      sourceWorktree: prepared.handle,
      now: () => new Date("2026-06-24T00:00:00.000Z"),
    });
    const freshBundle = createReviewBundle({
      taskId: "task-review-reap-fresh",
      role: "independentReviewer",
      workerId: "mockReviewer",
      sourceCwd: prepared.cwd,
      sourceWorktree: prepared.handle,
      now: () => new Date("2026-06-25T12:00:00.000Z"),
    });

    const removed = reapExpiredReviewBundles({
      now: new Date("2026-06-25T12:00:00.001Z"),
      maxAgeMs: 24 * 60 * 60 * 1_000,
    });

    expect(removed.map((bundle) => bundle.path)).toContain(oldBundle.path);
    expect(fs.existsSync(oldBundle.path)).toBe(false);
    expect(fs.existsSync(freshBundle.path)).toBe(true);
    cleanupReviewBundle(freshBundle);
    cleanupWorktree(prepared.handle);
  });

  it("runtime reaper preserves live task worktrees and removes them after lease release", () => {
    const runtime = new OrchestrationRuntime({
      config: schedulerConfig(),
      dbPath: ":memory:",
      startReaper: false,
      worktreeRoot,
      maxWorktrees: 4,
    });
    const allocation = runtime.requestAllocation({
      taskId: "task-active",
      coordinatorId: "coord-active",
      requiredRoles: ["seniorImplementer"],
      optionalRoles: [],
      priority: "normal",
      leaseDurationMs: 60_000,
    });
    expect(allocation.ok).toBe(true);
    if (!allocation.ok) return;
    const active = createImplementationWorktree({
      taskId: "task-active",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    const orphan = createImplementationWorktree({
      taskId: "task-orphan",
      lane: "implementation",
      baseCwd: repoDir,
      worktrees: { root: worktreeRoot, maxWorktrees: 4 },
    });
    expect(active.mode).toBe("implementation_worktree");
    expect(orphan.mode).toBe("implementation_worktree");
    if (active.mode !== "implementation_worktree" || orphan.mode !== "implementation_worktree") return;

    expect(runtime.reapWorktrees().map((item) => item.taskId)).toEqual(["task-orphan"]);
    expect(fs.existsSync(active.cwd)).toBe(true);
    runtime.releaseLease(allocation.allocation.leases[0].leaseId, "coord-active");

    expect(runtime.reapWorktrees().map((item) => item.taskId)).toEqual(["task-active"]);
    expect(fs.existsSync(active.cwd)).toBe(false);
    runtime.close();
  });
});

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test User"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  git(["add", "README.md"], dir);
  git(["commit", "-m", "initial"], dir);
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

function listBranches(dir: string): string[] {
  return git(["branch", "--format=%(refname:short)"], dir)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function schedulerConfig(): OrchestrationConfig {
  return {
    workers: [{
      id: "mockImplementer",
      provider: "mock",
      family: "local",
      tier: "frontier",
      capabilities: ["repo_edit", "coding"],
      tools: ["git", "filesystem"],
      maxConcurrentTasks: 1,
      costClass: "low",
      workspacePolicy: "isolated_worktree",
    }],
    roles: [{ id: "seniorImplementer", requiredCapabilities: ["repo_edit", "coding"], requiredTools: ["git", "filesystem"] }],
    coordinatorTemplates: [],
    quotas: { providers: {}, families: {} },
  };
}
