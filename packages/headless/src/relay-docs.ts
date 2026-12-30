import * as Y from "yjs";
import { FOLDER_DOC_NAME, getAttachmentHashes, getFilePaths, isNotePath } from "@obsidian-collab/protocol";
import { SyncConnection, type SyncConnectionEvents } from "@obsidian-collab/plugin/src/sync-connection";
import { isSyncablePath } from "./local-folder";
import type { BlobClient } from "./blob-client";
import type { ProblemLog } from "./problem-log";
import type { SyncedFileStore } from "./synced-file-store";

const ANSWER_TIMEOUT_MILLIS = 30_000;

export type RelayDocsOptions = {
  serverUrl: string;
  vaultName: string;
  password: string;
  isDownloadOnly: boolean;
  blobClient: BlobClient;
  syncedFileStore: SyncedFileStore;
  problemLog: ProblemLog;
  log: (message: string) => void;
};

/** The folder doc and the note docs of the relay, with what this device knows about how current they are. */
export class RelayDocs {
  readonly folderDoc = new Y.Doc();
  private readonly noteDocs = new Map<string, Y.Doc>();
  private readonly connection: SyncConnection;
  /** The docs whose state the relay has sent since this device connected. */
  private readonly receivedDocNames = new Set<string>();
  /** The notes whose doc may differ from the file on disk. */
  private readonly changedNoteIds = new Set<string>();
  private isFolderStateSaved = false;
  /** When this device last asked the relay for each note. */
  private readonly requestMillisByNoteId = new Map<string, number>();
  isPasswordWrong = false;
  /** Null while this device is not connected. */
  connectionId: string | null = null;
  /** Called when the next pass may have work from the relay. */
  onDocChange: () => void = () => {};

  constructor(private readonly options: RelayDocsOptions) {
    const direction = options.isDownloadOnly ? "receive" : "sendAndReceive";
    const events: SyncConnectionEvents = {
      onDocSynced: (docName) => {
        this.receivedDocNames.add(docName);
        this.onDocChange();
      },
      onStatusChange: (status) => {
        this.connectionId = null;
        if (status.kind === "connected") {
          this.connectionId = crypto.randomUUID();
          options.blobClient.blobToken = status.blobToken;
          this.noteDocs.forEach((_noteDoc, fileId) => this.requestMillisByNoteId.set(fileId, Date.now()));
        }
        if (status.kind === "offline") {
          this.receivedDocNames.clear();
        }
        this.isPasswordWrong = status.kind === "wrongPassword";
        if (this.isPasswordWrong) {
          this.onDocChange();
        }
        if (status.kind !== "connecting") {
          options.log(`Connection: ${status.kind}`);
        }
      },
    };
    // The relay proves that it knows the password, so this client does not need its key.
    const credentials = { vaultName: options.vaultName, password: options.password, serverKey: null, mustServerProvePassword: true };
    this.connection = new SyncConnection([options.serverUrl], credentials, events, direction);
  }

  start(): void {
    const folderState = this.options.syncedFileStore.loadFolderState();
    if (folderState !== null) {
      Y.applyUpdate(this.folderDoc, folderState);
    }
    this.folderDoc.on("update", () => {
      this.isFolderStateSaved = false;
      this.onDocChange();
    });
    this.connection.addDoc(FOLDER_DOC_NAME, this.folderDoc);
    this.updateNoteDocs();
    this.connection.connect();
  }

  stop(): void {
    this.connection.disconnect();
  }

  get isFolderReceived(): boolean {
    return this.receivedDocNames.has(FOLDER_DOC_NAME);
  }

  isNoteReceived(fileId: string): boolean {
    return this.receivedDocNames.has(fileId);
  }

  get hasReceivedAllNotes(): boolean {
    return [...this.noteDocs.keys()].every((fileId) => this.receivedDocNames.has(fileId));
  }

  /** Leaves out an entry that no device can write, which a faulty client can add. */
  listFilePaths(): Map<string, string> {
    const usablePaths = new Map<string, string>();
    for (const [fileId, path] of getFilePaths(this.folderDoc)) {
      if (this.isUsableEntry(fileId, path)) {
        usablePaths.set(fileId, path);
      } else {
        this.options.problemLog.logProblem(`Skipped ${path}: this path is not allowed`);
      }
    }
    return usablePaths;
  }

  /** True also for an entry that listFilePaths leaves out, whose file must not count as deleted. */
  hasFile(fileId: string): boolean {
    return getFilePaths(this.folderDoc).has(fileId);
  }

  /** Loads the note docs of the files that the folder doc has, and of the files that this device still has to delete. */
  updateNoteDocs(): void {
    const { syncedFileStore } = this.options;
    const noteIds = new Set([...this.listFilePaths()].filter(([, path]) => isNotePath(path)).map(([fileId]) => fileId));
    for (const { fileId, noteState } of syncedFileStore.listSyncedFiles()) {
      if (noteState !== null) {
        noteIds.add(fileId);
      }
    }
    for (const fileId of noteIds) {
      if (!this.noteDocs.has(fileId)) {
        this.addNoteDoc(fileId, syncedFileStore.findSyncedFile(fileId)?.noteState ?? null);
      }
    }
    for (const fileId of [...this.noteDocs.keys()]) {
      if (!noteIds.has(fileId)) {
        this.connection.removeDoc(fileId);
        this.noteDocs.delete(fileId);
        this.receivedDocNames.delete(fileId);
        this.changedNoteIds.delete(fileId);
        this.requestMillisByNoteId.delete(fileId);
      }
    }
  }

  findNoteDoc(fileId: string): Y.Doc | undefined {
    return this.noteDocs.get(fileId);
  }

  addNoteDoc(fileId: string, noteState: Uint8Array | null): Y.Doc {
    const noteDoc = new Y.Doc();
    if (noteState !== null) {
      Y.applyUpdate(noteDoc, noteState);
    }
    noteDoc.on("update", () => {
      this.markNoteChanged(fileId);
      this.onDocChange();
    });
    this.markNoteChanged(fileId);
    this.noteDocs.set(fileId, noteDoc);
    this.requestMillisByNoteId.set(fileId, Date.now());
    this.connection.addDoc(fileId, noteDoc);
    return noteDoc;
  }

  isNoteChanged(fileId: string): boolean {
    return this.changedNoteIds.has(fileId);
  }

  markNoteChanged(fileId: string): void {
    this.changedNoteIds.add(fileId);
  }

  markNoteUnchanged(fileId: string): void {
    this.changedNoteIds.delete(fileId);
  }

  saveFolderState(): void {
    if (!this.isFolderStateSaved) {
      this.options.syncedFileStore.saveFolderState(Y.encodeStateAsUpdate(this.folderDoc));
      this.isFolderStateSaved = true;
    }
  }

  /** The relay does not answer for a note that is damaged in its database. */
  logUnansweredNotes(): void {
    const filePaths = this.listFilePaths();
    for (const [fileId, requestMillis] of this.requestMillisByNoteId) {
      const path = filePaths.get(fileId);
      const isOverdue = Date.now() - requestMillis >= ANSWER_TIMEOUT_MILLIS;
      if (path !== undefined && isOverdue && !this.receivedDocNames.has(fileId)) {
        this.options.problemLog.logProblem(`Waiting for ${path}: the server does not send this note, see the log of the server`);
      }
    }
  }

  private isUsableEntry(fileId: string, path: unknown): path is string {
    const isAttachment = getAttachmentHashes(this.folderDoc).has(fileId);
    return typeof path === "string" && isSyncablePath(path) && isNotePath(path) !== isAttachment;
  }
}
