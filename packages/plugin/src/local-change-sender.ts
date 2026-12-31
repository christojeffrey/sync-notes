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
} from "@sync-notes/protocol";
import { type BlobTransfer, hashBytes } from "./blob-transfer";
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
  blobTransfer: BlobTransfer;
  onUploadWaiting: () => void;
  /** Called when no synced file is on the disk any more. New files wait until sendDeletes found out why. */
  onFilesGone: () => void;
};

/**
 * Copies what changed in the local folder to the synced docs and the server. It is the only class that does this for files, so a download-only device has none.
 * A change waits on disk until the server has sent its version of the file. Otherwise this device could not tell whether another device changed or deleted it too.
 */
export class LocalChangeSender {
  private readonly localFolder: LocalFolder;
  private readonly localFileRecords: LocalFileRecords;
  private readonly syncedDocs: SyncedDocs;
  /** The paths of new or changed attachments that wait for an upload, which needs a connection. */
  private readonly waitingUploadPaths = new Set<string>();
  /** The notes that changed on disk and wait for the server's version. */
  private readonly waitingNotePaths = new Set<string>();
  /** The notes that were deleted without a connection and wait for the server's version. */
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
    if (!this.syncedDocs.isFolderReceived || (await this.areFilesGone())) {
      this.waitingNotePaths.add(path);
      return;
    }
    await this.sendNewNote(path, text);
  }

  /** The old path can stay in the records, and then the search for missing files deletes it. */
  async sendRename(oldPath: string, newPath: string): Promise<void> {
    const fileId = this.localFileRecords.findFileId(oldPath);
    const file = fileId === undefined ? undefined : this.localFileRecords.getFile(fileId);
    // A file at the old path means that the event is about a rename that this plugin made, or that a later file took the path.
    const isOldPathTaken = this.localFolder.hasFile(oldPath);
    const isSameKind = isNotePath(newPath) === isNotePath(oldPath);
    const isNewPathFree = this.localFileRecords.findFileId(newPath) === undefined;
    if (isOldPathTaken) {
      await this.sendFile(oldPath);
    } else if (this.syncedDocs.isFolderReceived && fileId !== undefined && file !== undefined && isSameKind && isNewPathFree) {
      await this.moveSyncedFile(fileId, { path: newPath, content: file.content });
    } else {
      await this.rememberDelete(oldPath);
    }
    await this.sendFile(newPath);
  }

  /** A new file in a folder that was just moved away would look like proof that a person deleted all the others. */
  async areFilesGone(): Promise<boolean> {
    const knownPaths = [...this.localFileRecords.listFiles().values()].map(({ path }) => path);
    const canBeLost = isWholeFolderLost(knownPaths.length, knownPaths.length);
    if (!canBeLost || (await this.localFolder.hasAnyFileOnDisk(knownPaths))) {
      return false;
    }
    this.options.onFilesGone();
    return true;
  }

  async rememberDelete(path: string): Promise<void> {
    const fileId = this.localFileRecords.findFileId(path);
    if (fileId !== undefined) {
      await this.localFileRecords.saveContentAtDelete(fileId, this.syncedDocs.getContent(fileId));
    }
  }

  /** Runs after the server sent the folder doc. A note whose text it has not sent yet waits. */
  async sendDeletes(): Promise<void> {
    this.waitingDeleteIds.clear();
    const isAttachment = (fileId: string) => getAttachmentHashes(this.syncedDocs.folderDoc).has(fileId);
    for (const fileId of await this.findDeletedFiles()) {
      if (isAttachment(fileId) || this.syncedDocs.isNoteReceived(fileId)) {
        await this.sendDeleteOfUnchangedFile(fileId);
      } else {
        this.waitingDeleteIds.add(fileId);
      }
    }
  }

  /** Sends what waited for the server's version of this note. */
  async sendWaitingNote(fileId: string): Promise<void> {
    if (!this.syncedDocs.hasFile(fileId)) {
      return;
    }
    if (this.waitingDeleteIds.delete(fileId)) {
      await this.sendDeleteOfUnchangedFile(fileId);
    }
    const path = this.localFileRecords.getFile(fileId)?.path ?? this.syncedDocs.findPath(fileId);
    if (path === undefined || !this.waitingNotePaths.delete(path)) {
      return;
    }
    try {
      await this.sendFile(path);
    } catch (error) {
      this.waitingNotePaths.add(path);
      throw error;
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
    new Notice(`Sync Notes: ${emptiedFiles.length} files were empty on this device, so Sync Notes restores their content.`, 0);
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
    for (const [fileId, movedFile] of await this.findMovedFiles(missingFiles, localPaths)) {
      missingFiles.delete(fileId);
      await this.moveSyncedFile(fileId, movedFile);
    }
    const isFolderLost = !this.localFolder.exists || isWholeFolderLost(missingFiles.size, this.localFileRecords.listFiles().size);
    if (missingFiles.size === 0 || !isFolderLost) {
      return [...missingFiles.keys()];
    }
    new Notice(`Sync Notes: all ${missingFiles.size} shared files were missing from this device, so Sync Notes restores them and deletes nothing.`, 0);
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
    const contentAtDelete = this.localFileRecords.getContentAtDelete(fileId) ?? file.content;
    if (this.syncedDocs.getContent(fileId) === contentAtDelete) {
      await this.syncedDocs.changeFolder((folderDoc) => deleteFile(folderDoc, fileId));
      await this.localFileRecords.removeFile(fileId);
      return;
    }
    // Without a record, the file comes back with the change of the other device.
    await this.localFileRecords.removeFile(fileId);
  }

  /** Moves a local file that differs from the synced file at its path, so that both stay. */
  async keepAsConflict(path: string): Promise<void> {
    const takenPaths = new Set([...this.syncedDocs.listFilePaths().values(), ...this.localFolder.listPaths()]);
    const conflictPath = findFreeConflictPath(path, takenPaths);
    await this.localFolder.moveFile(path, conflictPath);
    await this.sendFile(conflictPath);
  }

  /** Uploads before it changes the folder doc, so another device never sees a hash that the server does not have. */
  async uploadAttachment(path: string): Promise<void> {
    const { diskQueue, blobTransfer } = this.options;
    const attachment = await diskQueue.run(() => this.readAttachmentToSend(path));
    if (attachment === null) {
      return;
    }
    await blobTransfer.uploadBlob(attachment.hash, attachment.bytes);
    await diskQueue.run(() => this.addUploadedAttachment(path, attachment.hash));
  }

  /** Returns null when the server needs nothing from this device, for example because the file is already gone. */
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
    if (attachment.fileId === undefined && (await this.areFilesGone())) {
      this.waitingUploadPaths.add(path);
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
      await this.localFileRecords.saveContentAtDelete(fileId, undefined);
      return;
    }
    if (this.syncedDocs.isFolderReceived && !this.syncedDocs.hasFile(fileId)) {
      await this.localFileRecords.removeFile(fileId);
      await this.sendNewNote(path, text);
      return;
    }
    const isReceived = this.syncedDocs.isNoteReceived(fileId);
    // An open editor puts the text in the note doc while the person types it, before the file changes. A file that was deleted and created again has other text.
    const isOpenInEditor = this.syncedDocs.isOpenInEditor(fileId) && this.localFileRecords.getContentAtDelete(fileId) === undefined;
    if (isOpenInEditor || (!isReceived && this.syncedDocs.getContent(fileId) === text)) {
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

  private async moveSyncedFile(fileId: string, movedFile: LocalFile): Promise<void> {
    await this.syncedDocs.changeFolder((folderDoc) => renameFile(folderDoc, fileId, movedFile.path));
    await this.localFileRecords.saveFile(fileId, movedFile);
  }

  /** Finds the new path of each missing file by its content, which can be text that Obsidian saved only after the move. An empty file has no content to know it by. */
  private async findMovedFiles(missingFiles: ReadonlyMap<string, LocalFile>, localPaths: ReadonlySet<string>): Promise<Map<string, LocalFile>> {
    const recordedPaths = new Set([...this.localFileRecords.listFiles().values()].map(({ path }) => path));
    const newPathsByContent = new Map<string, string[]>();
    for (const newPath of localPaths) {
      const content = recordedPaths.has(newPath) ? "" : await this.localFolder.readContent(newPath);
      if (content !== null && content !== "") {
        newPathsByContent.set(content, [...(newPathsByContent.get(content) ?? []), newPath]);
      }
    }
    const movedFiles = new Map<string, LocalFile>();
    const takenPaths = new Set<string>();
    for (const [fileId, { path, content }] of missingFiles) {
      const contents = new Set([content, this.localFileRecords.getContentAtDelete(fileId) ?? content]);
      const candidates = [...contents]
        .flatMap((possibleContent) => (newPathsByContent.get(possibleContent) ?? []).map((newPath) => ({ path: newPath, content: possibleContent })))
        .filter((candidate) => isNotePath(candidate.path) === isNotePath(path) && !takenPaths.has(candidate.path));
      const movedFile = candidates.find((candidate) => getFileName(candidate.path) === getFileName(path)) ?? candidates[0];
      if (movedFile !== undefined) {
        movedFiles.set(fileId, movedFile);
        takenPaths.add(movedFile.path);
      }
    }
    return movedFiles;
  }
}

function getFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
