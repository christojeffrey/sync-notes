import { IndexeddbPersistence } from "y-indexeddb";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  applyTextDiff,
  getAttachmentHashes,
  getFilePaths,
  getNoteText,
  isNotePath,
  refuseTooLargeNote,
} from "@obsidian-collab/protocol";
import { isSyncablePath } from "./local-folder";
import type { SyncConnection } from "./sync-connection";

type NoteDoc = {
  doc: Y.Doc;
  persistence: IndexeddbPersistence;
  /** Made when the note first opens and kept until the doc unloads: a new Awareness restarts its clock, and other devices ignore a clock that went back. */
  awareness: Awareness | null;
  editorCount: number;
  /** False until the relay has sent the note at least once since the plugin started. */
  hasRelayState: boolean;
};

export type SyncedDocsOptions = {
  connection: SyncConnection;
  toLocalDatabaseName: (docName: string) => string;
  onNoteTextChange: (fileId: string) => void;
};

/** The folder doc and the note docs, which hold what all devices agree on. IndexedDB keeps them between sessions. */
export class SyncedDocs {
  readonly folderDoc = new Y.Doc();
  private readonly folderPersistence: IndexeddbPersistence;
  private readonly noteDocs = new Map<string, NoteDoc>();
  /** The notes whose state the relay has not sent since this device connected. */
  private readonly unsyncedNoteIds = new Set<string>();
  /** The notes that got an edit on this device which the relay has not confirmed yet. */
  private readonly unconfirmedEditIds = new Set<string>();
  private isFolderDocReceived = false;

  constructor(private readonly options: SyncedDocsOptions) {
    this.folderPersistence = new IndexeddbPersistence(options.toLocalDatabaseName(FOLDER_DOC_NAME), this.folderDoc);
    options.connection.addDoc(FOLDER_DOC_NAME, this.folderDoc);
  }

  async load(): Promise<void> {
    await this.folderPersistence.whenSynced;
    const noteFileIds = [...this.listFilePaths()].filter(([, path]) => isNotePath(path)).map(([fileId]) => fileId);
    const loadedNoteDocs = noteFileIds.map((fileId) => this.loadNoteDoc(fileId));
    await Promise.all(loadedNoteDocs.map((noteDoc) => noteDoc.persistence.whenSynced));
  }

  destroy(): void {
    for (const noteDoc of this.noteDocs.values()) {
      noteDoc.awareness?.destroy();
      void noteDoc.persistence.destroy();
    }
    void this.folderPersistence.destroy();
  }

  listFilePaths(): Map<string, string> {
    const filePaths = new Map<string, string>();
    for (const fileId of getFilePaths(this.folderDoc).keys()) {
      const path = this.findPath(fileId);
      if (path !== undefined) {
        filePaths.set(fileId, path);
      }
    }
    return filePaths;
  }

  /** Returns undefined also for an entry that no device can write, which a faulty client can add. */
  findPath(fileId: string): string | undefined {
    const path: unknown = getFilePaths(this.folderDoc).get(fileId);
    if (typeof path !== "string" || !isSyncablePath(path)) {
      return undefined;
    }
    const isAttachment = getAttachmentHashes(this.folderDoc).has(fileId);
    return isNotePath(path) && isAttachment ? undefined : path;
  }

  /** True also for an entry that findPath leaves out, whose file must not count as deleted. */
  hasFile(fileId: string): boolean {
    return getFilePaths(this.folderDoc).has(fileId);
  }

  get noteCount(): number {
    return this.noteDocs.size;
  }

  get unsyncedNoteCount(): number {
    return this.unsyncedNoteIds.size;
  }

  /** True while this device is connected and knows which files the other devices added, moved and deleted. */
  get isFolderReceived(): boolean {
    return this.isFolderDocReceived;
  }

  /** True while this device is connected and has the edits of the other devices. */
  isNoteReceived(fileId: string): boolean {
    return this.noteDocs.has(fileId) && !this.unsyncedNoteIds.has(fileId);
  }

  hasUnconfirmedEdit(fileId: string): boolean {
    return this.unconfirmedEditIds.has(fileId);
  }

  /** Called when the connection is lost, because other devices can change every doc until the relay sends it again. */
  forgetRelayStates(): void {
    this.isFolderDocReceived = false;
    for (const fileId of this.noteDocs.keys()) {
      this.unsyncedNoteIds.add(fileId);
    }
  }

  loadNoteDoc(fileId: string): NoteDoc {
    const loadedNoteDoc = this.noteDocs.get(fileId);
    if (loadedNoteDoc !== undefined) {
      return loadedNoteDoc;
    }
    const doc = new Y.Doc();
    const persistence = new IndexeddbPersistence(this.options.toLocalDatabaseName(fileId), doc);
    doc.on("update", (_update: Uint8Array, origin: unknown) => {
      if (origin !== this.options.connection && origin !== persistence) {
        this.unconfirmedEditIds.add(fileId);
      }
      this.options.onNoteTextChange(fileId);
    });
    const noteDoc: NoteDoc = { doc, persistence, awareness: null, editorCount: 0, hasRelayState: false };
    this.noteDocs.set(fileId, noteDoc);
    this.unsyncedNoteIds.add(fileId);
    this.options.connection.addDoc(fileId, doc);
    return noteDoc;
  }

  unloadNoteDoc(fileId: string): void {
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return;
    }
    this.noteDocs.delete(fileId);
    this.unsyncedNoteIds.delete(fileId);
    this.options.connection.removeDoc(fileId);
    noteDoc.awareness?.destroy();
    void noteDoc.persistence.clearData();
    noteDoc.doc.destroy();
  }

  markRelayStateReceived(docName: string): void {
    if (docName === FOLDER_DOC_NAME) {
      this.isFolderDocReceived = true;
      return;
    }
    this.unsyncedNoteIds.delete(docName);
    // A note that another device deleted keeps the mark, so that the edit survives the delete.
    if (this.hasFile(docName)) {
      this.unconfirmedEditIds.delete(docName);
    }
    const noteDoc = this.noteDocs.get(docName);
    if (noteDoc !== undefined) {
      noteDoc.hasRelayState = true;
    }
  }

  /** The text of a note or the hash of an attachment, or undefined while this device has not received it. */
  getContent(fileId: string): string | undefined {
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return getAttachmentHashes(this.folderDoc).get(fileId);
    }
    const text = getNoteText(noteDoc.doc).toString();
    return text !== "" || noteDoc.hasRelayState ? text : undefined;
  }

  getText(fileId: string): string {
    return getNoteText(this.loadNoteDoc(fileId).doc).toString();
  }

  /** Resolves when IndexedDB has the text. A record of the file that was saved earlier could make the change look sent after a crash. */
  async changeText(fileId: string, text: string): Promise<void> {
    this.refuseTooLargeText(fileId, text);
    const { doc, persistence } = this.loadNoteDoc(fileId);
    applyTextDiff(doc, text, null);
    await waitUntilStored(persistence);
  }

  /** Tries the change on a copy, because an update that is in the doc cannot be taken back. */
  private refuseTooLargeText(fileId: string, text: string): void {
    const triedDoc = new Y.Doc();
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc !== undefined) {
      Y.applyUpdate(triedDoc, Y.encodeStateAsUpdate(noteDoc.doc));
    }
    applyTextDiff(triedDoc, text, null);
    refuseTooLargeNote(Y.encodeStateAsUpdate(triedDoc));
  }

  async changeFolder(change: (folderDoc: Y.Doc) => void): Promise<void> {
    change(this.folderDoc);
    await waitUntilStored(this.folderPersistence);
  }

  isOpenInEditor(fileId: string): boolean {
    return (this.noteDocs.get(fileId)?.editorCount ?? 0) > 0;
  }

  openInEditor(fileId: string, user: { name: string; color: string; colorLight: string }): { noteText: Y.Text; awareness: Awareness } {
    const noteDoc = this.loadNoteDoc(fileId);
    noteDoc.editorCount++;
    if (noteDoc.awareness === null) {
      noteDoc.awareness = new Awareness(noteDoc.doc);
      this.options.connection.addAwareness(fileId, noteDoc.awareness);
    }
    if (noteDoc.editorCount === 1) {
      noteDoc.awareness.setLocalState({ user });
    }
    return { noteText: getNoteText(noteDoc.doc), awareness: noteDoc.awareness };
  }

  closeInEditor(fileId: string): void {
    const noteDoc = this.noteDocs.get(fileId);
    if (noteDoc === undefined) {
      return;
    }
    noteDoc.editorCount--;
    if (noteDoc.editorCount === 0) {
      noteDoc.awareness?.setLocalState(null);
    }
  }
}

async function waitUntilStored(persistence: IndexeddbPersistence): Promise<void> {
  await persistence.whenSynced;
  // IndexedDB starts this read only after the writes to the same store that came before it.
  const updatesStore = persistence.db!.transaction("updates", "readonly").objectStore("updates");
  await new Promise<void>((resolve, reject) => {
    const countRequest = updatesStore.count();
    countRequest.onsuccess = () => resolve();
    countRequest.onerror = () => reject(countRequest.error);
  });
}
