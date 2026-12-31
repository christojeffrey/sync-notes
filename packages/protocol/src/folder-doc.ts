import * as Y from "yjs";

/** Maps each file id to the file's path, relative to the shared folder. */
export function getFilePaths(folderDoc: Y.Doc): Y.Map<string> {
  return folderDoc.getMap<string>("files");
}

/** Maps the file id of each attachment to the SHA-256 hash of its bytes, which name its blob on the server. */
export function getAttachmentHashes(folderDoc: Y.Doc): Y.Map<string> {
  return folderDoc.getMap<string>("attachmentHashes");
}

/** A note has a note doc with its text; every other file is an attachment with a blob on the server. */
export function isNotePath(path: string): boolean {
  return path.endsWith(".md");
}

/**
 * False for a dot path and for a path that could leave the shared folder: .obsidian holds the settings of one device,
 * .trash holds deleted files, and ".." is the parent folder.
 */
export function isSyncablePath(path: string): boolean {
  return path.split("/").every((pathPart) => pathPart !== "" && !pathPart.startsWith("."));
}

export function findFileId(folderDoc: Y.Doc, path: string): string | undefined {
  for (const [fileId, filePath] of getFilePaths(folderDoc)) {
    if (filePath === path) {
      return fileId;
    }
  }
  return undefined;
}

export function addFile(folderDoc: Y.Doc, path: string, fileId: string = crypto.randomUUID()): string {
  getFilePaths(folderDoc).set(fileId, path);
  return fileId;
}

/** Adds the hash and the path in one transaction, so another device never sees an attachment without its hash. */
export function addAttachment(folderDoc: Y.Doc, path: string, hash: string, fileId: string = crypto.randomUUID()): string {
  folderDoc.transact(() => {
    getAttachmentHashes(folderDoc).set(fileId, hash);
    getFilePaths(folderDoc).set(fileId, path);
  });
  return fileId;
}

export function changeAttachmentHash(folderDoc: Y.Doc, fileId: string, hash: string): void {
  const attachmentHashes = getAttachmentHashes(folderDoc);
  if (attachmentHashes.get(fileId) !== hash) {
    attachmentHashes.set(fileId, hash);
  }
}

export function renameFile(folderDoc: Y.Doc, fileId: string, newPath: string): void {
  const filePaths = getFilePaths(folderDoc);
  if (filePaths.get(fileId) !== newPath) {
    filePaths.set(fileId, newPath);
  }
}

export function deleteFile(folderDoc: Y.Doc, fileId: string): void {
  const filePaths = getFilePaths(folderDoc);
  const attachmentHashes = getAttachmentHashes(folderDoc);
  if (!filePaths.has(fileId)) {
    return;
  }
  folderDoc.transact(() => {
    filePaths.delete(fileId);
    attachmentHashes.delete(fileId);
  });
}

/**
 * Two devices that create one path offline leave two file ids with that path.
 * The smallest file id keeps the path and each other file id moves to a conflict path.
 * Each device computes the same result from the same state, so the devices agree without a message.
 */
export function renamePathCollisions(folderDoc: Y.Doc): void {
  const filePaths = getFilePaths(folderDoc);
  const fileIdsByPath = new Map<string, string[]>();
  for (const fileId of filePaths.keys()) {
    const path: unknown = filePaths.get(fileId);
    // A faulty client can store anything here, and the shared folder doc never loses it again.
    if (typeof path !== "string") {
      continue;
    }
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

export function findFreeConflictPath(path: string, takenPaths: Set<string>): string {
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
