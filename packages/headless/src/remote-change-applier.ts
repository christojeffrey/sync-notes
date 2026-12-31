import * as Y from "yjs";
import { type DiskChange, findFreeConflictPath, getAttachmentHashes, isNotePath, planDiskChanges, renameFile } from "@sync-notes/protocol";
import { type BlobClient, hashBytes } from "./blob-client";
import { areSyncedFilesGone } from "./lost-folder";
import { type FileStamp, type LocalFolder, isSameStamp } from "./local-folder";
import { encodeNoteText, loadNoteState } from "./note-text";
import type { ProblemLog } from "./problem-log";
import type { ServerDocs } from "./server-docs";
import type { SyncedFile, SyncedFileStore } from "./synced-file-store";

export type RemoteChangeApplierOptions = {
  serverDocs: ServerDocs;
  localFolder: LocalFolder;
  syncedFileStore: SyncedFileStore;
  blobClient: BlobClient;
  problemLog: ProblemLog;
  isDownloadOnly: boolean;
  log: (message: string) => void;
};

/** Writes what other devices changed to the folder on disk. */
export class RemoteChangeApplier {
  /** True after a local file moved aside, until the next scan sends it. The watcher does not report every such move. */
  hasUnsentConflictFile = false;

  constructor(private readonly options: RemoteChangeApplierOptions) {}

  /** Finds the writes that finished right before a crash, so that they do not look like edits by a person. */
  recoverPendingWrites(): void {
    const { localFolder, syncedFileStore } = this.options;
    for (const pendingWrite of syncedFileStore.listPendingWrites()) {
      if (localFolder.readStamp(pendingWrite.path)?.inode === pendingWrite.stamp.inode) {
        syncedFileStore.saveSyncedFile(pendingWrite);
      } else {
        syncedFileStore.removePendingWrite(pendingWrite.fileId);
      }
    }
  }

  async applyRemoteChanges(): Promise<void> {
    for (const diskChange of this.planRemotePathChanges()) {
      const path = diskChange.kind === "rename" ? diskChange.toPath : diskChange.path;
      await this.options.problemLog.logFailure(path, () => this.applyDiskChange(diskChange));
    }
    await this.applyRemoteContents();
  }

  private planRemotePathChanges(): DiskChange[] {
    const { serverDocs, syncedFileStore } = this.options;
    const folderPaths = serverDocs.listFilePaths();
    const diskPaths = new Map<string, string>();
    for (const { fileId, path } of syncedFileStore.listSyncedFiles()) {
      if (folderPaths.has(fileId) || !serverDocs.hasFile(fileId)) {
        diskPaths.set(fileId, path);
      }
    }
    return planDiskChanges(folderPaths, diskPaths);
  }

  private async applyDiskChange(diskChange: DiskChange): Promise<void> {
    if (diskChange.kind === "create") {
      await this.createLocalFile(diskChange.fileId, diskChange.path);
      return;
    }
    const syncedFile = this.options.syncedFileStore.findSyncedFile(diskChange.fileId)!;
    if (diskChange.kind === "delete") {
      await this.applyRemoteDelete(syncedFile);
    } else {
      await this.applyRemoteRename(syncedFile, diskChange.toPath);
    }
  }

  private async applyRemoteDelete(syncedFile: SyncedFile): Promise<void> {
    const { serverDocs, localFolder, syncedFileStore, problemLog, log } = this.options;
    const { fileId, path, noteState } = syncedFile;
    const fileStamp = localFolder.readStamp(path);
    if (fileStamp === null) {
      syncedFileStore.removeSyncedFile(fileId);
      return;
    }
    if (await this.isChangedLocally(syncedFile, fileStamp)) {
      problemLog.logProblem(`Kept ${path}: another device deleted it, but it has a local change`);
      syncedFileStore.removeSyncedFile(fileId);
      return;
    }
    if (noteState !== null) {
      if (!serverDocs.isNoteReceived(fileId)) {
        return;
      }
      await this.writeLatestNoteText(syncedFile, fileStamp);
    }
    await localFolder.trashFile(path);
    log(`Moved to .trash: ${path}`);
    syncedFileStore.removeSyncedFile(fileId);
  }

  /** Another device can edit a note before a third one deletes it, and .trash must hold that edit. */
  private async writeLatestNoteText(syncedFile: SyncedFile, fileStamp: FileStamp): Promise<void> {
    const noteDoc = this.options.serverDocs.findNoteDoc(syncedFile.fileId)!;
    const noteState = Y.encodeStateAsUpdate(noteDoc);
    const bytes = encodeNoteText(noteDoc);
    const hash = hashBytes(bytes);
    if (bytes.length > 0 && hash !== syncedFile.hash) {
      await this.writeSyncedFile({ ...syncedFile, hash, noteState }, bytes, fileStamp);
    }
  }

  private async applyRemoteRename(syncedFile: SyncedFile, toPath: string): Promise<void> {
    const { localFolder, syncedFileStore, log } = this.options;
    if (localFolder.readStamp(syncedFile.path) === null) {
      return;
    }
    if (!(await this.freePath(syncedFile.fileId, toPath))) {
      return;
    }
    await localFolder.moveFile(syncedFile.path, toPath);
    syncedFileStore.saveSyncedFile({ ...syncedFile, path: toPath });
    log(`Received rename: ${syncedFile.path} -> ${toPath}`);
  }

  private async createLocalFile(fileId: string, path: string): Promise<void> {
    const { serverDocs, localFolder, syncedFileStore, problemLog, isDownloadOnly, log } = this.options;
    // The note arrived during this pass, so a later pass has its text.
    if (isNotePath(path) && !serverDocs.isNoteReceived(fileId)) {
      return;
    }
    const noteDoc = serverDocs.findNoteDoc(fileId);
    const noteState = noteDoc === undefined ? null : Y.encodeStateAsUpdate(noteDoc);
    const bytes = await this.readRemoteContent(fileId, noteState);
    const hash = hashBytes(bytes);
    const existingStamp = localFolder.readStamp(path);
    if (existingStamp !== null && hashBytes(await localFolder.readBytes(path)) === hash) {
      syncedFileStore.saveSyncedFile({ fileId, path, hash, stamp: existingStamp, noteState });
      return;
    }
    if (!(await this.freePath(fileId, path))) {
      return;
    }
    // A new file in a folder that was just moved away would look like proof that a person deleted all the others.
    if (!isDownloadOnly && areSyncedFilesGone(localFolder, syncedFileStore)) {
      problemLog.logProblem(`Waiting with ${path}: all synced files are gone, and the next scan restores them`);
      return;
    }
    await this.writeSyncedFile({ fileId, path, hash, noteState }, bytes, null);
    log(`Received new file: ${path}`);
  }

  /** Returns false when the path stays taken in this pass. */
  private async freePath(fileId: string, path: string): Promise<boolean> {
    const { serverDocs, localFolder, syncedFileStore, problemLog, isDownloadOnly, log } = this.options;
    const pathHolder = localFolder.findPathHolder(path);
    if (pathHolder === "nothing") {
      return true;
    }
    if (pathHolder === "blocked") {
      problemLog.logProblem(`Skipped ${path}: a symbolic link is in the path`);
      return false;
    }
    if (isDownloadOnly) {
      problemLog.logProblem(`Skipped ${path}: a different local file has this path`);
      return false;
    }
    if (pathHolder === "folder") {
      const conflictPath = findFreeConflictPath(path, new Set(serverDocs.listFilePaths().values()));
      log(`Conflict: ${path} is a folder here, so the file of the other device is now ${conflictPath}`);
      renameFile(serverDocs.folderDoc, fileId, conflictPath);
      return false;
    }
    if (syncedFileStore.listSyncedFiles().some((syncedFile) => syncedFile.path === path)) {
      problemLog.logProblem(`Skipped ${path}: another synced file still has this path`);
      return false;
    }
    const conflictPath = await localFolder.moveAside(path);
    this.hasUnsentConflictFile = true;
    log(`Conflict: another device has a different ${path}, and the local file is now ${conflictPath}`);
    return true;
  }

  private async applyRemoteContents(): Promise<void> {
    const { serverDocs, syncedFileStore, problemLog } = this.options;
    const attachmentHashes = getAttachmentHashes(serverDocs.folderDoc);
    const filePaths = serverDocs.listFilePaths();
    for (const syncedFile of syncedFileStore.listSyncedFiles()) {
      const { fileId, path, hash, noteState } = syncedFile;
      const isChanged =
        noteState === null ? attachmentHashes.get(fileId) !== hash : serverDocs.isNoteChanged(fileId) && serverDocs.isNoteReceived(fileId);
      if (filePaths.has(fileId) && isChanged) {
        await problemLog.logFailure(path, () => this.updateLocalFile(syncedFile));
      }
    }
  }

  private async updateLocalFile(syncedFile: SyncedFile): Promise<void> {
    const { serverDocs } = this.options;
    const { fileId } = syncedFile;
    const noteDoc = serverDocs.findNoteDoc(fileId);
    // Read before the first await, so an edit that arrives during the write marks the note as changed again.
    const noteState = noteDoc === undefined ? null : Y.encodeStateAsUpdate(noteDoc);
    serverDocs.markNoteUnchanged(fileId);
    let isUpdated = false;
    try {
      isUpdated = await this.writeRemoteContent(syncedFile, noteState);
    } finally {
      if (!isUpdated && noteDoc !== undefined) {
        serverDocs.markNoteChanged(fileId);
      }
    }
  }

  /** Returns false when the file must wait, for example because it has a local change that the next pass sends first. */
  private async writeRemoteContent(syncedFile: SyncedFile, noteState: Uint8Array | null): Promise<boolean> {
    const { localFolder, syncedFileStore, problemLog, isDownloadOnly, log } = this.options;
    const { fileId, path } = syncedFile;
    const bytes = await this.readRemoteContent(fileId, noteState);
    const hash = hashBytes(bytes);
    if (hash === syncedFile.hash) {
      syncedFileStore.saveSyncedFile({ ...syncedFile, noteState });
      return true;
    }
    const fileStamp = localFolder.readStamp(path);
    if (fileStamp === null || (await this.isChangedLocally(syncedFile, fileStamp))) {
      if (isDownloadOnly) {
        problemLog.logProblem(`Skipped ${path}: it changed on this device and on another device`);
      }
      return false;
    }
    const isEmptied = bytes.length === 0;
    if (isEmptied) {
      await localFolder.copyToTrash(path);
    }
    await this.writeSyncedFile({ ...syncedFile, hash, noteState }, bytes, fileStamp);
    if (isEmptied) {
      log(`Copied to .trash, because another device emptied it: ${path}`);
    }
    log(`Received change: ${path}`);
    return true;
  }

  /** `expectedStamp` is the version on disk that the write replaces, or null when nothing is at the path. */
  private async writeSyncedFile(file: Omit<SyncedFile, "stamp">, bytes: Uint8Array, expectedStamp: FileStamp | null): Promise<void> {
    const { localFolder, syncedFileStore } = this.options;
    const stamp = await localFolder.writeBytes(file.path, bytes, (newStamp) => {
      const currentStamp = localFolder.readStamp(file.path);
      const isAsExpected = currentStamp === null || expectedStamp === null ? currentStamp === expectedStamp : isSameStamp(currentStamp, expectedStamp);
      if (!isAsExpected) {
        throw new Error("the file changed on this device during the write");
      }
      syncedFileStore.savePendingWrite({ ...file, stamp: newStamp });
    });
    syncedFileStore.saveSyncedFile({ ...file, stamp });
  }

  private async readRemoteContent(fileId: string, noteState: Uint8Array | null): Promise<Uint8Array<ArrayBuffer>> {
    if (noteState !== null) {
      return encodeNoteText(loadNoteState(noteState));
    }
    const hash = getAttachmentHashes(this.options.serverDocs.folderDoc).get(fileId)!;
    return this.options.blobClient.downloadBlob(hash);
  }

  private async isChangedLocally(syncedFile: SyncedFile, fileStamp: FileStamp): Promise<boolean> {
    if (isSameStamp(fileStamp, syncedFile.stamp)) {
      return false;
    }
    return hashBytes(await this.options.localFolder.readBytes(syncedFile.path)) !== syncedFile.hash;
  }
}
