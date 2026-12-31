import { type App, type EventRef, Notice, type TAbstractFile, TFile, TFolder } from "obsidian";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  getAttachmentHashes,
  getFilePaths,
  isNotePath,
  toVaultId,
  planDiskChanges,
  renamePathCollisions,
} from "@sync-notes/protocol";
import { LocalChangeSender } from "./local-change-sender";
import { LocalFileRecords } from "./local-file-records";
import { LocalFileWriter } from "./local-file-writer";
import { LocalFolder, listFilesIn } from "./local-folder";
import { BlobTransfer } from "./blob-transfer";
import type { SyncNotesSettings } from "./settings";
import { ServerFileIds } from "./server-file-ids";
import { type ConnectionStatus, SyncConnection } from "./sync-connection";
import { SyncedDocs } from "./synced-docs";
import { QueueStoppedError, WorkQueue } from "./work-queue";

const DISK_WRITE_DELAY_MILLIS = 300;
/** When a folder disappears, its files go one by one, and the plugin must see all of them gone before it judges the deletes. */
const DELETE_DELAY_MILLIS = 1000;
const CURSOR_COLORS = ["#e5484d", "#30a46c", "#0090ff", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#ffc53d"];

export type FolderSyncOptions = {
  app: App;
  settings: SyncNotesSettings;
  password: string;
  onFilesChanged: () => void;
  onStatusChange: (status: SyncStatus) => void;
};

export type SyncStatus =
  | Exclude<ConnectionStatus, { kind: "connected" }>
  | { kind: "syncing"; serverUrl: string; syncedNoteCount: number; noteCount: number }
  | { kind: "transferringAttachments"; serverUrl: string; leftAttachmentCount: number }
  | { kind: "filesFailed"; serverUrl: string; failedFileCount: number }
  | { kind: "synced"; serverUrl: string; noteCount: number; attachmentCount: number }
  | { kind: "joinRefused" };

/**
 * Keeps the files of one vault folder, or of the whole vault, equal to the folder doc, the note docs and the server's blobs.
 * It decides when to sync what: LocalChangeSender does the work from the disk to the docs, and LocalFileWriter the other way.
 */
export class FolderSync {
  private readonly app: App;
  private readonly settings: SyncNotesSettings;
  private readonly connection: SyncConnection;
  private readonly serverFileIds: ServerFileIds;
  private readonly syncedDocs: SyncedDocs;
  private readonly localFolder: LocalFolder;
  private readonly localFileRecords: LocalFileRecords;
  /** Null on a download-only device. */
  private readonly localChangeSender: LocalChangeSender | null;
  private readonly localFileWriter: LocalFileWriter;
  /** Every read and write of the vault runs here, so none of them sees a half-finished change of another. */
  private readonly diskQueue = new WorkQueue();
  /** Uploads and downloads of attachments, kept apart from diskQueue so a slow transfer does not hold back note edits. */
  private readonly transferQueue = new WorkQueue();
  private readonly blobTransfer = new BlobTransfer();
  private readonly noteWriteTimers = new Map<string, number>();
  private deleteTimer: number | undefined;
  private readonly vaultEventRefs: EventRef[] = [];
  private isSyncingFiles = false;
  private isDiskPlanWaiting = false;
  /** True when something changed after the waiting disk plan was queued, so another plan must follow it. */
  private isDiskPlanOutdated = false;
  private isStopped = false;
  /** Null while this device is not connected to the server. */
  private connectedServerUrl: string | null = null;
  private readonly undownloadedFileIds = new Set<string>();
  private runningUploadCount = 0;
  /** The file id of each failed remote change, and the path of each failed local change. */
  private readonly failedFiles = new Set<string>();

  constructor(private readonly options: FolderSyncOptions) {
    this.app = options.app;
    // The settings tab changes its object on each keystroke, also when the person never clicks Connect.
    this.settings = { ...options.settings };
    const { serverUrls, serverKey, vaultName, folderPath, isDownloadOnly } = this.settings;
    const credentials = { vaultName, password: options.password, serverKey };
    this.serverFileIds = new ServerFileIds(serverUrls, credentials, (status) => this.applyConnectionStatus(status));
    this.connection = new SyncConnection(
      serverUrls,
      credentials,
      {
        onDocSynced: (docName, hasServerEveryEdit) => this.applyServerState(docName, hasServerEveryEdit),
        onStatusChange: (status) => this.applyConnectionStatus(status),
      },
      isDownloadOnly ? "downloadOnly" : "sendAndReceive",
    );
    this.syncedDocs = new SyncedDocs({
      connection: this.connection,
      toLocalDatabaseName: (docName) => this.toLocalDatabaseName(`${toVaultId(vaultName)}/${this.docsServerKey}/${docName}`),
      onNoteTextChange: (fileId) => this.scheduleNoteWrite(fileId),
      onLocalNoteEdit: (fileId) => this.saveRecordChange(fileId, this.localFileRecords.markUnsentEdit(fileId)),
    });
    this.localFolder = new LocalFolder(this.app, folderPath);
    this.localFileRecords = new LocalFileRecords(this.toLocalDatabaseName("file-records"));
    const sharedOptions = {
      localFolder: this.localFolder,
      localFileRecords: this.localFileRecords,
      syncedDocs: this.syncedDocs,
      diskQueue: this.diskQueue,
      blobTransfer: this.blobTransfer,
    };
    this.localChangeSender = isDownloadOnly
      ? null
      : new LocalChangeSender({
          ...sharedOptions,
          onUploadWaiting: () => this.startUploads(),
          onFilesGone: () => this.scheduleDeletes(),
        });
    this.localFileWriter = new LocalFileWriter({
      ...sharedOptions,
      localChangeSender: this.localChangeSender,
      onDownloadWaiting: (fileId) => this.startDownload(fileId),
    });
  }

  async start(): Promise<void> {
    await this.localFileRecords.load();
    if (this.hasServerChanged) {
      await this.compareNewServer();
    }
    if (this.isStopped) {
      return;
    }
    await this.syncedDocs.load();
    if (this.isStopped) {
      return;
    }
    const { folderDoc } = this.syncedDocs;
    getFilePaths(folderDoc).observe((event) => this.applyFolderDocChange(event));
    getAttachmentHashes(folderDoc).observe((event) => this.applyAttachmentHashChange(event));
    if (this.hasJoined) {
      await this.startFileSync();
    }
    if (!this.isStopped) {
      this.connection.connect();
    }
  }

  /** Resolves when the last disk change is finished, so that the next FolderSync does not share the folder with this one. */
  async stop(): Promise<void> {
    this.isStopped = true;
    this.serverFileIds.stop();
    this.connection.disconnect();
    this.vaultEventRefs.forEach((eventRef) => this.app.vault.offref(eventRef));
    this.noteWriteTimers.forEach((timer) => window.clearTimeout(timer));
    window.clearTimeout(this.deleteTimer);
    // A transfer touches the vault and the docs only through diskQueue, so stop does not wait for the network.
    void this.transferQueue.stop();
    await this.diskQueue.stop();
    this.syncedDocs.destroy();
    this.localFileRecords.close();
  }

  findFileId(vaultPath: string): string | undefined {
    const path = this.localFolder.toRelativePath(vaultPath);
    // Without a join the records are about another vault, folder or server.
    return path === null || !this.hasJoined ? undefined : this.localFileRecords.findFileId(path);
  }

  /**
   * False for an editor with typed text that is not saved yet, and for one that still shows the text of another file.
   * To bind it would lose the typed text or copy it into the wrong note. The save of the text makes it bindable.
   */
  canOpenInEditor(fileId: string, editorText: string): boolean {
    const savedText = this.localFileRecords.getFile(fileId)?.content;
    const syncedText = this.syncedDocs.getContent(fileId);
    if (this.settings.isDownloadOnly || savedText === undefined || syncedText === undefined) {
      return false;
    }
    return [savedText, syncedText].some((text) => toEditorText(text) === editorText);
  }

  /** The editor owns the note's text while it is open, so this class stops writing the note to disk. */
  openInEditor(fileId: string): { noteText: Y.Text; awareness: Awareness } {
    const { deviceName } = this.settings;
    const color = pickCursorColor(deviceName);
    return this.syncedDocs.openInEditor(fileId, { name: deviceName, color, colorLight: `${color}33` });
  }

  closeInEditor(fileId: string): void {
    this.syncedDocs.closeInEditor(fileId);
    this.scheduleNoteWrite(fileId);
  }

  /** A change of the vault name or the folder needs a new join. */
  private get hasJoinedVault(): boolean {
    const { joinedPlace } = this.localFileRecords;
    return joinedPlace?.vaultId === toVaultId(this.settings.vaultName) && joinedPlace.folderPath === this.settings.folderPath;
  }

  private get hasJoined(): boolean {
    return this.hasJoinedVault && this.localFileRecords.joinedPlace!.serverKey === this.settings.serverKey;
  }

  private get hasServerChanged(): boolean {
    return this.hasJoinedVault && !this.hasJoined;
  }

  /** The docs of two servers stay apart, because a server must not get the notes that belong to another one. */
  private get docsServerKey(): string | null {
    return this.hasJoined ? this.localFileRecords.joinedPlace!.firstServerKey : this.settings.serverKey;
  }

  /**
   * A server that lost its database comes back empty, or with the files that another device sent again, and this device goes on.
   * A server with only other files needs a new join, as a device that never synced does.
   */
  private async compareNewServer(): Promise<void> {
    const serverFileIds = await this.serverFileIds.read();
    if (serverFileIds === null) {
      return;
    }
    const hasSameFiles = [...this.localFileRecords.listFiles().keys()].some((fileId) => serverFileIds.has(fileId));
    if (serverFileIds.size === 0 || hasSameFiles) {
      await this.localFileRecords.changeServerKey(this.settings.serverKey);
    }
  }

  private async join(): Promise<void> {
    const serverHasFiles = this.syncedDocs.listFilePaths().size > 0;
    if (serverHasFiles && this.localFolder.listPaths().length > 0) {
      const sharedPlace = this.settings.folderPath === "" ? "this vault" : `"${this.settings.folderPath}"`;
      new Notice(
        `Sync Notes: the server already has files, so ${sharedPlace} must have no files on this device. Move its files to another place first: the server may not have all of them.`,
        0,
      );
      this.connection.disconnect();
      this.options.onStatusChange({ kind: "joinRefused" });
      return;
    }
    // Saved before the first file, so that an interrupted join goes on after a restart.
    const { vaultName, folderPath, serverKey } = this.settings;
    await this.localFileRecords.startPlace({ vaultId: toVaultId(vaultName), folderPath, serverKey, firstServerKey: serverKey });
    if (!this.isStopped) {
      await this.startFileSync();
    }
  }

  /** Resolves when every file that changed while the plugin did not run is sent, or waits for the server's version. */
  private async startFileSync(): Promise<void> {
    this.isSyncingFiles = true;
    this.watchVault();
    for (const [fileId, unfinishedWrite] of this.localFileRecords.listUnfinishedWrites()) {
      void this.runDiskWork(fileId, () => this.localFileWriter.recoverUnfinishedWrite(fileId, unfinishedWrite));
    }
    await this.sendLocalFiles();
    this.syncDiskToFolderDoc();
    this.syncFileContents();
  }

  private async sendLocalFiles(): Promise<void> {
    const { localChangeSender } = this;
    if (localChangeSender === null) {
      return;
    }
    await this.runDiskWork("", () => localChangeSender.restoreEmptiedFiles());
    const paths = this.localFolder.listPaths();
    await Promise.all(paths.map((path) => this.runDiskWork(path, () => localChangeSender.sendFile(path))));
  }

  private watchVault(): void {
    const { localChangeSender } = this;
    if (localChangeSender === null) {
      return;
    }
    const vault = this.app.vault;
    const sendFile = (file: TAbstractFile) => {
      const path = this.localFolder.toRelativePath(file.path);
      if (file instanceof TFile && path !== null) {
        this.sendLocalChange(path, () => localChangeSender.sendFile(path));
      }
    };
    this.vaultEventRefs.push(
      vault.on("create", sendFile),
      vault.on("modify", sendFile),
      vault.on("rename", (file, oldVaultPath) => {
        const renamedFiles = file instanceof TFolder ? listFilesIn(file) : [file];
        for (const renamedFile of renamedFiles) {
          const oldFileVaultPath = oldVaultPath + renamedFile.path.slice(file.path.length);
          const oldPath = this.localFolder.toRelativePath(oldFileVaultPath);
          const newPath = this.localFolder.toRelativePath(renamedFile.path);
          if (oldPath !== null && newPath !== null) {
            this.sendLocalChange(oldPath, () => localChangeSender.sendRename(oldPath, newPath));
          } else if (newPath !== null) {
            this.sendLocalChange(newPath, () => localChangeSender.sendFile(newPath));
          } else if (oldPath !== null) {
            this.saveRecordChange(oldPath, localChangeSender.rememberDelete(oldPath));
          }
        }
        this.scheduleDeletes();
      }),
      vault.on("delete", (file) => {
        const path = this.localFolder.toRelativePath(file.path);
        if (path !== null) {
          this.saveRecordChange(path, localChangeSender.rememberDelete(path));
        }
        this.scheduleDeletes();
      }),
    );
  }

  /** The answer of the server sends the deletes, because it also brings the edits that a dead connection held back. Without a connection the next one does it. */
  private scheduleDeletes(): void {
    window.clearTimeout(this.deleteTimer);
    this.deleteTimer = window.setTimeout(() => this.connection.requestDoc(FOLDER_DOC_NAME), DELETE_DELAY_MILLIS);
  }

  private sendLocalChange(path: string, work: () => Promise<void>): void {
    void this.runDiskWork(path, work).then(() => {
      // A local change can free or take a path that a synced file waits for.
      this.syncDiskToFolderDoc();
      this.options.onFilesChanged();
    });
  }

  /** Does not wait for diskQueue, because the record must show the state of this moment. */
  private saveRecordChange(failedFile: string, savedChange: Promise<void>): void {
    savedChange.catch((error: unknown) => this.markFileFailed(failedFile, error));
  }

  private applyServerState(docName: string, hasServerEveryEdit: boolean): void {
    const isFirstAnswer = docName !== FOLDER_DOC_NAME && !this.syncedDocs.isNoteReceived(docName);
    this.syncedDocs.markServerStateReceived(docName);
    // A note that another device deleted keeps the mark, so that the edit survives the delete.
    if (hasServerEveryEdit && this.syncedDocs.hasFile(docName)) {
      this.saveRecordChange(docName, this.localFileRecords.confirmEdits(docName));
    } else if (isFirstAnswer && this.localFileRecords.hasUnsentEdit(docName)) {
      this.connection.requestDoc(docName);
    }
    if (docName === FOLDER_DOC_NAME && !this.hasJoined) {
      this.join().catch((error: unknown) => this.markFileFailed("", error));
    }
    this.reportSyncProgress();
    if (!this.isSyncingFiles) {
      return;
    }
    if (docName === FOLDER_DOC_NAME) {
      this.sendWaitingChanges();
      return;
    }
    void this.runDiskWork(docName, async () => this.localChangeSender?.sendWaitingNote(docName)).then(() => {
      // The file waited for its text from the server, or comes back because another device changed it.
      if (this.localFileRecords.getFile(docName) === undefined) {
        this.syncDiskToFolderDoc();
      }
    });
  }

  private sendWaitingChanges(): void {
    const { localChangeSender } = this;
    if (localChangeSender === null) {
      return;
    }
    // The deletes come first, because they also find the renames, and a renamed file is not a new one.
    this.sendLocalChange("", () => localChangeSender.sendDeletes());
    localChangeSender.takeWaitingNotePaths().forEach((path) => this.sendLocalChange(path, () => localChangeSender.sendFile(path)));
    void this.runDiskWork("", async () => this.startUploads());
  }

  private applyConnectionStatus(status: ConnectionStatus): void {
    if (status.kind === "connected") {
      this.connectedServerUrl = status.serverUrl;
      this.blobTransfer.useServer(status.serverUrl, status.blobToken);
      this.retryFailedFiles();
      this.reportSyncProgress();
      return;
    }
    this.connectedServerUrl = null;
    this.syncedDocs.forgetServerStates();
    window.clearTimeout(this.deleteTimer);
    this.undownloadedFileIds.clear();
    this.options.onStatusChange(status);
  }

  private retryFailedFiles(): void {
    if (!this.isSyncingFiles) {
      return;
    }
    const { localChangeSender } = this;
    const failedPaths = [...this.failedFiles].filter((failedFile) => this.localFolder.hasFile(failedFile));
    this.failedFiles.clear();
    if (localChangeSender !== null) {
      failedPaths.forEach((path) => this.sendLocalChange(path, () => localChangeSender.sendFile(path)));
    }
    this.startUploads();
    this.syncDiskToFolderDoc();
    this.syncFileContents();
  }

  private applyFolderDocChange(event: Y.YMapEvent<string>): void {
    event.changes.keys.forEach((change, fileId) => {
      const path = this.syncedDocs.findPath(fileId);
      this.failedFiles.delete(fileId);
      if (change.action === "delete") {
        void this.runDiskWork(fileId, async () => this.unloadDeletedNote(fileId));
      } else if (path !== undefined && isNotePath(path)) {
        this.syncedDocs.loadNoteDoc(fileId);
        if (this.localFileRecords.hasUnsentEdit(fileId)) {
          // The server can confirm the text of a new note before the note has a path, and that answer does not count.
          this.scheduleNoteWrite(fileId);
        }
      }
    });
    this.reportSyncProgress();
    this.syncDiskToFolderDoc();
  }

  /** A new attachment starts its download from the disk plan, which first checks that its path is free. */
  private applyAttachmentHashChange(event: Y.YMapEvent<string>): void {
    for (const fileId of event.keysChanged) {
      if (this.localFileRecords.getFile(fileId) !== undefined) {
        this.startDownload(fileId);
      }
    }
  }

  private unloadDeletedNote(fileId: string): void {
    if (!this.syncedDocs.hasFile(fileId)) {
      this.syncedDocs.unloadNoteDoc(fileId);
      this.reportSyncProgress();
    }
  }

  private syncDiskToFolderDoc(): void {
    if (!this.isSyncingFiles) {
      return;
    }
    if (this.isDiskPlanWaiting) {
      this.isDiskPlanOutdated = true;
      return;
    }
    this.isDiskPlanWaiting = true;
    void this.runDiskWork("", async () => {
      this.isDiskPlanWaiting = false;
      const { folderDoc } = this.syncedDocs;
      if (this.localChangeSender !== null) {
        renamePathCollisions(folderDoc);
      }
      const folderPaths = this.syncedDocs.listFilePaths();
      const localPaths = new Map([...this.localFileRecords.listFiles()].map(([fileId, { path }]) => [fileId, path]));
      // A failed file waits for the next connection, or for a change of its path.
      const diskChanges = planDiskChanges(folderPaths, localPaths).filter(({ fileId }) => !this.failedFiles.has(fileId));
      const finishedDiskChanges = diskChanges.map((diskChange) =>
        this.runDiskWork(diskChange.fileId, () => this.localFileWriter.applyDiskChange(diskChange)),
      );
      if (diskChanges.length > 0) {
        void Promise.all(finishedDiskChanges).then(() => this.options.onFilesChanged());
      }
      if (this.isDiskPlanOutdated) {
        this.isDiskPlanOutdated = false;
        this.syncDiskToFolderDoc();
      }
    });
  }

  /** Writes what changed in the docs while this device could not write it. */
  private syncFileContents(): void {
    for (const [fileId, { path }] of this.localFileRecords.listFiles()) {
      if (isNotePath(path)) {
        void this.runDiskWork(fileId, () => this.localFileWriter.writeNoteText(fileId));
      } else {
        this.startDownload(fileId);
      }
    }
  }

  private scheduleNoteWrite(fileId: string): void {
    if (!this.isSyncingFiles || this.isStopped) {
      return;
    }
    window.clearTimeout(this.noteWriteTimers.get(fileId));
    const timer = window.setTimeout(() => {
      this.noteWriteTimers.delete(fileId);
      if (this.localFileRecords.hasUnsentEdit(fileId)) {
        this.connection.requestDoc(fileId);
      }
      void this.runDiskWork(fileId, () => this.localFileWriter.writeNoteText(fileId));
    }, DISK_WRITE_DELAY_MILLIS);
    this.noteWriteTimers.set(fileId, timer);
  }

  private startUploads(): void {
    const { localChangeSender } = this;
    if (this.connectedServerUrl === null || localChangeSender === null || !this.syncedDocs.isFolderReceived) {
      return;
    }
    for (const path of localChangeSender.takeWaitingUploadPaths()) {
      this.runningUploadCount++;
      void this.uploadAttachment(localChangeSender, path);
    }
    this.reportSyncProgress();
  }

  private async uploadAttachment(localChangeSender: LocalChangeSender, path: string): Promise<void> {
    await this.runWork(this.transferQueue, path, () => localChangeSender.uploadAttachment(path));
    this.runningUploadCount--;
    this.reportSyncProgress();
  }

  private startDownload(fileId: string): void {
    const hash = getAttachmentHashes(this.syncedDocs.folderDoc).get(fileId);
    if (!this.isSyncingFiles || this.connectedServerUrl === null || hash === undefined || hash === this.localFileRecords.getFile(fileId)?.content) {
      return;
    }
    this.undownloadedFileIds.add(fileId);
    this.reportSyncProgress();
    void this.runWork(this.transferQueue, fileId, () => this.localFileWriter.downloadAttachment(fileId)).then(() => {
      this.undownloadedFileIds.delete(fileId);
      this.reportSyncProgress();
    });
  }

  private runDiskWork(failedFile: string, work: () => Promise<void>): Promise<void> {
    return this.runWork(this.diskQueue, failedFile, work);
  }

  /** One file that fails must not hold back the others. */
  private async runWork(workQueue: WorkQueue, failedFile: string, work: () => Promise<void>): Promise<void> {
    try {
      await workQueue.run(work);
      if (this.failedFiles.delete(failedFile)) {
        this.reportSyncProgress();
      }
    } catch (error) {
      if (!(error instanceof QueueStoppedError)) {
        this.markFileFailed(failedFile, error);
      }
    }
  }

  private markFileFailed(failedFile: string, error: unknown): void {
    const path = this.syncedDocs.findPath(failedFile) ?? failedFile;
    console.error(`Sync Notes: ${path === "" ? "a sync step" : path} failed`, error);
    this.failedFiles.add(failedFile);
    this.reportSyncProgress();
  }

  private reportSyncProgress(): void {
    if (this.connectedServerUrl === null) {
      return;
    }
    const serverUrl = this.connectedServerUrl;
    const { noteCount, unsyncedNoteCount } = this.syncedDocs;
    if (unsyncedNoteCount > 0) {
      const syncedNoteCount = noteCount - unsyncedNoteCount;
      this.options.onStatusChange({ kind: "syncing", serverUrl, syncedNoteCount, noteCount });
      return;
    }
    const waitingUploadCount = this.localChangeSender?.waitingUploadCount ?? 0;
    const leftAttachmentCount = waitingUploadCount + this.runningUploadCount + this.undownloadedFileIds.size;
    if (leftAttachmentCount > 0) {
      this.options.onStatusChange({ kind: "transferringAttachments", serverUrl, leftAttachmentCount });
      return;
    }
    if (this.failedFiles.size > 0) {
      this.options.onStatusChange({ kind: "filesFailed", serverUrl, failedFileCount: this.failedFiles.size });
      return;
    }
    const attachmentCount = getAttachmentHashes(this.syncedDocs.folderDoc).size;
    this.options.onStatusChange({ kind: "synced", serverUrl, noteCount, attachmentCount });
  }

  // IndexedDB is shared by all vaults of this Obsidian install, so the name holds the vault id.
  private toLocalDatabaseName(name: string): string {
    return `sync-notes/${this.app.appId}/${name}`;
  }
}

/** An editor holds "\n" for every line ending. */
function toEditorText(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function pickCursorColor(deviceName: string): string {
  let hash = 0;
  for (const character of deviceName) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return CURSOR_COLORS[hash % CURSOR_COLORS.length]!;
}
