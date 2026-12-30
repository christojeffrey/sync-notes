import { findFreeConflictPath } from "./folder-doc";

export type DiskChange =
  | { kind: "create"; fileId: string; path: string }
  | { kind: "rename"; fileId: string; fromPath: string; toPath: string }
  | { kind: "delete"; fileId: string; path: string };

/**
 * Lists the disk changes that make the files on disk match the folder doc.
 * Both maps go from file id to path. A change whose path is still held by a file that stays there is left out,
 * because a later collision rename in the folder doc frees that path.
 */
export function planDiskChanges(
  folderPaths: ReadonlyMap<string, string>,
  diskPaths: ReadonlyMap<string, string>,
): DiskChange[] {
  const diskChanges: DiskChange[] = [];
  const plannedPaths = new Map<string, string>();
  const fileIdByPlannedPath = new Map<string, string>();
  for (const [fileId, path] of diskPaths) {
    if (folderPaths.has(fileId)) {
      plannedPaths.set(fileId, path);
      fileIdByPlannedPath.set(path, fileId);
    } else {
      diskChanges.push({ kind: "delete", fileId, path });
    }
  }

  function planMove(fileId: string, toPath: string): void {
    const fromPath = plannedPaths.get(fileId);
    if (fromPath === undefined) {
      diskChanges.push({ kind: "create", fileId, path: toPath });
    } else {
      diskChanges.push({ kind: "rename", fileId, fromPath, toPath });
      fileIdByPlannedPath.delete(fromPath);
    }
    plannedPaths.set(fileId, toPath);
    fileIdByPlannedPath.set(toPath, fileId);
  }

  let movingFileIds = [...folderPaths.keys()].filter((fileId) => plannedPaths.get(fileId) !== folderPaths.get(fileId));
  while (movingFileIds.length > 0) {
    const blockedFileIds: string[] = [];
    for (const fileId of movingFileIds) {
      const toPath = folderPaths.get(fileId)!;
      if (fileIdByPlannedPath.has(toPath)) {
        blockedFileIds.push(fileId);
      } else {
        planMove(fileId, toPath);
      }
    }
    if (blockedFileIds.length === movingFileIds.length) {
      const cycleFileId = blockedFileIds.find((fileId) => isInPathCycle(fileId, folderPaths, fileIdByPlannedPath));
      if (cycleFileId === undefined) {
        break;
      }
      const takenPaths = new Set([...folderPaths.values(), ...fileIdByPlannedPath.keys()]);
      planMove(cycleFileId, findFreeConflictPath(folderPaths.get(cycleFileId)!, takenPaths));
    }
    movingFileIds = blockedFileIds;
  }
  return diskChanges;
}

/** True when the files that wait for each other's path lead back to this file, as when two files swap names. */
function isInPathCycle(
  fileId: string,
  folderPaths: ReadonlyMap<string, string>,
  fileIdByPlannedPath: ReadonlyMap<string, string>,
): boolean {
  const visitedFileIds = new Set<string>();
  let blockingFileId = fileIdByPlannedPath.get(folderPaths.get(fileId)!);
  while (blockingFileId !== undefined && blockingFileId !== fileId && !visitedFileIds.has(blockingFileId)) {
    visitedFileIds.add(blockingFileId);
    blockingFileId = fileIdByPlannedPath.get(folderPaths.get(blockingFileId)!);
  }
  return blockingFileId === fileId;
}
