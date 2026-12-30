import { type DiskChange, isNotePath, isWholeFolderLost } from "@obsidian-collab/protocol";
import { downloadBlob } from "./blob-transfer";
import type { LocalChangeSender } from "./local-change-sender";
import type { LocalFile, LocalFileRecords } from "./local-file-records";
import { LocalFileChangedError, type LocalFolder } from "./local-folder";
import type { SyncedDocs } from "./synced-docs";
import type { WorkQueue } from "./work-queue";

export type LocalFileWriterOptions = {
  localFolder: LocalFolder;
  localFileRecords: LocalFileRecords;
  syncedDocs: SyncedDocs;
  diskQueue: WorkQueue;
  secret: string;
  /** Null on a receive-only device. A file that changed on that device then stays as it is. */
  localChangeSender: LocalChangeSender | null;
  onDownloadWaiting: (fileId: string) => void;
  /** Called when no synced file is on the disk any more. New files wait until LocalChangeSender found out why. */
  onFilesGone: () => void;
};

/** Makes the local folder equal to the synced docs. It replaces, moves or trashes a file only when the records explain its content. */
export class LocalFileWriter {
  private readonly localFolder: LocalFolder;
  private readonly localFileRecords: LocalFileRecords;
  private readonly syncedDocs: SyncedDocs;
  private readonly localChangeSender: LocalChangeSender | null;

  constructor(private readonly options: LocalFileWriterOptions) {
    this.localFolder = options.localFolder;
    this.localFileRecords = options.localFileRecords;
    this.syncedDocs = options.syncedDocs;
    this.localChangeSender = options.localChangeSender;
  }

  /** The disk change can be outdated, because other work may have run since it was planned. */
  async applyDiskChange(diskChange: DiskChange): Promise<void> {
    switch (diskChange.kind) {
      case "create":
        return this.createFile(diskChange.fileId, diskChange.path);
      case "rename":
        return this.renameLocalFile(diskChange.fileId, diskChange.fromPath, diskChange.toPath);
      case "delete":
        return this.trashDeletedFile(diskChange.fileId);
    }
  }

  async writeNoteText(fileId: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    const newText = this.syncedDocs.getContent(fileId);
    if (file === undefined || newText === undefined || newText === file.content || this.syncedDocs.isOpenInEditor(fileId)) {
      return;
    }
    const localText = await this.localFolder.readContent(file.path);
    if (localText === null) {
      return;
    }
    if (localText !== file.content) {
      await this.localChangeSender?.sendFile(file.path);
      return;
    }
    if (newText === "") {
      await this.localFolder.copyTextToTrash(file.path, localText);
    }
    await this.write(fileId, { path: file.path, content: newText }, () =>
      this.localFolder.replaceNoteText(file.path, localText, newText),
    );
  }

  async downloadAttachment(fileId: string, serverUrl: string): Promise<void> {
    const hash = this.syncedDocs.getContent(fileId);
    if (hash === undefined || hash === this.localFileRecords.getFile(fileId)?.content) {
      return;
    }
    const bytes = await downloadBlob(serverUrl, this.options.secret, hash);
    await this.options.diskQueue.run(() => this.writeAttachment(fileId, hash, bytes));
  }

  /** Finds out how far a write came when the app was killed during it. */
  async recoverUnfinishedWrite(fileId: string, unfinishedWrite: LocalFile): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (file !== undefined && file.path !== unfinishedWrite.path) {
      const isMoved = this.localFolder.hasFile(unfinishedWrite.path) && !this.localFolder.hasFile(file.path);
      if (isMoved) {
        await this.localFileRecords.finishWrite(fileId);
      } else {
        await this.localFileRecords.cancelWrite(fileId);
      }
      return;
    }
    const localContent = await this.localFolder.readContent(unfinishedWrite.path);
    if (localContent === unfinishedWrite.content) {
      await this.localFileRecords.finishWrite(fileId);
      return;
    }
    if (localContent === null || localContent === file?.content) {
      await this.localFileRecords.cancelWrite(fileId);
      return;
    }
    // Neither the old nor the new content means that the write was cut off. Without a record, the file is written again.
    await this.localFolder.trashFile(unfinishedWrite.path);
    await this.localFileRecords.removeFile(fileId);
  }

  private async createFile(fileId: string, path: string): Promise<void> {
    const content = this.syncedDocs.getContent(fileId);
    if (!this.isStillMissing(fileId, path) || content === undefined || (await this.areFilesGone())) {
      return;
    }
    const localContent = await this.localFolder.readContent(path);
    if (localContent === content) {
      await this.localFileRecords.saveFile(fileId, { path, content });
      return;
    }
    if (localContent !== null) {
      if (this.localChangeSender === null) {
        return;
      }
      await this.localChangeSender.keepAsConflict(path);
    }
    if (!isNotePath(path)) {
      this.options.onDownloadWaiting(fileId);
      return;
    }
    await this.write(fileId, { path, content }, () => this.localFolder.createNote(path, content));
  }

  /** A new file in a folder that was just moved away would look like proof that a person deleted all the others. */
  private async areFilesGone(): Promise<boolean> {
    const knownPaths = [...this.localFileRecords.listFiles().values()].map(({ path }) => path);
    const canBeLost = this.localChangeSender !== null && isWholeFolderLost(knownPaths.length, knownPaths.length);
    if (!canBeLost || (await this.localFolder.hasAnyFileOnDisk(knownPaths))) {
      return false;
    }
    this.options.onFilesGone();
    return true;
  }

  private isStillMissing(fileId: string, path: string): boolean {
    const isSyncedAtPath = this.syncedDocs.findPath(fileId) === path;
    return isSyncedAtPath && this.localFileRecords.getFile(fileId) === undefined && this.localFileRecords.findFileId(path) === undefined;
  }

  private async renameLocalFile(fileId: string, fromPath: string, toPath: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (file?.path !== fromPath || !this.localFolder.hasFile(fromPath) || this.localFileRecords.findFileId(toPath) !== undefined) {
      return;
    }
    if (this.localFolder.hasFile(toPath)) {
      if (this.localChangeSender === null) {
        return;
      }
      await this.localChangeSender.keepAsConflict(toPath);
    }
    await this.write(fileId, { path: toPath, content: file.content }, () => this.localFolder.moveFile(fromPath, toPath));
  }

  private async trashDeletedFile(fileId: string): Promise<void> {
    const file = this.localFileRecords.getFile(fileId);
    if (file === undefined || this.syncedDocs.hasFile(fileId)) {
      return;
    }
    const localContent = await this.localFolder.readContent(file.path);
    const isLocalEditUnsent =
      localContent !== file.content || this.localFileRecords.hasUnsentEdit(fileId) || this.syncedDocs.hasUnconfirmedEdit(fileId);
    if (localContent !== null && !isLocalEditUnsent) {
      await this.localFolder.trashFile(file.path);
    }
    await this.localFileRecords.removeFile(fileId);
    if (localContent !== null && isLocalEditUnsent) {
      await this.localChangeSender?.sendFile(file.path);
    }
  }

  private async writeAttachment(fileId: string, hash: string, bytes: ArrayBuffer): Promise<void> {
    if (this.syncedDocs.getContent(fileId) !== hash) {
      return;
    }
    const file = this.localFileRecords.getFile(fileId);
    if (file === undefined) {
      await this.createAttachment(fileId, hash, bytes);
      return;
    }
    await this.write(fileId, { path: file.path, content: hash }, () =>
      this.localFolder.replaceAttachment(file.path, file.content, bytes),
    );
  }

  private async createAttachment(fileId: string, hash: string, bytes: ArrayBuffer): Promise<void> {
    const path = this.syncedDocs.findPath(fileId);
    if (path === undefined || !this.isStillMissing(fileId, path) || (await this.areFilesGone())) {
      return;
    }
    if (this.localFolder.hasFile(path)) {
      await this.createFile(fileId, path);
      return;
    }
    await this.write(fileId, { path, content: hash }, () => this.localFolder.createAttachment(path, bytes));
  }

  private async write(fileId: string, newFile: LocalFile, changeVault: () => Promise<void>): Promise<void> {
    await this.localFileRecords.startWrite(fileId, newFile, this.mayHoldUnsentEdit(fileId, newFile));
    try {
      await changeVault();
    } catch (error) {
      if (error instanceof LocalFileChangedError) {
        // The vault event of that change, or the start of the sync, sends it.
        await this.localFileRecords.cancelWrite(fileId);
        return;
      }
      await this.recoverUnfinishedWrite(fileId, newFile);
      throw error;
    }
    await this.localFileRecords.finishWrite(fileId);
  }

  /** The note doc can hold text that a person typed in the editor and that the relay does not have. */
  private mayHoldUnsentEdit(fileId: string, newFile: LocalFile): boolean {
    const oldFile = this.localFileRecords.getFile(fileId);
    const isTextChange = oldFile !== undefined && isNotePath(newFile.path) && oldFile.content !== newFile.content;
    const isUnreceivedChange = isTextChange && !this.syncedDocs.isNoteReceived(fileId);
    return isUnreceivedChange || this.localFileRecords.hasUnsentEdit(fileId) || this.syncedDocs.hasUnconfirmedEdit(fileId);
  }
}
