export type DiskChange =
  | { kind: "create"; fileId: string; path: string }
  | { kind: "rename"; fileId: string; fromPath: string; toPath: string }
  | { kind: "delete"; fileId: string; path: string };

/**
 * Lists the disk changes that make the files on disk match the folder doc.
 * Both maps go from file id to path. A change whose path is still held by another file is left out,
 * because a later collision rename in the folder doc frees that path.
 */
export function planDiskChanges(
  folderPaths: ReadonlyMap<string, string>,
  diskPaths: ReadonlyMap<string, string>,
): DiskChange[] {
  const diskChanges: DiskChange[] = [];
  const fileIdByDiskPath = new Map<string, string>();
  for (const [fileId, path] of diskPaths) {
    if (folderPaths.has(fileId)) {
      fileIdByDiskPath.set(path, fileId);
    } else {
      diskChanges.push({ kind: "delete", fileId, path });
    }
  }

  let movingFileIds = [...folderPaths.keys()].filter((fileId) => diskPaths.get(fileId) !== folderPaths.get(fileId));
  let movedAny = true;
  while (movedAny) {
    movedAny = false;
    const blockedFileIds: string[] = [];
    for (const fileId of movingFileIds) {
      const toPath = folderPaths.get(fileId)!;
      if (fileIdByDiskPath.has(toPath)) {
        blockedFileIds.push(fileId);
        continue;
      }
      const fromPath = diskPaths.get(fileId);
      if (fromPath === undefined) {
        diskChanges.push({ kind: "create", fileId, path: toPath });
      } else {
        diskChanges.push({ kind: "rename", fileId, fromPath, toPath });
        fileIdByDiskPath.delete(fromPath);
      }
      fileIdByDiskPath.set(toPath, fileId);
      movedAny = true;
    }
    movingFileIds = blockedFileIds;
  }
  return diskChanges;
}
