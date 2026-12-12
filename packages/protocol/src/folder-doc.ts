import * as Y from "yjs";

/** Maps each file id to the note's path, relative to the shared folder. */
export function getFilePaths(folderDoc: Y.Doc): Y.Map<string> {
  return folderDoc.getMap<string>("files");
}

export function findFileId(folderDoc: Y.Doc, path: string): string | undefined {
  for (const [fileId, filePath] of getFilePaths(folderDoc)) {
    if (filePath === path) {
      return fileId;
    }
  }
  return undefined;
}

export function addFile(folderDoc: Y.Doc, path: string): string {
  const fileId = crypto.randomUUID();
  getFilePaths(folderDoc).set(fileId, path);
  return fileId;
}

export function renameFile(folderDoc: Y.Doc, fileId: string, newPath: string): void {
  const filePaths = getFilePaths(folderDoc);
  if (filePaths.get(fileId) !== newPath) {
    filePaths.set(fileId, newPath);
  }
}

export function deleteFile(folderDoc: Y.Doc, fileId: string): void {
  const filePaths = getFilePaths(folderDoc);
  if (filePaths.has(fileId)) {
    filePaths.delete(fileId);
  }
}

/**
 * Two devices that create one path offline leave two file ids with that path.
 * The smallest file id keeps the path and each other file id moves to a conflict path.
 * Each device computes the same result from the same state, so the devices agree without a message.
 */
export function renamePathCollisions(folderDoc: Y.Doc): void {
  const filePaths = getFilePaths(folderDoc);
  const fileIdsByPath = new Map<string, string[]>();
  for (const [fileId, path] of filePaths) {
    const fileIds = fileIdsByPath.get(path) ?? [];
    fileIds.push(fileId);
    fileIdsByPath.set(path, fileIds);
  }
  const takenPaths = new Set(fileIdsByPath.keys());
  const collidingPaths = [...fileIdsByPath.keys()].filter((path) => fileIdsByPath.get(path)!.length > 1).sort();
  if (collidingPaths.length === 0) {
    return;
  }
  folderDoc.transact(() => {
    for (const path of collidingPaths) {
      const movedFileIds = fileIdsByPath.get(path)!.sort().slice(1);
      for (const fileId of movedFileIds) {
        const conflictPath = findFreeConflictPath(path, takenPaths);
        takenPaths.add(conflictPath);
        filePaths.set(fileId, conflictPath);
      }
    }
  });
}

function findFreeConflictPath(path: string, takenPaths: Set<string>): string {
  const extensionStart = path.lastIndexOf(".");
  const pathWithoutExtension = extensionStart > path.lastIndexOf("/") ? path.slice(0, extensionStart) : path;
  const extension = path.slice(pathWithoutExtension.length);
  for (let conflictNumber = 1; ; conflictNumber++) {
    const suffix = conflictNumber === 1 ? " (conflict)" : ` (conflict ${conflictNumber})`;
    const conflictPath = `${pathWithoutExtension}${suffix}${extension}`;
    if (!takenPaths.has(conflictPath)) {
      return conflictPath;
    }
  }
}
