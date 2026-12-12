import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeWriteFile } from "../shared/safe-write.js";
import { dualLaneArchiveDir, updateDualLaneManifest, type DualLaneManifest, type DualLaneManifestLane } from "./dual-lane-state.js";
import { cleanupWorktree, patchWorktree, releaseWorktreeOutput } from "./worktree.js";

export function patchDigest(patch: string): string {
  return createHash("sha256").update(patch).digest("hex");
}

export function verifiedPatch(lane: DualLaneManifestLane): string {
  const patch = patchWorktree(lane.worktree);
  if (!lane.patchDigest || patchDigest(patch) !== lane.patchDigest) {
    throw new Error("Lane has changed or lacks a comparison digest. Review the worktree again before integration.");
  }
  return patch;
}

export function archiveLosingLane(manifest: DualLaneManifest, loser: DualLaneManifestLane) {
  const dir = dualLaneArchiveDir(manifest.taskId, manifest.coordinatorId);
  const diffPath = path.join(dir, `${loser.id}.patch.diff`);
  const metadataPath = path.join(dir, `${loser.id}.metadata.json`);
  const patch = verifiedPatch(loser);
  fs.mkdirSync(dir, { recursive: true });
  const archivedAt = new Date().toISOString();
  safeWriteFile(diffPath, patch);
  safeWriteFile(metadataPath, JSON.stringify({
    taskId: manifest.taskId, coordinatorId: manifest.coordinatorId, archivedAt, lane: loser.id,
    role: loser.role, workerId: loser.workerId, sessionId: loser.session.sessionId,
    worktreePath: loser.worktree.path, baseRevision: loser.worktree.baseRevision, patchDigest: loser.patchDigest,
  }, null, 2));
  return { diffPath, metadataPath, archivedAt };
}

// Both explicit selection and direct apply commit the archive receipt before
// removing anything. A failed cleanup leaves a selected, retryable manifest.
export function commitSelection(manifest: DualLaneManifest, winner: DualLaneManifestLane,
  loser: DualLaneManifestLane, archive: NonNullable<DualLaneManifestLane["archive"]>) {
  const updated = updateDualLaneManifest({
    ...manifest, state: "selected", cleanupPending: true, selectedLane: winner.id, archivedLane: loser.id,
    lanes: manifest.lanes.map(lane => lane.id === loser.id ? { ...lane, archive } : lane),
  });
  return finishArchivedCleanup(updated, loser, archive);
}

export function verifyLaneArchive(loser: DualLaneManifestLane, archive: NonNullable<DualLaneManifestLane["archive"]>) {
  const metadata = JSON.parse(fs.readFileSync(archive.metadataPath, "utf8"));
  if (metadata.lane !== loser.id || metadata.sessionId !== loser.session.sessionId
    || metadata.baseRevision !== loser.worktree.baseRevision || metadata.patchDigest !== loser.patchDigest
    || patchDigest(fs.readFileSync(archive.diffPath, "utf8")) !== loser.patchDigest) {
    throw new Error("Archived work does not match the selected lane receipt");
  }
}

export function finishArchivedCleanup(manifest: DualLaneManifest, loser: DualLaneManifestLane,
  archive: NonNullable<DualLaneManifestLane["archive"]>) {
  verifyLaneArchive(loser, archive);
  if (manifest.archivedLane !== loser.id || manifest.selectedLane === loser.id) {
    throw new Error("Archived work does not match the selected lane receipt");
  }
  if (fs.existsSync(loser.worktree.path)) {
    verifiedPatch(loser);
    cleanupWorktree(loser.worktree);
  }
  releaseWorktreeOutput(loser.worktree);
  return updateDualLaneManifest({ ...manifest, cleanupPending: false });
}
