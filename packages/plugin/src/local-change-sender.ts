import { Notice } from "obsidian";
import {
  addAttachment,
  addFile,
  areEmptyFilesDamaged,
  changeAttachmentHash,
  deleteFile,
  findFreeConflictPath,
  getAttachmentHashes,
  isNotePath,
  isWholeFolderLost,
  renameFile,
} from "@obsidian-collab/protocol";
import { hashBytes, uploadBlob } from "./blob-transfer";
import type { LocalFile, LocalFileRecords } from "./local-file-records";
import type { LocalFolder } from "./local-folder";
import type { SyncedDocs } from "./synced-docs";
import { mergeTextChange } from "./text-merge";
import type { WorkQueue } from "./work-queue";

type AttachmentToSend = {
  fileId: string | undefined;
  hash: string;
  bytes: ArrayBuffer;
};

export type LocalChangeSenderOptions = {
  localFolder: LocalFolder;
  localFileRecords: LocalFileRecords;
  syncedDocs: SyncedDocs;
  diskQueue: WorkQueue;
  secret: string;
  onUploadWaiting: () => void;
};

/**
 * Copies what changed in the local folder to the synced docs and the relay. It is the only class that does this for files, so a receive-only device has none.
 * A change waits on disk until the relay has sent its version of the file. Otherwise this device could not tell whether another device changed or deleted it too.
 */
export class LocalChangeSender {
  private readonly localFolder: LocalFolder;
  private readonly localFileRecords: LocalFileRecords;
  private readonly syncedDocs: SyncedDocs;
  /** The paths of new or changed attachments that wait for an upload, which needs a connection. */
  private readonly waitingUploadPaths = new Set<string>();
  /** The notes that changed on disk and wait for the relay's version. */
  private readonly waitingNotePaths = new Set<string>();
  /** What the synced file held when a person deleted the local one, by file id. */
  private readonly contentsAtDelete = new Map<string, string | undefined>();
  /** The notes that were deleted without a connection and wait for the relay's version. */
  private readonly waitingDeleteIds = new Set<string>();

  constructor(private readonly options: LocalChangeSenderOptions) {
    this.localFolder = options.localFolder;
    this.localFileRecords = options.localFileRecords;
    this.syncedDocs = options.syncedDocs;
  }

  get waitingUploadCount(): number {
    return this.waitingUploadPaths.size;
  }

  takeWaitingUploadPaths(): string[] {
    const paths = [...this.waitingUploadPaths];
    this.waitingUploadPaths.clear();
    return paths;
  }

  takeWaitingNotePaths(): string[] {
    const paths = [...this.waitingNotePaths];
    this.waitingNotePaths.clear();
    return paths;
  }

  addWaitingUpload(path: string): void {
    this.waitingUploadPaths.add(path);
    this.options.onUploadWaiting();
  }

  /** Sends a new file at this path, or the change of a file that this device already had there. */
  async sendFile(path: string): Promise<void> {
    if (!isNotePath(path)) {
      this.addWaitingUpload(path);
      return;
    }
    const text = await this.localFolder.readContent(path);
    if (text === null) {
      return;
    }
    const fileId = this.localFileRecords.findFileId(path);
    if (fileId !== undefined) {
      await this.sendNoteChange(fileId, path, text);
      return;
    }
    if (!this.syncedDocs.isFolderReceived) {
      this.waitingNotePaths.add(path);
      return;
    }
    await this.sendNewNote(path, text);
  }

  /** The old path can stay in the records, and then the search for missing files deletes it. */
  async sendRename(oldPath: string, newPath: string): Promise<void> {
    const fileId = this.localFileRecords.findFileId(oldPath);
    // A file at the old path means that the event is about a rename that this plugin made, or that a later file took the path.
    const isOldPathTaken = this.localFolder.hasFile(oldPath);
    const isSameKind = isNotePath(newPath) === isNotePath(oldPath);
    const isNewPathFree = this.localFileRecords.findFileId(newPath) === undefined;
    if (isOldPathTaken) {
      await this.sendFile(oldPath);
    } else if (this.syncedDocs.isFolderReceived && fileId !== undefined && isSameKind && isNewPathFree) {
      await this.moveSyncedFile(fileId, newPath);
    }
    await this.sendFile(newPath);
  }

  /** Lets sendDeletes notice an edit of another device that arrives between the delete and its sending. */
  rememberDelete(path: string): void {
    const fileId = this.localFileRecords.findFileId(path);
    if (fileId !== undefined) {
      this.contentsAtDelete.set(fileId, this.syncedDocs.getContent(fileId));
    }
  }

  /** Sends the deletes that a person made just now, while this device is connected. */
  async sendDeletes(): Promise<void> {
    // The next connection finds these deletes again and compares them with the relay's version.
    if (!this.syncedDocs.isFolderReceived) {
      return;
    }
    for (const fileId of await this.findDeletedFiles()) {
      const isEditedSince = this.contentsAtDelete.has(fileId) && this.contentsAtDelete.get(fileId) !== this.syncedDocs.getContent(fileId);
      if (isEditedSince) {
        // Without a record, the file comes back with the edit.
        await this.localFileRecords.removeFile(fileId);
      } else {
        await this.sendDelete(fileId);
      }
    }
    this.contentsAtDelete.clear();
  }

  /** Sends the deletes that were made without a connection, except those of files that another device changed. */
  async sendOfflineDeletes(): Promise<void> {
    this.waitingDeleteIds.clear();
    this.contentsAtDelete.clear();
    const isAttachment = (fileId: string) => getAttachmentHashes(this.syncedDocs.folderDoc).has(fileId);
    for (const fileId of await this.findDeletedFiles()) {
      if (isAttachment(fileId) || this.syncedDocs.isNoteReceived(fileId)) {
        await this.sendDeleteOfUnchangedFile(fileId);
      } else {
        this.waitingDeleteIds.add(fileId);
      }
    }
  }

  /** Sends what waited for the relay's version of this note. */
  async sendWaitingNote(fileId: string): Promise<void> {
    if (!this.syncedDocs.hasFile(fileId)) {
      return;
    }
    if (this.waitingDeleteIds.delete(fileId)) {
      await this.sendDeleteOfUnchangedFile(fileId);
    }
    const file = this.localFileRecords.getFile(fileId);
    if (file !== undefined && this.localFileRecords.hasUnsentEdit(fileId)) {
      await this.localFileRecords.saveFile(fileId, file);
    }
    const path = file?.path ?? this.syncedDocs.findPath(fileId);
    if (path !== undefined && this.waitingNotePaths.delete(path)) {
      await this.sendFile(path);
    }
  }

  /** Lets the synced content return to files that lost theirs while the plugin did not run. */
  async restoreEmptiedFiles(): Promise<void> {
    const emptiedFiles: [string, LocalFile][] = [];
    for (const [fileId, { path, content }] of this.localFileRecords.listFiles()) {
      const localContent = this.localFolder.isEmptyFile(path) ? await this.localFolder.readContent(path) : null;
      if (localContent !== null && localContent !== content) {
        emptiedFiles.push([fileId, { path, content: localContent }]);
      }
    }
    if (!areEmptyFilesDamaged(emptiedFiles.length)) {
      return;
    }
    new Notice(`Collab: ${emptiedFiles.length} files were empty on this device, so Collab restores their content.`, 0);
    for (const [fileId, emptiedFile] of emptiedFiles) {
      await this.localFileRecords.saveFile(fileId, emptiedFile);
    }
  }

  /** Sends the renames that it finds, and returns the ids of the files that were deleted. */
  private async findDeletedFiles(): Promise<string[]> {
    const localPaths = new Set(this.localFolder.listPaths());
    const missingFiles = new Map([...this.localFileRecords.listFiles()].filter(([, { path }]) => !localPaths.has(path)));
    for (const fileId of [...missingFiles.keys()].filter((missingFileId) => !this.syncedDocs.hasFile(missingFileId))) {
      missingFiles.delete(fileId);
      await this.localFileRecords.removeFile(fileId);
    }
    if (missingFiles.size === 0) {
      return [];
    }
    for (const [fileId, newPath] of await this.findMovedFiles(missingFiles, localPaths)) {
      missingFiles.delete(fileId);
      await this.moveSyncedFile(fileId, newPath);
    }
    const isFolderLost = !this.localFolder.exists || isWholeFolderLost(missingFiles.size, this.localFileRecords.listFiles().size);
    if (!isFolderLost) {
      return [...missingFiles.keys()];
    }
    new Notice(`Collab: all ${missingFiles.size} shared files were missing from this device, so Collab restores them and deletes nothing.`, 0);
    for (const fileId of missingFiles.keys()) {
      await this.localFileRecords.removeFile(fileId);
    }
    return [];
  }

  private async sendDeleteOfUnchangedFile(fileId: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (file === undefined || this.localFolder.hasFile(file.path)) {
      return;
    }
    if (this.syncedDocs.getContent(fileId) === file.content) {
      await this.sendDelete(fileId);
      return;
    }
    // Without a record, the file comes back with the change of the other device.
    await this.localFileRecords.removeFile(fileId);
  }

  private async sendDelete(fileId: string): Promise<void> {
    await this.syncedDocs.changeFolder((folderDoc) => deleteFile(folderDoc, fileId));
    await this.localFileRecords.removeFile(fileId);
  }

  /** Moves a local file that differs from the synced file at its path, so that both stay. */
  async keepAsConflict(path: string): Promise<void> {
    const takenPaths = new Set([...this.syncedDocs.listFilePaths().values(), ...this.localFolder.listPaths()]);
    const conflictPath = findFreeConflictPath(path, takenPaths);
    await this.localFolder.moveFile(path, conflictPath);
    await this.sendFile(conflictPath);
  }

  /** Uploads before it changes the folder doc, so another device never sees a hash that the relay does not have. */
  async uploadAttachment(path: string, serverUrl: string): Promise<void> {
    const { diskQueue, secret } = this.options;
    const attachment = await diskQueue.run(() => this.readAttachmentToSend(path));
    if (attachment === null) {
      return;
    }
    await uploadBlob(serverUrl, secret, attachment.hash, attachment.bytes);
    await diskQueue.run(() => this.addUploadedAttachment(path, attachment.hash));
  }

  /** Returns null when the relay needs nothing from this device, for example because the file is already gone. */
  private async readAttachmentToSend(path: string): Promise<AttachmentToSend | null> {
    const bytes = await this.localFolder.readBytes(path);
    if (bytes === null) {
      return null;
    }
    const hash = await hashBytes(bytes);
    const fileId = this.localFileRecords.findFileId(path);
    if (fileId === undefined) {
      const isTakenOver = await this.takeOverSyncedPath(path, hash);
      return isTakenOver ? null : { fileId, hash, bytes };
    }
    const recordedHash = this.localFileRecords.getFile(fileId)?.content;
    if (hash === recordedHash) {
      return null;
    }
    if (!this.syncedDocs.hasFile(fileId)) {
      await this.localFileRecords.removeFile(fileId);
      return { fileId: undefined, hash, bytes };
    }
    const syncedHash = this.syncedDocs.getContent(fileId);
    if (syncedHash === hash) {
      await this.localFileRecords.saveFile(fileId, { path, content: hash });
      return null;
    }
    if (syncedHash !== undefined && syncedHash !== recordedHash) {
      await this.localFileRecords.removeFile(fileId);
      await this.keepAsConflict(path);
      return null;
    }
    return { fileId, hash, bytes };
  }

  private async addUploadedAttachment(path: string, uploadedHash: string): Promise<void> {
    if (!this.syncedDocs.isFolderReceived) {
      this.addWaitingUpload(path);
      return;
    }
    // A person or another device can change, move or delete the file during the upload.
    const attachment = await this.readAttachmentToSend(path);
    if (attachment === null) {
      return;
    }
    const { fileId = crypto.randomUUID(), hash } = attachment;
    if (hash !== uploadedHash) {
      this.addWaitingUpload(path);
      return;
    }
    await this.syncedDocs.changeFolder((folderDoc) => {
      if (attachment.fileId === undefined) {
        addAttachment(folderDoc, path, hash, fileId);
      } else {
        changeAttachmentHash(folderDoc, fileId, hash);
      }
    });
    await this.localFileRecords.saveFile(fileId, { path, content: hash });
  }

  private async sendNewNote(path: string, text: string): Promise<void> {
    if (await this.takeOverSyncedPath(path, text)) {
      return;
    }
    const fileId = crypto.randomUUID();
    // The text comes before the path, so no device ever sees an empty note in its place.
    await this.syncedDocs.changeText(fileId, text);
    await this.syncedDocs.changeFolder((folderDoc) => addFile(folderDoc, path, fileId));
    await this.localFileRecords.saveFile(fileId, { path, content: text });
  }

  private async sendNoteChange(fileId: string, path: string, text: string): Promise<void> {
    const recordedText = this.localFileRecords.getFile(fileId)?.content;
    if (recordedText === undefined || text === recordedText) {
      return;
    }
    if (this.syncedDocs.isFolderReceived && !this.syncedDocs.hasFile(fileId)) {
      await this.localFileRecords.removeFile(fileId);
      await this.sendNewNote(path, text);
      return;
    }
    const isReceived = this.syncedDocs.isNoteReceived(fileId);
    // An open editor puts the text in the note doc while the person types it, before the file changes.
    const isOpenInEditor = this.syncedDocs.isOpenInEditor(fileId);
    if (!isReceived && (isOpenInEditor || this.syncedDocs.getContent(fileId) === text)) {
      await this.localFileRecords.saveUnsentEdit(fileId, { path, content: text });
      return;
    }
    if (isOpenInEditor) {
      await this.localFileRecords.saveFile(fileId, { path, content: text });
      return;
    }
    if (!isReceived) {
      this.waitingNotePaths.add(path);
      return;
    }
    const mergedText = mergeTextChange(recordedText, text, this.syncedDocs.getText(fileId));
    if (mergedText === null) {
      await this.localFileRecords.removeFile(fileId);
      await this.keepAsConflict(path);
      return;
    }
    await this.syncedDocs.changeText(fileId, mergedText);
    await this.localFileRecords.saveFile(fileId, { path, content: text });
  }

  /** Returns true when the path belongs to a synced file that this device did not have yet, so the local file is not a new one. */
  private async takeOverSyncedPath(path: string, content: string): Promise<boolean> {
    const syncedFiles = [...this.syncedDocs.listFilePaths()];
    const missingFileId = syncedFiles.find(([fileId, syncedPath]) => syncedPath === path && this.localFileRecords.getFile(fileId) === undefined)?.[0];
    if (missingFileId === undefined) {
      return false;
    }
    const syncedContent = this.syncedDocs.getContent(missingFileId);
    if (syncedContent === undefined) {
      this.waitingNotePaths.add(path);
      return true;
    }
    if (syncedContent === content) {
      await this.localFileRecords.saveFile(missingFileId, { path, content });
      return true;
    }
    await this.keepAsConflict(path);
    return true;
  }

  private async moveSyncedFile(fileId: string, newPath: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (file === undefined) {
      return;
    }
    await this.syncedDocs.changeFolder((folderDoc) => renameFile(folderDoc, fileId, newPath));
    await this.localFileRecords.saveFile(fileId, { path: newPath, content: file.content });
  }

  /** Finds the new path of each missing file by its content. An empty file has no content to know it by. */
  private async findMovedFiles(missingFiles: ReadonlyMap<string, LocalFile>, localPaths: ReadonlySet<string>): Promise<Map<string, string>> {
    const recordedPaths = new Set([...this.localFileRecords.listFiles().values()].map(({ path }) => path));
    const newPathsByContent = new Map<string, string[]>();
    for (const newPath of localPaths) {
      const content = recordedPaths.has(newPath) ? "" : await this.localFolder.readContent(newPath);
      if (content !== null && content !== "") {
        newPathsByContent.set(content, [...(newPathsByContent.get(content) ?? []), newPath]);
      }
    }
    const movedFiles = new Map<string, string>();
    for (const [fileId, { path, content }] of missingFiles) {
      const candidatePaths = (newPathsByContent.get(content) ?? []).filter((newPath) => isNotePath(newPath) === isNotePath(path));
      const movedPath = candidatePaths.find((candidatePath) => getFileName(candidatePath) === getFileName(path)) ?? candidatePaths[0];
      if (movedPath !== undefined) {
        movedFiles.set(fileId, movedPath);
        newPathsByContent.set(content, candidatePaths.filter((candidatePath) => candidatePath !== movedPath));
      }
    }
    return movedFiles;
  }
}

function getFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
