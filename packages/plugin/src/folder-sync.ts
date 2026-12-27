import { type App, type EventRef, Notice, type TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { IndexeddbPersistence } from "y-indexeddb";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  addAttachment,
  addFile,
  applyTextDiff,
  changeAttachmentHash,
  deleteFile,
  findFreeConflictPath,
  getAttachmentHashes,
  getFilePaths,
  getNoteText,
  isNotePath,
  planDiskChanges,
  renameFile,
  renamePathCollisions,
} from "@obsidian-collab/protocol";
import { downloadBlob, hashBytes, uploadBlob } from "./blob-transfer";
import type { CollabSettings } from "./settings";
import { type ConnectionStatus, SyncConnection } from "./sync-connection";

const DISK_ORIGIN = "disk";
const DISK_WRITE_DELAY_MILLIS = 300;
/** The key, in a note's local database, of the text that this device's file last had. */
const SAVED_DISK_TEXT_KEY = "diskText";
/** More missing notes than this after a start mean that the folder was lost, not that a person deleted them. */
const MAX_DELETES_WHILE_CLOSED = 20;
const CURSOR_COLORS = ["#e5484d", "#30a46c", "#0090ff", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#ffc53d"];

type NoteDoc = {
  doc: Y.Doc;
  persistence: IndexeddbPersistence;
  /** Made when the note first opens and kept until the doc unloads: a new Awareness restarts its clock, and other devices ignore a clock that went back. */
  awareness: Awareness | null;
};

export type FolderSyncOptions = {
  app: App;
  settings: CollabSettings;
  secret: string;
  onJoined: () => Promise<void>;
  onFilesChanged: () => void;
  onStatusChange: (status: SyncStatus) => void;
};

export type SyncStatus =
  | Exclude<ConnectionStatus, { kind: "connected" }>
  | { kind: "syncing"; serverUrl: string; syncedNoteCount: number; noteCount: number }
  | { kind: "transferringAttachments"; serverUrl: string; leftAttachmentCount: number }
  | { kind: "synced"; serverUrl: string; noteCount: number; attachmentCount: number }
  | { kind: "joinRefused" };

/**
 * Keeps the files of one vault folder, or of the whole vault, equal to the folder doc, the note docs and the relay's blobs.
 * Paths in the docs are relative to the shared folder, so each device can name its folder differently.
 */
export class FolderSync {
  private readonly app: App;
  private readonly settings: CollabSettings;
  private readonly folderDoc = new Y.Doc();
  private readonly folderPersistence: IndexeddbPersistence;
  private readonly connection: SyncConnection;
  private readonly noteDocs = new Map<string, NoteDoc>();
  /** The number of editors that show each open note. */
  private readonly openNotes = new Map<string, number>();
  /** The path of each file id that this device has on disk now. */
  private readonly diskPaths = new Map<string, string>();
  /** The text that this device last wrote or read for each note, so the vault event for that write changes nothing. */
  private readonly lastDiskTexts = new Map<string, string>();
  private readonly diskWriteTimers = new Map<string, number>();
  private readonly vaultEventRefs: EventRef[] = [];
  private diskWork: Promise<void> = Promise.resolve();
  /** Uploads and downloads of attachments, kept apart from diskWork so a large file does not hold back note edits. */
  private transferWork: Promise<void> = Promise.resolve();
  private isWatchingDisk = false;
  private isStopped = false;
  /** Null while this device is not connected to the relay. */
  private connectedServerUrl: string | null = null;
  /** The notes whose state the relay has not sent since this device connected. */
  private readonly unsyncedFileIds = new Set<string>();
  /** The hash of the bytes that this device last wrote or read for each attachment, so a vault event for that write uploads nothing. */
  private readonly lastDiskHashes = new Map<string, string>();
  /** The paths of new or changed attachments that wait for an upload, which needs a connection. */
  private readonly unuploadedPaths = new Set<string>();
  private readonly undownloadedFileIds = new Set<string>();

  constructor(private readonly options: FolderSyncOptions) {
    this.app = options.app;
    this.settings = options.settings;
    this.folderPersistence = new IndexeddbPersistence(this.localDatabaseName(FOLDER_DOC_NAME), this.folderDoc);
    this.connection = new SyncConnection(options.settings.serverUrls, options.secret, {
      onDocSynced: (docName) => {
        if (docName === FOLDER_DOC_NAME && !this.settings.hasJoined) {
          void this.join();
        }
        if (this.unsyncedFileIds.delete(docName)) {
          this.reportSyncProgress();
        }
      },
      onStatusChange: (status) => {
        if (status.kind === "connected") {
          this.connectedServerUrl = status.serverUrl;
          this.noteDocs.forEach((_noteDoc, fileId) => this.unsyncedFileIds.add(fileId));
          this.reportSyncProgress();
          // Downloads and uploads that failed while offline run again.
          if (this.isWatchingDisk) {
            this.syncDiskToFolderDoc();
          }
          this.queueTransferWork(() => this.uploadAttachments());
          return;
        }
        this.connectedServerUrl = null;
        this.unsyncedFileIds.clear();
        this.undownloadedFileIds.clear();
        if (status.kind === "wrongSecret") {
          new Notice("Collab: the server refused the secret. Check the secret in the settings.");
        }
        options.onStatusChange(status);
      },
    });
  }

  async start(): Promise<void> {
    await this.folderPersistence.whenSynced;
    const filePaths = getFilePaths(this.folderDoc);
    const noteFileIds = [...filePaths].filter(([, path]) => isNotePath(path)).map(([fileId]) => fileId);
    const loadedNoteDocs = noteFileIds.map((fileId) => this.loadNoteDoc(fileId));
    await Promise.all(loadedNoteDocs.map((noteDoc) => noteDoc.persistence.whenSynced));
    filePaths.observe((event) => this.applyFolderDocChange(event));
    getAttachmentHashes(this.folderDoc).observe((event) => this.applyAttachmentHashChange(event));
    this.connection.addDoc(FOLDER_DOC_NAME, this.folderDoc);
    if (this.settings.hasJoined) {
      await this.readDiskChangesMadeWhileClosed();
    }
    if (this.isStopped) {
      return;
    }
    if (this.settings.hasJoined) {
      this.watchDisk();
    }
    this.connection.connect();
  }

  /** Resolves when the last disk change is finished, so that the next FolderSync does not share the folder with this one. */
  async stop(): Promise<void> {
    this.isStopped = true;
    this.connection.disconnect();
    this.vaultEventRefs.forEach((eventRef) => this.app.vault.offref(eventRef));
    this.diskWriteTimers.forEach((timer) => window.clearTimeout(timer));
    await this.diskWork;
    this.noteDocs.forEach((noteDoc) => {
      noteDoc.awareness?.destroy();
      void noteDoc.persistence.destroy();
    });
    void this.folderPersistence.destroy();
  }

  findFileId(vaultPath: string): string | undefined {
    const relativePath = this.toRelativePath(vaultPath);
    return relativePath === null ? undefined : this.findDiskFileId(relativePath);
  }

  /** The editor owns the note's text while it is open, so this class stops writing the note to disk. */
  openInEditor(fileId: string): { noteText: Y.Text; awareness: Awareness } {
    const noteDoc = this.noteDocs.get(fileId)!;
    const editorCount = this.openNotes.get(fileId) ?? 0;
    this.openNotes.set(fileId, editorCount + 1);
    if (noteDoc.awareness === null) {
      noteDoc.awareness = new Awareness(noteDoc.doc);
      this.connection.addAwareness(fileId, noteDoc.awareness);
    }
    if (editorCount === 0) {
      const color = pickCursorColor(this.settings.deviceName);
      noteDoc.awareness.setLocalState({ user: { name: this.settings.deviceName, color, colorLight: `${color}33` } });
    }
    return { noteText: getNoteText(noteDoc.doc), awareness: noteDoc.awareness };
  }

  closeInEditor(fileId: string): void {
    const editorCount = this.openNotes.get(fileId)! - 1;
    if (editorCount > 0) {
      this.openNotes.set(fileId, editorCount);
      return;
    }
    this.openNotes.delete(fileId);
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return;
    }
    noteDoc.awareness?.setLocalState(null);
    // Obsidian saves the editor text when the note closes; this makes that save a no-op.
    this.lastDiskTexts.set(fileId, getNoteText(noteDoc.doc).toString());
  }

  private async join(): Promise<void> {
    const localFiles = this.listLocalFiles();
    const serverHasFiles = getFilePaths(this.folderDoc).size > 0;
    if (serverHasFiles && localFiles.length > 0) {
      const sharedPlace = this.sharedFolderPrefix() === "" ? "this vault" : `"${this.settings.folderPath}"`;
      new Notice(`Collab: the server already has files, so ${sharedPlace} must have no files on this device.`, 0);
      this.connection.disconnect();
      this.options.onStatusChange({ kind: "joinRefused" });
      return;
    }
    if (!serverHasFiles) {
      for (const file of localFiles) {
        await this.addLocalFile(file);
      }
    }
    this.settings.hasJoined = true;
    await this.options.onJoined();
    this.watchDisk();
    this.syncDiskToFolderDoc();
  }

  private async readDiskChangesMadeWhileClosed(): Promise<void> {
    const localFilesByPath = new Map(this.listLocalFiles().map((file) => [this.toRelativePath(file.path)!, file]));
    const attachmentHashes = getAttachmentHashes(this.folderDoc);
    const deletedNoteIds: string[] = [];
    for (const [fileId, relativePath] of [...getFilePaths(this.folderDoc)]) {
      if (this.isStopped) {
        return;
      }
      const file = localFilesByPath.get(relativePath);
      // A missing attachment, or a missing note without a saved text, may never have arrived here, so it is written again, not deleted everywhere.
      if (file === undefined) {
        if (isNotePath(relativePath) && (await this.loadSavedDiskText(fileId)) !== undefined) {
          deletedNoteIds.push(fileId);
        }
        continue;
      }
      localFilesByPath.delete(relativePath);
      if (isNotePath(relativePath)) {
        await this.readNoteChangedWhileClosed(fileId, relativePath, file);
      } else {
        this.diskPaths.set(fileId, relativePath);
        // The folder doc in IndexedDB holds the hash this device had when Obsidian closed.
        this.lastDiskHashes.set(fileId, attachmentHashes.get(fileId)!);
        this.unuploadedPaths.add(relativePath);
      }
    }
    if (deletedNoteIds.length > MAX_DELETES_WHILE_CLOSED) {
      new Notice(`Collab: ${deletedNoteIds.length} notes were missing from this device, so Collab restores them and deletes nothing.`, 0);
    } else {
      deletedNoteIds.forEach((fileId) => deleteFile(this.folderDoc, fileId));
    }
    for (const file of localFilesByPath.values()) {
      if (this.isStopped) {
        return;
      }
      await this.addLocalFile(file);
    }
  }

  private async readNoteChangedWhileClosed(fileId: string, relativePath: string, file: TFile): Promise<void> {
    const diskText = await this.app.vault.read(file);
    const savedDiskText = await this.loadSavedDiskText(fileId);
    const noteText = getNoteText(this.noteDocs.get(fileId)!.doc).toString();
    const isUnfinishedWrite = savedDiskText === undefined && diskText !== noteText;
    if (isUnfinishedWrite && diskText !== "") {
      // Nothing shows which text is newer, so the file stays as a separate note, and the synced note is written again.
      await this.moveToConflictPath(file, relativePath);
      return;
    }
    this.diskPaths.set(fileId, relativePath);
    if (isUnfinishedWrite || diskText === savedDiskText) {
      this.lastDiskTexts.set(fileId, diskText);
      this.queueDiskWork(() => this.writeNoteToDisk(fileId));
      return;
    }
    await this.readNoteFromDisk(fileId, file);
  }

  private async moveToConflictPath(file: TFile, relativePath: string): Promise<void> {
    const takenPaths = new Set([...getFilePaths(this.folderDoc).values(), ...this.listLocalFiles().map(({ path }) => this.toRelativePath(path)!)]);
    const conflictPath = findFreeConflictPath(relativePath, takenPaths);
    const conflictVaultPath = this.toVaultPath(conflictPath);
    await this.app.vault.rename(file, conflictVaultPath);
    await this.addLocalFile(this.app.vault.getFileByPath(conflictVaultPath)!);
  }

  private async loadSavedDiskText(fileId: string): Promise<string | undefined> {
    return (await this.noteDocs.get(fileId)!.persistence.get(SAVED_DISK_TEXT_KEY)) as string | undefined;
  }

  private async saveDiskText(fileId: string, diskText: string): Promise<void> {
    await this.noteDocs.get(fileId)?.persistence.set(SAVED_DISK_TEXT_KEY, diskText);
  }

  private watchDisk(): void {
    this.isWatchingDisk = true;
    const vault = this.app.vault;
    this.vaultEventRefs.push(
      vault.on("create", (file) => this.onVaultCreate(file)),
      vault.on("modify", (file) => this.onVaultModify(file)),
      vault.on("rename", (file, oldPath) => this.onVaultRename(file, oldPath)),
      vault.on("delete", (file) => this.onVaultDelete(file)),
    );
  }

  private onVaultCreate(file: TAbstractFile): void {
    if (!(file instanceof TFile)) {
      return;
    }
    const relativePath = this.toRelativePath(file.path);
    if (relativePath === null || this.findDiskFileId(relativePath) !== undefined) {
      return;
    }
    void this.addLocalFile(file).then(() => this.options.onFilesChanged());
  }

  private onVaultModify(file: TAbstractFile): void {
    if (!(file instanceof TFile)) {
      return;
    }
    const relativePath = this.toRelativePath(file.path);
    if (relativePath === null) {
      return;
    }
    if (!isNotePath(relativePath)) {
      this.markAttachmentChanged(relativePath);
      return;
    }
    const fileId = this.findDiskFileId(relativePath);
    if (fileId === undefined) {
      return;
    }
    if (this.openNotes.has(fileId)) {
      this.queueDiskWork(async () => this.saveDiskText(fileId, await this.app.vault.read(file)));
      return;
    }
    void this.readNoteFromDisk(fileId, file);
  }

  private onVaultRename(file: TAbstractFile, oldPath: string): void {
    if (file instanceof TFile) {
      this.renameLocalFile(file, oldPath);
      return;
    }
    if (file instanceof TFolder) {
      for (const childFile of listFilesIn(file)) {
        this.renameLocalFile(childFile, oldPath + childFile.path.slice(file.path.length));
      }
    }
  }

  private renameLocalFile(file: TFile, oldPath: string): void {
    const fileId = this.findFileId(oldPath);
    const newRelativePath = this.toRelativePath(file.path);
    if (fileId === undefined) {
      if (newRelativePath !== null && this.findDiskFileId(newRelativePath) === undefined) {
        void this.addLocalFile(file);
      }
      return;
    }
    const isKindChanged = newRelativePath !== null && isNotePath(newRelativePath) !== isNotePath(this.diskPaths.get(fileId)!);
    if (newRelativePath === null || isKindChanged) {
      this.diskPaths.delete(fileId);
      deleteFile(this.folderDoc, fileId);
      if (isKindChanged) {
        void this.addLocalFile(file);
      }
      return;
    }
    this.diskPaths.set(fileId, newRelativePath);
    renameFile(this.folderDoc, fileId, newRelativePath);
  }

  private onVaultDelete(file: TAbstractFile): void {
    const deletedPathPrefix = file instanceof TFolder ? `${file.path}/` : null;
    for (const [fileId, relativePath] of [...this.diskPaths]) {
      const vaultPath = this.toVaultPath(relativePath);
      const isDeleted = deletedPathPrefix === null ? vaultPath === file.path : vaultPath.startsWith(deletedPathPrefix);
      if (isDeleted) {
        this.diskPaths.delete(fileId);
        deleteFile(this.folderDoc, fileId);
      }
    }
  }

  private async addLocalFile(file: TFile): Promise<void> {
    const relativePath = this.toRelativePath(file.path)!;
    if (!isNotePath(relativePath)) {
      this.markAttachmentChanged(relativePath);
      return;
    }
    const fileId = addFile(this.folderDoc, relativePath);
    this.diskPaths.set(fileId, relativePath);
    await this.readNoteFromDisk(fileId, file);
  }

  private async readNoteFromDisk(fileId: string, file: TFile): Promise<void> {
    const diskText = await this.app.vault.read(file);
    if (diskText === this.lastDiskTexts.get(fileId)) {
      return;
    }
    this.lastDiskTexts.set(fileId, diskText);
    applyTextDiff(this.loadNoteDoc(fileId).doc, diskText, DISK_ORIGIN);
    await this.saveDiskText(fileId, diskText);
  }

  private applyFolderDocChange(event: Y.YMapEvent<string>): void {
    const filePaths = getFilePaths(this.folderDoc);
    event.changes.keys.forEach((change, fileId) => {
      if (change.action === "add" && isNotePath(filePaths.get(fileId)!)) {
        this.loadNoteDoc(fileId);
      }
      if (change.action === "delete") {
        this.unloadNoteDoc(fileId);
        this.lastDiskHashes.delete(fileId);
      }
    });
    if (this.isWatchingDisk) {
      this.syncDiskToFolderDoc();
    }
  }

  private loadNoteDoc(fileId: string): NoteDoc {
    const loadedNoteDoc = this.noteDocs.get(fileId);
    if (loadedNoteDoc !== undefined) {
      return loadedNoteDoc;
    }
    const doc = new Y.Doc();
    const persistence = new IndexeddbPersistence(this.localDatabaseName(fileId), doc);
    doc.on("update", (_update: Uint8Array, origin: unknown) => {
      if (origin !== DISK_ORIGIN && !this.openNotes.has(fileId)) {
        this.scheduleDiskWrite(fileId);
      }
    });
    const noteDoc: NoteDoc = { doc, persistence, awareness: null };
    this.noteDocs.set(fileId, noteDoc);
    this.connection.addDoc(fileId, doc);
    if (this.connectedServerUrl !== null) {
      this.unsyncedFileIds.add(fileId);
      this.reportSyncProgress();
    }
    return noteDoc;
  }

  private unloadNoteDoc(fileId: string): void {
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return;
    }
    this.noteDocs.delete(fileId);
    this.connection.removeDoc(fileId);
    if (this.unsyncedFileIds.delete(fileId)) {
      this.reportSyncProgress();
    }
    noteDoc.awareness?.destroy();
    void noteDoc.persistence.clearData();
    noteDoc.doc.destroy();
  }

  private reportSyncProgress(): void {
    if (this.connectedServerUrl === null) {
      return;
    }
    const serverUrl = this.connectedServerUrl;
    const noteCount = this.noteDocs.size;
    if (this.unsyncedFileIds.size > 0) {
      const syncedNoteCount = noteCount - this.unsyncedFileIds.size;
      this.options.onStatusChange({ kind: "syncing", serverUrl, syncedNoteCount, noteCount });
      return;
    }
    const leftAttachmentCount = this.unuploadedPaths.size + this.undownloadedFileIds.size;
    if (leftAttachmentCount > 0) {
      this.options.onStatusChange({ kind: "transferringAttachments", serverUrl, leftAttachmentCount });
      return;
    }
    const attachmentCount = getAttachmentHashes(this.folderDoc).size;
    this.options.onStatusChange({ kind: "synced", serverUrl, noteCount, attachmentCount });
  }

  private applyAttachmentHashChange(event: Y.YMapEvent<string>): void {
    if (!this.isWatchingDisk) {
      return;
    }
    const changedFileIds = [...event.changes.keys].filter(([, change]) => change.action !== "delete").map(([fileId]) => fileId);
    this.queueTransferWork(async () => {
      for (const fileId of changedFileIds) {
        const relativePath = this.diskPaths.get(fileId);
        if (relativePath !== undefined && getAttachmentHashes(this.folderDoc).get(fileId) !== this.lastDiskHashes.get(fileId)) {
          await this.writeAttachmentToDisk(fileId, relativePath);
        }
      }
    });
  }

  private markAttachmentChanged(relativePath: string): void {
    this.unuploadedPaths.add(relativePath);
    this.reportSyncProgress();
    this.queueTransferWork(() => this.uploadAttachments());
  }

  private async uploadAttachments(): Promise<void> {
    for (const relativePath of [...this.unuploadedPaths]) {
      const serverUrl = this.connectedServerUrl;
      if (serverUrl === null) {
        return;
      }
      const file = this.app.vault.getFileByPath(this.toVaultPath(relativePath));
      if (file !== null) {
        try {
          await this.uploadAttachment(serverUrl, relativePath, file);
        } catch (error) {
          console.error(`Collab: uploading ${relativePath} failed`, error);
          continue;
        }
      }
      this.unuploadedPaths.delete(relativePath);
      this.reportSyncProgress();
    }
  }

  /** Uploads before it changes the folder doc, so another device never sees a hash that the relay does not have. */
  private async uploadAttachment(serverUrl: string, relativePath: string, file: TFile): Promise<void> {
    const bytes = await this.app.vault.readBinary(file);
    const hash = await hashBytes(bytes);
    const fileId = this.findDiskFileId(relativePath);
    if (fileId !== undefined && this.lastDiskHashes.get(fileId) === hash) {
      return;
    }
    await uploadBlob(serverUrl, this.options.secret, hash, bytes);
    if (fileId === undefined) {
      const newFileId = addAttachment(this.folderDoc, relativePath, hash);
      this.diskPaths.set(newFileId, relativePath);
      this.lastDiskHashes.set(newFileId, hash);
      return;
    }
    this.lastDiskHashes.set(fileId, hash);
    changeAttachmentHash(this.folderDoc, fileId, hash);
  }

  private async writeAttachmentToDisk(fileId: string, relativePath: string): Promise<void> {
    const serverUrl = this.connectedServerUrl;
    const hash = getAttachmentHashes(this.folderDoc).get(fileId)!;
    if (serverUrl === null) {
      throw new Error(`Collab: ${relativePath} waits for a connection to download`);
    }
    this.undownloadedFileIds.add(fileId);
    this.reportSyncProgress();
    try {
      const bytes = await downloadBlob(serverUrl, this.options.secret, hash);
      if (this.isStopped) {
        return;
      }
      this.lastDiskHashes.set(fileId, hash);
      const vaultPath = this.toVaultPath(relativePath);
      await this.createParentFolders(vaultPath);
      const existingFile = this.app.vault.getFileByPath(vaultPath);
      if (existingFile === null) {
        await this.app.vault.createBinary(vaultPath, bytes);
      } else {
        await this.app.vault.modifyBinary(existingFile, bytes);
      }
    } finally {
      this.undownloadedFileIds.delete(fileId);
      this.reportSyncProgress();
    }
  }

  private scheduleDiskWrite(fileId: string): void {
    if (!this.isWatchingDisk) {
      return;
    }
    window.clearTimeout(this.diskWriteTimers.get(fileId));
    const timer = window.setTimeout(() => {
      this.diskWriteTimers.delete(fileId);
      this.queueDiskWork(() => this.writeNoteToDisk(fileId));
    }, DISK_WRITE_DELAY_MILLIS);
    this.diskWriteTimers.set(fileId, timer);
  }

  private async writeNoteToDisk(fileId: string): Promise<void> {
    const relativePath = this.diskPaths.get(fileId);
    const noteDoc = this.noteDocs.get(fileId);
    if (relativePath === undefined || noteDoc === undefined || this.openNotes.has(fileId)) {
      return;
    }
    const noteText = getNoteText(noteDoc.doc).toString();
    const file = this.app.vault.getFileByPath(this.toVaultPath(relativePath));
    if (file === null || noteText === this.lastDiskTexts.get(fileId)) {
      return;
    }
    this.lastDiskTexts.set(fileId, noteText);
    await this.app.vault.modify(file, noteText);
    await this.saveDiskText(fileId, noteText);
  }

  private syncDiskToFolderDoc(): void {
    this.queueDiskWork(async () => {
      renamePathCollisions(this.folderDoc);
      const folderPaths = new Map(getFilePaths(this.folderDoc).entries());
      const diskChanges = planDiskChanges(folderPaths, this.diskPaths);
      // Each change updates diskPaths before it touches the vault, so the vault event that follows finds nothing to do.
      for (const diskChange of diskChanges) {
        if (this.isStopped) {
          return;
        }
        if (diskChange.kind === "delete") {
          this.diskPaths.delete(diskChange.fileId);
          await this.trashFile(diskChange.path);
        } else if (diskChange.kind === "rename") {
          this.diskPaths.set(diskChange.fileId, diskChange.toPath);
          await this.moveFile(diskChange.fromPath, diskChange.toPath);
        } else if (isNotePath(diskChange.path)) {
          this.diskPaths.set(diskChange.fileId, diskChange.path);
          await this.createNote(diskChange.fileId, diskChange.path);
        } else {
          this.diskPaths.set(diskChange.fileId, diskChange.path);
          const { fileId, path } = diskChange;
          this.queueTransferWork(() => this.createAttachment(fileId, path));
        }
      }
      if (diskChanges.length > 0) {
        this.options.onFilesChanged();
      }
    });
  }

  private async trashFile(relativePath: string): Promise<void> {
    const file = this.app.vault.getFileByPath(this.toVaultPath(relativePath));
    if (file !== null) {
      await this.app.vault.trash(file, false);
    }
  }

  private async moveFile(fromRelativePath: string, toRelativePath: string): Promise<void> {
    const file = this.app.vault.getFileByPath(this.toVaultPath(fromRelativePath));
    if (file === null) {
      return;
    }
    const toVaultPath = this.toVaultPath(toRelativePath);
    await this.createParentFolders(toVaultPath);
    await this.app.vault.rename(file, toVaultPath);
  }

  private async createNote(fileId: string, relativePath: string): Promise<void> {
    const noteText = getNoteText(this.noteDocs.get(fileId)!.doc).toString();
    this.lastDiskTexts.set(fileId, noteText);
    const vaultPath = this.toVaultPath(relativePath);
    await this.createParentFolders(vaultPath);
    const existingFile = this.app.vault.getFileByPath(vaultPath);
    if (existingFile === null) {
      await this.app.vault.create(vaultPath, noteText);
    } else {
      await this.app.vault.modify(existingFile, noteText);
    }
    // Saved after the write, so an interrupted write never looks like a file that a person deleted.
    await this.saveDiskText(fileId, noteText);
  }

  /** A failed download leaves the file off the disk paths, so the next disk sync downloads it again. */
  private async createAttachment(fileId: string, relativePath: string): Promise<void> {
    try {
      await this.writeAttachmentToDisk(fileId, relativePath);
    } catch (error) {
      this.diskPaths.delete(fileId);
      console.error(`Collab: downloading ${relativePath} failed`, error);
    }
  }

  private async createParentFolders(vaultPath: string): Promise<void> {
    const parentPath = vaultPath.slice(0, vaultPath.lastIndexOf("/"));
    if (parentPath !== "" && this.app.vault.getFolderByPath(parentPath) === null) {
      await this.app.vault.createFolder(parentPath);
    }
  }

  private queueDiskWork(work: () => Promise<void>): void {
    const workUnlessStopped = async () => (this.isStopped ? undefined : work());
    this.diskWork = this.diskWork.then(workUnlessStopped).catch((error: unknown) => console.error("Collab: a disk change failed", error));
  }

  private queueTransferWork(work: () => Promise<void>): void {
    const workUnlessStopped = async () => (this.isStopped ? undefined : work());
    this.transferWork = this.transferWork.then(workUnlessStopped).catch((error: unknown) => console.error("Collab: an attachment transfer failed", error));
  }

  private listLocalFiles(): TFile[] {
    return this.app.vault.getFiles().filter((file) => this.toRelativePath(file.path) !== null);
  }

  private findDiskFileId(relativePath: string): string | undefined {
    for (const [fileId, diskPath] of this.diskPaths) {
      if (diskPath === relativePath) {
        return fileId;
      }
    }
    return undefined;
  }

  /** Returns null for a path outside the shared folder and for a path in a dot folder. */
  private toRelativePath(vaultPath: string): string | null {
    const folderPrefix = this.sharedFolderPrefix();
    if (!vaultPath.startsWith(folderPrefix)) {
      return null;
    }
    const relativePath = vaultPath.slice(folderPrefix.length);
    // .obsidian holds the settings of this device, and .trash holds the notes that the plugin trashed.
    if (relativePath.split("/").some((pathPart) => pathPart.startsWith("."))) {
      return null;
    }
    return relativePath;
  }

  private toVaultPath(relativePath: string): string {
    return `${this.sharedFolderPrefix()}${relativePath}`;
  }

  /** The shared folder's vault path with a trailing slash, or "" when the whole vault is shared. */
  private sharedFolderPrefix(): string {
    const folderPath = normalizePath(this.settings.folderPath);
    return folderPath === "" || folderPath === "/" ? "" : `${folderPath}/`;
  }

  // IndexedDB is shared by all vaults of this Obsidian install, so the name holds the vault id.
  private localDatabaseName(docName: string): string {
    return `collab/${this.app.appId}/${docName}`;
  }
}

function listFilesIn(folder: TFolder): TFile[] {
  return folder.children.flatMap((child) => {
    if (child instanceof TFolder) {
      return listFilesIn(child);
    }
    return child instanceof TFile ? [child] : [];
  });
}

function pickCursorColor(deviceName: string): string {
  let hash = 0;
  for (const character of deviceName) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return CURSOR_COLORS[hash % CURSOR_COLORS.length]!;
}
