import * as Y from "yjs";
import {
  addAttachment,
  applyTextDiff,
  areEmptyFilesDamaged,
  changeAttachmentHash,
  deleteFile,
  getAttachmentHashes,
  getFilePaths,
  getNoteText,
  isNotePath,
  isWholeFolderLost,
  refuseTooLargeNote,
  renameFile,
} from "@sync-notes/protocol";
import { type BlobClient, hashBytes } from "./blob-client";
import { type FileStamp, type LocalFolder, isSameStamp } from "./local-folder";
import { EMPTY_HASH, decodeNoteText, encodeNoteText, loadNoteState } from "./note-text";
import type { ProblemLog } from "./problem-log";
import type { ServerDocs } from "./server-docs";
import type { SyncedFile, SyncedFileStore } from "./synced-file-store";

// A program that is still writing a file changes it again within this time.
const SETTLE_MILLIS = 1000;

export type LocalChangeSenderOptions = {
  serverDocs: ServerDocs;
  localFolder: LocalFolder;
  syncedFileStore: SyncedFileStore;
  blobClient: BlobClient;
  problemLog: ProblemLog;
  log: (message: string) => void;
};

/** Finds what changed on disk since the last sync, and sends it to the server. */
export class LocalChangeSender {
  /** The files that the last pass did not find. An editor can remove a file for a moment while it saves. */
  private missingFileIds = new Set<string>();
  /** The changed notes that wait until the server sends their doc. */
  private waitingNoteIds = new Set<string>();
  private hasUnsettledFiles = false;
  private isFirstScan = true;
  private blobsCheckedConnectionId: string | null = null;

  constructor(private readonly options: LocalChangeSenderOptions) {}

  /** True when the next pass must look at the disk again to finish what this pass found. */
  get hasUnconfirmedChanges(): boolean {
    const { serverDocs } = this.options;
    const isWaitOver = [...this.waitingNoteIds].some((fileId) => serverDocs.isNoteReceived(fileId));
    return this.hasUnsettledFiles || this.missingFileIds.size > 0 || isWaitOver;
  }

  async sendLocalChanges(): Promise<void> {
    const { localFolder, serverDocs, syncedFileStore, problemLog } = this.options;
    const fileStamps = localFolder.listFiles();
    if (this.isFirstScan) {
      this.isFirstScan = false;
      this.restoreEmptiedFiles(fileStamps);
    }
    const filePaths = serverDocs.listFilePaths();
    const syncedPaths = new Set(syncedFileStore.listSyncedFiles().map(({ path }) => path));
    const syncedFiles = syncedFileStore.listSyncedFiles().filter(({ fileId }) => filePaths.has(fileId));
    const unknownPaths = [...fileStamps.keys()].filter((path) => !syncedPaths.has(path));

    this.hasUnsettledFiles = [...fileStamps.values()].some((fileStamp) => !isSettled(fileStamp));
    const missingFiles = syncedFiles.filter(({ path }) => !fileStamps.has(path) && !this.isBlocked(path));
    const movedPaths = findMovedPaths(missingFiles, unknownPaths, fileStamps);
    movedPaths.forEach((movedPath, missingFile) => this.sendRename(missingFile, movedPath));
    const goneFiles = missingFiles.filter((missingFile) => !movedPaths.has(missingFile));
    const isFolderLost = isWholeFolderLost(goneFiles.length, syncedFiles.length);
    if (isFolderLost) {
      this.restoreLostFiles(goneFiles);
    }
    const deletedFiles = isFolderLost ? [] : goneFiles;

    const changedFiles = syncedFiles.filter(({ path, stamp }) => {
      const fileStamp = fileStamps.get(path);
      return fileStamp !== undefined && !isSameStamp(fileStamp, stamp) && isSettled(fileStamp);
    });
    const waitingFiles = [...deletedFiles, ...changedFiles].filter((syncedFile) => this.isWaitingForServer(syncedFile));
    this.waitingNoteIds = new Set(waitingFiles.map(({ fileId }) => fileId));
    this.sendDeletes(deletedFiles.filter(({ fileId }) => !this.waitingNoteIds.has(fileId)));
    for (const changedFile of changedFiles.filter(({ fileId }) => !this.waitingNoteIds.has(fileId))) {
      const fileStamp = fileStamps.get(changedFile.path)!;
      await problemLog.logFailure(changedFile.path, () => this.sendChangedContent(changedFile, fileStamp));
    }
    const takenPaths = new Set([...filePaths.values(), ...movedPaths.values()]);
    for (const newPath of unknownPaths) {
      const fileStamp = fileStamps.get(newPath)!;
      if (!takenPaths.has(newPath) && isSettled(fileStamp)) {
        await problemLog.logFailure(newPath, () => this.sendNewFile(newPath, fileStamp));
      }
    }
  }

  /** Lets the synced content return to files that lost theirs while the client did not run. */
  private restoreEmptiedFiles(fileStamps: Map<string, FileStamp>): void {
    const { serverDocs, syncedFileStore, log } = this.options;
    const emptiedFiles = syncedFileStore.listSyncedFiles().filter(({ path, stamp }) => stamp.size > 0 && fileStamps.get(path)?.size === 0);
    if (!areEmptyFilesDamaged(emptiedFiles.length)) {
      return;
    }
    log(`${emptiedFiles.length} files became empty while the sync did not run, so their content is restored`);
    for (const emptiedFile of emptiedFiles) {
      syncedFileStore.saveSyncedFile({ ...emptiedFile, hash: EMPTY_HASH, stamp: fileStamps.get(emptiedFile.path)! });
      serverDocs.markNoteChanged(emptiedFile.fileId);
    }
  }

  /** Without its synced state, a file counts as not received yet and comes back. */
  private restoreLostFiles(lostFiles: SyncedFile[]): void {
    const { syncedFileStore, log } = this.options;
    log(`All ${lostFiles.length} synced files are gone from the folder, so they are restored and not deleted on the other devices`);
    lostFiles.forEach(({ fileId }) => syncedFileStore.removeSyncedFile(fileId));
  }

  /** Runs once for each connection, because the server can lose its blobs while its clients keep the hashes. */
  async sendMissingBlobs(): Promise<void> {
    const { serverDocs, syncedFileStore, blobClient, problemLog } = this.options;
    const connectionId = serverDocs.connectionId;
    if (connectionId === this.blobsCheckedConnectionId) {
      return;
    }
    const attachmentHashes = getAttachmentHashes(serverDocs.folderDoc);
    const attachments = syncedFileStore.listSyncedFiles().filter(({ fileId, hash }) => attachmentHashes.get(fileId) === hash);
    await problemLog.logFailure("the check for missing attachments", async () => {
      const missingHashes = new Set(await blobClient.findMissingHashes(attachments.map(({ hash }) => hash)));
      for (const attachment of attachments.filter(({ hash }) => missingHashes.has(hash))) {
        await problemLog.logFailure(attachment.path, () => this.sendBlobAgain(attachment));
      }
      this.blobsCheckedConnectionId = connectionId;
    });
  }

  private async sendBlobAgain({ path, hash }: SyncedFile): Promise<void> {
    const { localFolder, blobClient, log } = this.options;
    if (localFolder.readStamp(path) === null) {
      return;
    }
    const bytes = await localFolder.readBytes(path);
    if (hashBytes(bytes) !== hash) {
      return;
    }
    await blobClient.uploadBlob(hash, bytes);
    log(`Sent again, because the server had lost it: ${path}`);
  }

  private isBlocked(path: string): boolean {
    const isBlocked = this.options.localFolder.findPathHolder(path) === "blocked";
    if (isBlocked) {
      this.options.problemLog.logProblem(`Skipped ${path}: a symbolic link is in the path`);
    }
    return isBlocked;
  }

  /** Without the doc of the server, a pass cannot tell whether another device changed the note too. */
  private isWaitingForServer({ fileId, noteState }: SyncedFile): boolean {
    return noteState !== null && !this.options.serverDocs.isNoteReceived(fileId);
  }

  private sendRename(syncedFile: SyncedFile, newPath: string): void {
    const { serverDocs, syncedFileStore, log } = this.options;
    log(`Sent rename: ${syncedFile.path} -> ${newPath}`);
    renameFile(serverDocs.folderDoc, syncedFile.fileId, newPath);
    serverDocs.saveFolderState();
    syncedFileStore.saveSyncedFile({ ...syncedFile, path: newPath });
  }

  private sendDeletes(deletedFiles: SyncedFile[]): void {
    deletedFiles.filter(({ fileId }) => this.missingFileIds.has(fileId)).forEach((deletedFile) => this.sendDelete(deletedFile));
    this.missingFileIds = new Set(deletedFiles.map(({ fileId }) => fileId));
  }

  private sendDelete(syncedFile: SyncedFile): void {
    const { serverDocs, syncedFileStore, log } = this.options;
    syncedFileStore.removeSyncedFile(syncedFile.fileId);
    // Another device changed the file after the last sync, so the file comes back with that change.
    if (this.isChangedRemotely(syncedFile)) {
      return;
    }
    log(`Sent delete: ${syncedFile.path}`);
    deleteFile(serverDocs.folderDoc, syncedFile.fileId);
    serverDocs.saveFolderState();
  }

  private isChangedRemotely({ fileId, hash, noteState }: SyncedFile): boolean {
    const { serverDocs } = this.options;
    if (noteState === null) {
      return getAttachmentHashes(serverDocs.folderDoc).get(fileId) !== hash;
    }
    return hashBytes(encodeNoteText(serverDocs.findNoteDoc(fileId)!)) !== hash;
  }

  private async sendChangedContent(syncedFile: SyncedFile, stamp: FileStamp): Promise<void> {
    const { localFolder, serverDocs, syncedFileStore, log } = this.options;
    const { fileId, path, noteState } = syncedFile;
    const bytes = await localFolder.readBytes(path);
    const hash = hashBytes(bytes);
    if (hash === syncedFile.hash) {
      syncedFileStore.saveSyncedFile({ ...syncedFile, stamp });
      return;
    }
    if (noteState !== null) {
      const noteDoc = serverDocs.findNoteDoc(fileId)!;
      const mergedNoteState = mergeNoteText(noteDoc, noteState, bytes);
      refuseTooLargeNote(mergedNoteState);
      log(`Sent change: ${path}`);
      syncedFileStore.saveSyncedFile({ ...syncedFile, hash, stamp, noteState: mergedNoteState });
      Y.applyUpdate(noteDoc, mergedNoteState);
    } else if (this.isChangedRemotely(syncedFile)) {
      const conflictPath = await localFolder.moveAside(path);
      log(`Conflict: ${path} changed on two devices, and the local version is now ${conflictPath}`);
      syncedFileStore.removeSyncedFile(fileId);
      return;
    } else {
      await this.options.blobClient.uploadBlob(hash, bytes);
      log(`Sent change: ${path}`);
      changeAttachmentHash(serverDocs.folderDoc, fileId, hash);
      serverDocs.saveFolderState();
      syncedFileStore.saveSyncedFile({ ...syncedFile, hash, stamp });
    }
  }

  private async sendNewFile(path: string, stamp: FileStamp): Promise<void> {
    const { localFolder, serverDocs, blobClient, log } = this.options;
    const bytes = await localFolder.readBytes(path);
    const hash = hashBytes(bytes);
    if (isNotePath(path)) {
      const newNoteDoc = new Y.Doc();
      applyTextDiff(newNoteDoc, decodeNoteText(bytes), null);
      const noteState = Y.encodeStateAsUpdate(newNoteDoc);
      refuseTooLargeNote(noteState);
      const fileId = crypto.randomUUID();
      // The text goes out before the path, so no device ever sees the note without its text.
      Y.applyUpdate(serverDocs.addNoteDoc(fileId, null), noteState);
      getFilePaths(serverDocs.folderDoc).set(fileId, path);
      this.saveNewFile({ fileId, path, hash, stamp, noteState });
    } else {
      await blobClient.uploadBlob(hash, bytes);
      const fileId = addAttachment(serverDocs.folderDoc, path, hash);
      this.saveNewFile({ fileId, path, hash, stamp, noteState: null });
    }
    log(`Sent new file: ${path}`);
  }

  private saveNewFile(syncedFile: SyncedFile): void {
    const { serverDocs, syncedFileStore } = this.options;
    syncedFileStore.saveTogether(() => {
      serverDocs.saveFolderState();
      syncedFileStore.saveSyncedFile(syncedFile);
    });
  }
}

/** Finds the missing files that are at another path now, which keep their inode, time and size. */
function findMovedPaths(missingFiles: SyncedFile[], unknownPaths: string[], fileStamps: Map<string, FileStamp>): Map<SyncedFile, string> {
  const movedPaths = new Map<SyncedFile, string>();
  const freePaths = new Set(unknownPaths);
  for (const missingFile of missingFiles) {
    const isSameKind = (path: string) => isNotePath(path) === isNotePath(missingFile.path);
    const movedPath = [...freePaths].find((path) => isSameStamp(fileStamps.get(path)!, missingFile.stamp) && isSameKind(path));
    if (movedPath !== undefined) {
      freePaths.delete(movedPath);
      movedPaths.set(missingFile, movedPath);
    }
  }
  return movedPaths;
}

/** Applies the local edit to the note as it was at the last sync, so that Yjs merges it with the edits that arrived since. */
function mergeNoteText(noteDoc: Y.Doc, lastSyncedNoteState: Uint8Array, bytes: Uint8Array): Uint8Array {
  const diskText = decodeNoteText(bytes);
  if (getNoteText(noteDoc).toString() === diskText) {
    return Y.encodeStateAsUpdate(noteDoc);
  }
  const lastSyncedDoc = loadNoteState(lastSyncedNoteState);
  applyTextDiff(lastSyncedDoc, diskText, null);
  return Y.encodeStateAsUpdate(lastSyncedDoc);
}

function isSettled({ modifiedMillis }: FileStamp): boolean {
  // A time in the future, from a wrong clock, must not hold the file back forever.
  return Math.abs(Date.now() - modifiedMillis) >= SETTLE_MILLIS;
}
