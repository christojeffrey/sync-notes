import { Notice } from "obsidian";
import {
  addAttachment,
  addFile,
  changeAttachmentHash,
  deleteFile,
  findFreeConflictPath,
  getAttachmentHashes,
  isNotePath,
  renameFile,
} from "@obsidian-collab/protocol";
import { hashBytes, uploadBlob } from "./blob-transfer";
import type { LocalFile, LocalFileRecords } from "./local-file-records";
import type { LocalFolder } from "./local-folder";
import type { SyncedDocs } from "./synced-docs";
import { mergeTextChange } from "./text-merge";
import type { WorkQueue } from "./work-queue";

/** More missing files than this after a start mean that the folder was lost, not that a person deleted them. */
const MAX_DELETES_WHILE_CLOSED = 20;
/** A folder with at least this many notes counts as lost when all of them are missing after a start. */
const MIN_NOTES_IN_LOST_FOLDER = 3;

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

/** Copies what changed in the local folder to the synced docs and the relay. It is the only class that does this for files, so a receive-only device has none. */
export class LocalChangeSender {
  private readonly localFolder: LocalFolder;
  private readonly localFileRecords: LocalFileRecords;
  private readonly syncedDocs: SyncedDocs;
  /** The paths of new or changed attachments that wait for an upload, which needs a connection. */
  private readonly waitingUploadPaths = new Set<string>();
  private readonly fileIdsDeletedWhileClosed = new Set<string>();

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
    if (fileId === undefined) {
      await this.sendNewNote(path, text);
      return;
    }
    await this.sendNoteChange(fileId, path, text);
  }

  /** `newPath` is null when the file left the shared folder. */
  async sendRename(oldPath: string, newPath: string | null): Promise<void> {
    const fileId = this.localFileRecords.findFileId(oldPath);
    const isSameKind = newPath !== null && isNotePath(newPath) === isNotePath(oldPath);
    // A file at the old path means that the event is about a rename that this plugin made, or that a later file took the path.
    const isMoved = isSameKind && fileId !== undefined && !this.localFolder.hasFile(oldPath) && this.localFileRecords.findFileId(newPath) === undefined;
    if (isMoved) {
      await this.moveSyncedFile(fileId, newPath);
    } else {
      await this.sendDelete(oldPath);
    }
    if (newPath !== null) {
      await this.sendFile(newPath);
    }
  }

  async sendDelete(path: string): Promise<void> {
    const fileId = this.localFileRecords.findFileId(path);
    if (fileId === undefined) {
      return;
    }
    // Some programs save a file by deleting it and creating it again.
    if (this.localFolder.hasFile(path)) {
      await this.sendFile(path);
      return;
    }
    await this.syncedDocs.changeFolder((folderDoc) => deleteFile(folderDoc, fileId));
    await this.localFileRecords.removeFile(fileId);
  }

  /** Sends the renames and finds the deletes that happened while the plugin did not run. */
  async findMissingFiles(): Promise<void> {
    const localPaths = new Set(this.localFolder.listPaths());
    const missingFiles = new Map([...this.localFileRecords.listFiles()].filter(([, { path }]) => !localPaths.has(path)));
    for (const fileId of [...missingFiles.keys()].filter((missingFileId) => !this.syncedDocs.hasFile(missingFileId))) {
      missingFiles.delete(fileId);
      await this.localFileRecords.removeFile(fileId);
    }
    if (missingFiles.size === 0) {
      return;
    }
    for (const [fileId, newPath] of await this.findMovedFiles(missingFiles, localPaths)) {
      missingFiles.delete(fileId);
      await this.moveSyncedFile(fileId, newPath);
    }
    if (!this.isFolderLost(missingFiles)) {
      missingFiles.forEach((_file, fileId) => this.fileIdsDeletedWhileClosed.add(fileId));
      return;
    }
    new Notice(`Collab: ${missingFiles.size} files were missing from this device, so Collab restores them and deletes nothing.`, 0);
    for (const fileId of missingFiles.keys()) {
      await this.localFileRecords.removeFile(fileId);
    }
  }

  /** Waits for the relay's state of the file, because an edit of another device wins over the delete. */
  async sendDeleteMadeWhileClosed(fileId: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (!this.fileIdsDeletedWhileClosed.delete(fileId) || file === undefined) {
      return;
    }
    if (this.syncedDocs.getContent(fileId) === file.content) {
      await this.sendDelete(file.path);
      return;
    }
    if (!this.localFolder.hasFile(file.path)) {
      await this.localFileRecords.removeFile(fileId);
    }
  }

  listAttachmentIdsDeletedWhileClosed(): string[] {
    const attachmentHashes = getAttachmentHashes(this.syncedDocs.folderDoc);
    return [...this.fileIdsDeletedWhileClosed].filter((fileId) => attachmentHashes.has(fileId));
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
    if (!this.syncedDocs.hasFile(fileId)) {
      await this.localFileRecords.removeFile(fileId);
      await this.sendNewNote(path, text);
      return;
    }
    // The editor already sent this text while the person typed it.
    if (this.syncedDocs.isOpenInEditor(fileId)) {
      await this.localFileRecords.saveFile(fileId, { path, content: text });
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
    if (this.syncedDocs.getContent(missingFileId) === content) {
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

  private isFolderLost(missingFiles: ReadonlyMap<string, LocalFile>): boolean {
    if (missingFiles.size > MAX_DELETES_WHILE_CLOSED) {
      return true;
    }
    const noteCountsByFolder = countNotesByFolder(this.localFileRecords.listFiles().values());
    const missingNoteCountsByFolder = countNotesByFolder(missingFiles.values());
    return [...missingNoteCountsByFolder].some(
      ([folderPath, missingNoteCount]) => missingNoteCount >= MIN_NOTES_IN_LOST_FOLDER && missingNoteCount === noteCountsByFolder.get(folderPath),
    );
  }
}

function countNotesByFolder(files: Iterable<LocalFile>): Map<string, number> {
  const noteCountsByFolder = new Map<string, number>();
  for (const { path } of files) {
    if (isNotePath(path)) {
      const folderPath = path.slice(0, path.length - getFileName(path).length);
      noteCountsByFolder.set(folderPath, (noteCountsByFolder.get(folderPath) ?? 0) + 1);
    }
  }
  return noteCountsByFolder;
}

function getFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
