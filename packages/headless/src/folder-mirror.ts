import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  addAttachment,
  addFile,
  applyTextDiff,
  changeAttachmentHash,
  deleteFile,
  getAttachmentHashes,
  getFilePaths,
  getNoteText,
  isNotePath,
  planDiskChanges,
  renameFile,
  renamePathCollisions,
} from "@obsidian-collab/protocol";
import { SyncConnection } from "@obsidian-collab/plugin/src/sync-connection";
import { type BlobClient, hashBytes } from "./blob-client";
import { type FileStamp, type LocalFolder, isSameStamp, isSyncablePath } from "./local-folder";
import type { SyncedFile, SyncedFileStore } from "./synced-file-store";

// A program that is still writing a file changes it again within this time.
const SETTLE_MILLIS = 1000;

export type FolderMirrorOptions = {
  serverUrl: string;
  secret: string;
  localFolder: LocalFolder;
  syncedFileStore: SyncedFileStore;
  blobClient: BlobClient;
  /** True: files on disk follow the relay, and no local change is sent. */
  isDownloadOnly: boolean;
  /** A pass that finds more missing files than this stops, because the folder is more likely lost than cleaned up. */
  maxLocalDeletes: number;
  log: (message: string) => void;
};

export class TooManyDeletesError extends Error {}

export class WrongSecretError extends Error {}

/**
 * Keeps a folder on disk equal to the folder doc, the note docs and the relay's blobs, without Obsidian.
 * It syncs in passes, and only while the relay is connected: while it is not, the files on disk hold the local changes.
 */
export class FolderMirror {
  private readonly folderDoc = new Y.Doc();
  private readonly noteDocs = new Map<string, Y.Doc>();
  private readonly syncedFiles = new Map<string, SyncedFile>();
  private readonly connection: SyncConnection;
  /** The docs whose state the relay has sent since this device connected. */
  private readonly receivedDocNames = new Set<string>();
  /** The notes whose doc may differ from the file on disk. */
  private readonly changedNoteIds = new Set<string>();
  /** The files that the last pass did not find. An editor can remove a file for a moment while it saves. */
  private missingFileIds = new Set<string>();
  private readonly loggedProblems = new Set<string>();
  private isFolderStateSaved = false;
  private hasUnsettledFiles = false;
  private isSecretWrong = false;
  /** Called when the next pass may have work from the relay. */
  onDocChange: () => void = () => {};

  constructor(private readonly options: FolderMirrorOptions) {
    this.connection = new SyncConnection([options.serverUrl], options.secret, {
      onDocSynced: (docName) => {
        this.receivedDocNames.add(docName);
        this.onDocChange();
      },
      onStatusChange: (status) => {
        if (status.kind === "offline") {
          this.receivedDocNames.clear();
        }
        this.isSecretWrong = status.kind === "wrongSecret";
        if (this.isSecretWrong) {
          this.onDocChange();
        }
        if (status.kind !== "connecting") {
          options.log(`Connection: ${status.kind}`);
        }
      },
    });
  }

  start(): void {
    const folderState = this.options.syncedFileStore.loadFolderState();
    if (folderState !== null) {
      Y.applyUpdate(this.folderDoc, folderState);
    }
    for (const syncedFile of this.options.syncedFileStore.loadSyncedFiles()) {
      this.syncedFiles.set(syncedFile.fileId, syncedFile);
    }
    this.folderDoc.on("update", () => {
      this.isFolderStateSaved = false;
      this.onDocChange();
    });
    this.connection.addDoc(FOLDER_DOC_NAME, this.folderDoc);
    this.loadNoteDocs();
    this.connection.connect();
  }

  stop(): void {
    this.connection.disconnect();
  }

  /** True while a file was just written or is just gone, so the next pass must look at the disk again. */
  get hasUnconfirmedChanges(): boolean {
    return this.hasUnsettledFiles || this.missingFileIds.size > 0;
  }

  /** False for a file that this class wrote itself. */
  isChangedOnDisk(path: string): boolean {
    if (path !== "" && !isSyncablePath(path)) {
      return false;
    }
    const syncedFile = [...this.syncedFiles.values()].find((file) => file.path === path);
    const fileStamp = this.options.localFolder.readStamp(path);
    return syncedFile === undefined || fileStamp === null || !isSameStamp(fileStamp, syncedFile.stamp);
  }

  /** Returns false when the relay has not sent all docs yet, so the pass did nothing. */
  async syncOnce(isDiskScanned: boolean): Promise<boolean> {
    if (this.isSecretWrong) {
      throw new WrongSecretError("The relay refused the secret.");
    }
    if (!this.receivedDocNames.has(FOLDER_DOC_NAME)) {
      return false;
    }
    this.loadNoteDocs();
    const noteIds = [...this.noteDocs.keys()];
    if (!noteIds.every((fileId) => this.receivedDocNames.has(fileId))) {
      return false;
    }
    if (!this.options.isDownloadOnly) {
      if (isDiskScanned) {
        await this.sendLocalChanges(this.options.localFolder.listFiles());
      }
      renamePathCollisions(this.folderDoc);
    }
    this.saveFolderState();
    await this.applyRemotePaths();
    await this.applyRemoteContents();
    return true;
  }

  private loadNoteDocs(): void {
    const filePaths = getFilePaths(this.folderDoc);
    for (const [fileId, path] of filePaths) {
      if (isNotePath(path) && !this.noteDocs.has(fileId)) {
        this.loadNoteDoc(fileId);
      }
    }
    for (const fileId of [...this.noteDocs.keys()]) {
      if (!filePaths.has(fileId)) {
        this.connection.removeDoc(fileId);
        this.noteDocs.delete(fileId);
        this.receivedDocNames.delete(fileId);
        this.changedNoteIds.delete(fileId);
      }
    }
  }

  private loadNoteDoc(fileId: string): Y.Doc {
    const noteDoc = new Y.Doc();
    const noteState = this.syncedFiles.get(fileId)?.noteState ?? null;
    if (noteState !== null) {
      Y.applyUpdate(noteDoc, noteState);
    }
    noteDoc.on("update", () => {
      this.changedNoteIds.add(fileId);
      this.onDocChange();
    });
    this.changedNoteIds.add(fileId);
    this.noteDocs.set(fileId, noteDoc);
    this.connection.addDoc(fileId, noteDoc);
    return noteDoc;
  }

  private async sendLocalChanges(fileStamps: Map<string, FileStamp>): Promise<void> {
    const filePaths = getFilePaths(this.folderDoc);
    const syncedFiles = [...this.syncedFiles.values()].filter(({ fileId }) => filePaths.has(fileId));
    const syncedPaths = new Set([...this.syncedFiles.values()].map(({ path }) => path));
    const newPaths = new Set([...fileStamps.keys()].filter((path) => !syncedPaths.has(path)));

    this.hasUnsettledFiles = [...fileStamps.values()].some((fileStamp) => !isSettled(fileStamp));
    const missingFiles = syncedFiles.filter(({ path }) => !fileStamps.has(path));
    const deletedFiles: SyncedFile[] = [];
    for (const missingFile of missingFiles) {
      const movedPath = [...newPaths].find((path) => isSameStamp(fileStamps.get(path)!, missingFile.stamp));
      if (movedPath !== undefined && isNotePath(movedPath) === isNotePath(missingFile.path)) {
        newPaths.delete(movedPath);
        this.sendRename(missingFile, movedPath);
      } else {
        deletedFiles.push(missingFile);
      }
    }
    if (deletedFiles.length > this.options.maxLocalDeletes) {
      throw new TooManyDeletesError(
        `${deletedFiles.length} synced files are gone from the folder, more than the limit of ${this.options.maxLocalDeletes}. Nothing was deleted on the other devices.`,
      );
    }
    deletedFiles.filter(({ fileId }) => this.missingFileIds.has(fileId)).forEach((deletedFile) => this.sendDelete(deletedFile));
    this.missingFileIds = new Set(deletedFiles.map(({ fileId }) => fileId));

    for (const syncedFile of syncedFiles) {
      const fileStamp = fileStamps.get(syncedFile.path);
      if (fileStamp !== undefined && !isSameStamp(fileStamp, syncedFile.stamp) && isSettled(fileStamp)) {
        await this.logFailure(syncedFile.path, () => this.sendChangedContent(syncedFile, fileStamp));
      }
    }
    const takenPaths = new Set(filePaths.values());
    for (const newPath of newPaths) {
      const fileStamp = fileStamps.get(newPath)!;
      if (!takenPaths.has(newPath) && isSettled(fileStamp)) {
        await this.logFailure(newPath, () => this.sendNewFile(newPath, fileStamp));
      }
    }
  }

  private sendRename(syncedFile: SyncedFile, newPath: string): void {
    this.options.log(`Sent rename: ${syncedFile.path} -> ${newPath}`);
    renameFile(this.folderDoc, syncedFile.fileId, newPath);
    this.saveFolderState();
    this.saveSyncedFile({ ...syncedFile, path: newPath });
  }

  private sendDelete(syncedFile: SyncedFile): void {
    this.removeSyncedFile(syncedFile.fileId);
    // Another device changed the file after the last sync, so the file comes back with that change.
    if (this.isChangedRemotely(syncedFile)) {
      return;
    }
    this.options.log(`Sent delete: ${syncedFile.path}`);
    deleteFile(this.folderDoc, syncedFile.fileId);
    this.saveFolderState();
  }

  private isChangedRemotely({ fileId, hash, noteState }: SyncedFile): boolean {
    if (noteState === null) {
      return getAttachmentHashes(this.folderDoc).get(fileId) !== hash;
    }
    return hashBytes(encodeNoteText(this.noteDocs.get(fileId)!)) !== hash;
  }

  private async sendChangedContent(syncedFile: SyncedFile, stamp: FileStamp): Promise<void> {
    const { fileId, path, noteState } = syncedFile;
    const bytes = await this.options.localFolder.readBytes(path);
    const hash = hashBytes(bytes);
    if (hash === syncedFile.hash) {
      this.saveSyncedFile({ ...syncedFile, stamp });
      return;
    }
    if (noteState !== null) {
      const mergedNoteState = this.mergeNoteText(fileId, noteState, bytes);
      this.options.log(`Sent change: ${path}`);
      this.saveSyncedFile({ ...syncedFile, hash, stamp, noteState: mergedNoteState });
      Y.applyUpdate(this.noteDocs.get(fileId)!, mergedNoteState);
      return;
    }
    if (this.isChangedRemotely(syncedFile)) {
      const conflictPath = await this.options.localFolder.moveAside(path);
      this.options.log(`Conflict: ${path} changed on two devices, and the local version is now ${conflictPath}`);
      this.removeSyncedFile(fileId);
      return;
    }
    await this.options.blobClient.uploadBlob(hash, bytes);
    this.options.log(`Sent change: ${path}`);
    changeAttachmentHash(this.folderDoc, fileId, hash);
    this.saveFolderState();
    this.saveSyncedFile({ ...syncedFile, hash, stamp });
  }

  /** Applies the local edit to the note as it was at the last sync, so that Yjs merges it with the edits that arrived since. */
  private mergeNoteText(fileId: string, noteState: Uint8Array, bytes: Uint8Array): Uint8Array {
    const noteDoc = this.noteDocs.get(fileId)!;
    const diskText = decodeNoteText(bytes);
    if (getNoteText(noteDoc).toString() === diskText) {
      return Y.encodeStateAsUpdate(noteDoc);
    }
    const lastSyncedDoc = new Y.Doc();
    Y.applyUpdate(lastSyncedDoc, noteState);
    applyTextDiff(lastSyncedDoc, diskText, null);
    return Y.encodeStateAsUpdate(lastSyncedDoc);
  }

  private async sendNewFile(path: string, stamp: FileStamp): Promise<void> {
    const bytes = await this.options.localFolder.readBytes(path);
    const hash = hashBytes(bytes);
    if (isNotePath(path)) {
      const diskText = decodeNoteText(bytes);
      const fileId = addFile(this.folderDoc, path);
      const noteDoc = this.loadNoteDoc(fileId);
      applyTextDiff(noteDoc, diskText, null);
      this.saveFolderState();
      this.saveSyncedFile({ fileId, path, hash, stamp, noteState: Y.encodeStateAsUpdate(noteDoc) });
    } else {
      await this.options.blobClient.uploadBlob(hash, bytes);
      const fileId = addAttachment(this.folderDoc, path, hash);
      this.saveFolderState();
      this.saveSyncedFile({ fileId, path, hash, stamp, noteState: null });
    }
    this.options.log(`Sent new file: ${path}`);
  }

  private async applyRemotePaths(): Promise<void> {
    const folderPaths = new Map([...getFilePaths(this.folderDoc)].filter(([, path]) => this.isPathAllowed(path)));
    const diskPaths = new Map([...this.syncedFiles].map(([fileId, { path }]) => [fileId, path]));
    for (const diskChange of planDiskChanges(folderPaths, diskPaths)) {
      if (diskChange.kind === "delete") {
        await this.logFailure(diskChange.path, () => this.applyRemoteDelete(this.syncedFiles.get(diskChange.fileId)!));
      } else if (diskChange.kind === "rename") {
        await this.logFailure(diskChange.toPath, () => this.applyRemoteRename(this.syncedFiles.get(diskChange.fileId)!, diskChange.toPath));
      } else {
        await this.logFailure(diskChange.path, () => this.createLocalFile(diskChange.fileId, diskChange.path));
      }
    }
  }

  private async applyRemoteDelete(syncedFile: SyncedFile): Promise<void> {
    const fileStamp = this.options.localFolder.readStamp(syncedFile.path);
    if (fileStamp !== null) {
      if (await this.isChangedLocally(syncedFile, fileStamp)) {
        this.logProblem(`Kept ${syncedFile.path}: another device deleted it, but it has a local change`);
      } else {
        await this.options.localFolder.trashFile(syncedFile.path);
        this.options.log(`Moved to .trash: ${syncedFile.path}`);
      }
    }
    this.removeSyncedFile(syncedFile.fileId);
  }

  private async applyRemoteRename(syncedFile: SyncedFile, toPath: string): Promise<void> {
    if (this.options.localFolder.readStamp(syncedFile.path) === null) {
      return;
    }
    if (!(await this.freePath(toPath))) {
      return;
    }
    await this.options.localFolder.moveFile(syncedFile.path, toPath);
    this.saveSyncedFile({ ...syncedFile, path: toPath });
    this.options.log(`Received rename: ${syncedFile.path} -> ${toPath}`);
  }

  private async createLocalFile(fileId: string, path: string): Promise<void> {
    const noteDoc = this.noteDocs.get(fileId);
    // The note arrived during this pass, so the next pass has its text.
    if (isNotePath(path) && (noteDoc === undefined || !this.receivedDocNames.has(fileId))) {
      return;
    }
    const noteState = noteDoc === undefined ? null : Y.encodeStateAsUpdate(noteDoc);
    const bytes = await this.readRemoteContent(fileId);
    const hash = hashBytes(bytes);
    const existingStamp = this.options.localFolder.readStamp(path);
    if (existingStamp !== null && hashBytes(await this.options.localFolder.readBytes(path)) === hash) {
      this.saveSyncedFile({ fileId, path, hash, stamp: existingStamp, noteState });
      return;
    }
    if (!(await this.freePath(path))) {
      return;
    }
    const stamp = await this.options.localFolder.writeBytes(path, bytes);
    this.saveSyncedFile({ fileId, path, hash, stamp, noteState });
    this.options.log(`Received new file: ${path}`);
  }

  /** Returns false when a local file that is not synced holds the path and must stay there. */
  private async freePath(path: string): Promise<boolean> {
    if (this.options.localFolder.readStamp(path) === null) {
      return true;
    }
    if (this.options.isDownloadOnly) {
      this.logProblem(`Skipped ${path}: a different local file has this path`);
      return false;
    }
    const conflictPath = await this.options.localFolder.moveAside(path);
    this.options.log(`Conflict: another device has a different ${path}, and the local file is now ${conflictPath}`);
    return true;
  }

  private async applyRemoteContents(): Promise<void> {
    const attachmentHashes = getAttachmentHashes(this.folderDoc);
    for (const syncedFile of [...this.syncedFiles.values()]) {
      const { fileId, path, hash, noteState } = syncedFile;
      const isChanged = noteState === null ? attachmentHashes.get(fileId) !== hash : this.changedNoteIds.has(fileId);
      if (isChanged) {
        await this.logFailure(path, () => this.updateLocalFile(syncedFile));
      }
    }
  }

  private async updateLocalFile(syncedFile: SyncedFile): Promise<void> {
    const { fileId, path } = syncedFile;
    const noteDoc = this.noteDocs.get(fileId);
    // Read before the first await, so an edit that arrives during the write marks the note as changed again.
    const noteState = noteDoc === undefined ? null : Y.encodeStateAsUpdate(noteDoc);
    this.changedNoteIds.delete(fileId);
    let isUpdated = false;
    try {
      const bytes = await this.readRemoteContent(fileId, noteState);
      const hash = hashBytes(bytes);
      const fileStamp = this.options.localFolder.readStamp(path);
      if (hash === syncedFile.hash) {
        this.saveSyncedFile({ ...syncedFile, noteState });
        isUpdated = true;
        return;
      }
      if (fileStamp === null || (await this.isChangedLocally(syncedFile, fileStamp))) {
        if (this.options.isDownloadOnly) {
          this.logProblem(`Skipped ${path}: it changed on this device and on another device`);
        }
        return;
      }
      const stamp = await this.options.localFolder.writeBytes(path, bytes);
      this.saveSyncedFile({ ...syncedFile, hash, stamp, noteState });
      this.options.log(`Received change: ${path}`);
      isUpdated = true;
    } finally {
      if (!isUpdated && noteDoc !== undefined) {
        this.changedNoteIds.add(fileId);
      }
    }
  }

  private async readRemoteContent(fileId: string, noteState: Uint8Array | null = null): Promise<Uint8Array<ArrayBuffer>> {
    if (noteState !== null) {
      const noteDoc = new Y.Doc();
      Y.applyUpdate(noteDoc, noteState);
      return encodeNoteText(noteDoc);
    }
    const loadedNoteDoc = this.noteDocs.get(fileId);
    if (loadedNoteDoc !== undefined) {
      return encodeNoteText(loadedNoteDoc);
    }
    return this.options.blobClient.downloadBlob(getAttachmentHashes(this.folderDoc).get(fileId)!);
  }

  private async isChangedLocally(syncedFile: SyncedFile, fileStamp: FileStamp): Promise<boolean> {
    if (isSameStamp(fileStamp, syncedFile.stamp)) {
      return false;
    }
    return hashBytes(await this.options.localFolder.readBytes(syncedFile.path)) !== syncedFile.hash;
  }

  private isPathAllowed(path: string): boolean {
    const isAllowed = isSyncablePath(path);
    if (!isAllowed) {
      this.logProblem(`Skipped ${path}: this path is not allowed`);
    }
    return isAllowed;
  }

  private saveFolderState(): void {
    if (!this.isFolderStateSaved) {
      this.options.syncedFileStore.saveFolderState(Y.encodeStateAsUpdate(this.folderDoc));
      this.isFolderStateSaved = true;
    }
  }

  private saveSyncedFile(syncedFile: SyncedFile): void {
    this.options.syncedFileStore.saveSyncedFile(syncedFile);
    this.syncedFiles.set(syncedFile.fileId, syncedFile);
  }

  private removeSyncedFile(fileId: string): void {
    this.options.syncedFileStore.removeSyncedFile(fileId);
    this.syncedFiles.delete(fileId);
  }

  /** One file that fails must not hold back the others, and the next pass tries it again. */
  private async logFailure(path: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logProblem(`Failed ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Logs a problem once, because each pass finds it again. */
  private logProblem(problem: string): void {
    if (!this.loggedProblems.has(problem)) {
      this.loggedProblems.add(problem);
      this.options.log(problem);
    }
  }
}

function isSettled({ modifiedMillis }: FileStamp): boolean {
  // A time in the future, from a wrong clock, must not hold the file back forever.
  return Math.abs(Date.now() - modifiedMillis) >= SETTLE_MILLIS;
}

function encodeNoteText(noteDoc: Y.Doc): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(getNoteText(noteDoc).toString());
}

/** Throws on bytes that are not UTF-8, because the note would lose them on every device. */
function decodeNoteText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
