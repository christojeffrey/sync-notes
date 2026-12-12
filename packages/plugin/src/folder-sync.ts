import { type App, type EventRef, Notice, type TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { IndexeddbPersistence } from "y-indexeddb";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  addFile,
  applyTextDiff,
  deleteFile,
  getFilePaths,
  getNoteText,
  planDiskChanges,
  renameFile,
  renamePathCollisions,
} from "@obsidian-collab/protocol";
import type { CollabSettings } from "./settings";
import { SyncConnection } from "./sync-connection";

const DISK_ORIGIN = "disk";
const DISK_WRITE_DELAY_MILLIS = 300;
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
};

/**
 * Keeps the notes of one vault folder equal to the folder doc and the note docs.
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
  private isWatchingDisk = false;

  constructor(private readonly options: FolderSyncOptions) {
    this.app = options.app;
    this.settings = options.settings;
    this.folderPersistence = new IndexeddbPersistence(this.localDatabaseName(FOLDER_DOC_NAME), this.folderDoc);
    this.connection = new SyncConnection(options.settings.serverUrl, options.secret, {
      onDocSynced: (docName) => {
        if (docName === FOLDER_DOC_NAME && !this.settings.hasJoined) {
          void this.join();
        }
      },
      onWrongSecret: () => new Notice("Collab: the server refused the secret. Check the secret in the settings."),
    });
  }

  async start(): Promise<void> {
    await this.folderPersistence.whenSynced;
    const filePaths = getFilePaths(this.folderDoc);
    const loadedNoteDocs = [...filePaths.keys()].map((fileId) => this.loadNoteDoc(fileId));
    await Promise.all(loadedNoteDocs.map((noteDoc) => noteDoc.persistence.whenSynced));
    filePaths.observe((event) => this.applyFolderDocChange(event));
    this.connection.addDoc(FOLDER_DOC_NAME, this.folderDoc);
    if (this.settings.hasJoined) {
      await this.readDiskChangesMadeWhileClosed();
      this.watchDisk();
    }
    this.connection.connect();
  }

  stop(): void {
    this.connection.disconnect();
    this.vaultEventRefs.forEach((eventRef) => this.app.vault.offref(eventRef));
    this.diskWriteTimers.forEach((timer) => window.clearTimeout(timer));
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
    const localFiles = this.listLocalNotes();
    const serverHasFiles = getFilePaths(this.folderDoc).size > 0;
    if (serverHasFiles && localFiles.length > 0) {
      new Notice(`Collab: the server already has notes, so "${this.settings.folderPath}" must be empty or missing on this device.`, 0);
      this.connection.disconnect();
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
    const localFilesByPath = new Map(this.listLocalNotes().map((file) => [this.toRelativePath(file.path)!, file]));
    for (const [fileId, relativePath] of getFilePaths(this.folderDoc)) {
      const file = localFilesByPath.get(relativePath);
      if (file === undefined) {
        deleteFile(this.folderDoc, fileId);
        continue;
      }
      localFilesByPath.delete(relativePath);
      this.diskPaths.set(fileId, relativePath);
      await this.readNoteFromDisk(fileId, file);
    }
    for (const file of localFilesByPath.values()) {
      await this.addLocalFile(file);
    }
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
    const fileId = this.findFileId(file.path);
    if (fileId === undefined || this.openNotes.has(fileId)) {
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
      for (const childFile of listNotesIn(file)) {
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
    if (newRelativePath === null) {
      this.diskPaths.delete(fileId);
      deleteFile(this.folderDoc, fileId);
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
  }

  private applyFolderDocChange(event: Y.YMapEvent<string>): void {
    event.changes.keys.forEach((change, fileId) => {
      if (change.action === "add") {
        this.loadNoteDoc(fileId);
      }
      if (change.action === "delete") {
        this.unloadNoteDoc(fileId);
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
    return noteDoc;
  }

  private unloadNoteDoc(fileId: string): void {
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return;
    }
    this.noteDocs.delete(fileId);
    this.connection.removeDoc(fileId);
    noteDoc.awareness?.destroy();
    void noteDoc.persistence.clearData();
    noteDoc.doc.destroy();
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
  }

  private syncDiskToFolderDoc(): void {
    this.queueDiskWork(async () => {
      renamePathCollisions(this.folderDoc);
      const folderPaths = new Map(getFilePaths(this.folderDoc).entries());
      const diskChanges = planDiskChanges(folderPaths, this.diskPaths);
      // Each change updates diskPaths before it touches the vault, so the vault event that follows finds nothing to do.
      for (const diskChange of diskChanges) {
        if (diskChange.kind === "delete") {
          this.diskPaths.delete(diskChange.fileId);
          await this.trashNote(diskChange.path);
        } else if (diskChange.kind === "rename") {
          this.diskPaths.set(diskChange.fileId, diskChange.toPath);
          await this.moveNote(diskChange.fromPath, diskChange.toPath);
        } else {
          this.diskPaths.set(diskChange.fileId, diskChange.path);
          await this.createNote(diskChange.fileId, diskChange.path);
        }
      }
      if (diskChanges.length > 0) {
        this.options.onFilesChanged();
      }
    });
  }

  private async trashNote(relativePath: string): Promise<void> {
    const file = this.app.vault.getFileByPath(this.toVaultPath(relativePath));
    if (file !== null) {
      await this.app.vault.trash(file, false);
    }
  }

  private async moveNote(fromRelativePath: string, toRelativePath: string): Promise<void> {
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
  }

  private async createParentFolders(vaultPath: string): Promise<void> {
    const parentPath = vaultPath.slice(0, vaultPath.lastIndexOf("/"));
    if (parentPath !== "" && this.app.vault.getFolderByPath(parentPath) === null) {
      await this.app.vault.createFolder(parentPath);
    }
  }

  private queueDiskWork(work: () => Promise<void>): void {
    this.diskWork = this.diskWork.then(work).catch((error: unknown) => console.error("Collab: a disk change failed", error));
  }

  private listLocalNotes(): TFile[] {
    const folder = this.app.vault.getFolderByPath(this.settings.folderPath);
    return folder === null ? [] : listNotesIn(folder);
  }

  private findDiskFileId(relativePath: string): string | undefined {
    for (const [fileId, diskPath] of this.diskPaths) {
      if (diskPath === relativePath) {
        return fileId;
      }
    }
    return undefined;
  }

  /** Returns null for a path outside the shared folder and for a file that is not a note. */
  private toRelativePath(vaultPath: string): string | null {
    const folderPrefix = `${normalizePath(this.settings.folderPath)}/`;
    if (!vaultPath.startsWith(folderPrefix) || !vaultPath.endsWith(".md")) {
      return null;
    }
    return vaultPath.slice(folderPrefix.length);
  }

  private toVaultPath(relativePath: string): string {
    return `${normalizePath(this.settings.folderPath)}/${relativePath}`;
  }

  // IndexedDB is shared by all vaults of this Obsidian install, so the name holds the vault id.
  private localDatabaseName(docName: string): string {
    return `collab/${this.app.appId}/${docName}`;
  }
}

function listNotesIn(folder: TFolder): TFile[] {
  return folder.children.flatMap((child) => {
    if (child instanceof TFolder) {
      return listNotesIn(child);
    }
    return child instanceof TFile && child.extension === "md" ? [child] : [];
  });
}

function pickCursorColor(deviceName: string): string {
  let hash = 0;
  for (const character of deviceName) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return CURSOR_COLORS[hash % CURSOR_COLORS.length]!;
}
