import { createStores, getAllKeysValues, get, openDB } from "lib0/indexeddb";

const RECORDS_STORE = "records";
const FOLDER_STORE = "folder";
const JOINED_PLACE_KEY = "joinedPlace";

export type JoinedPlace = {
  vaultId: string;
  folderPath: string;
  /** The key of the server that this device syncs with. */
  serverKey: string | null;
  /** The key of the server at the join. It names the local databases of the docs, which stay when the server gets a new key. */
  firstServerKey: string | null;
};

export type LocalFile = {
  /** Relative to the shared folder. */
  path: string;
  /** The text of a note, or the SHA-256 hash of an attachment. */
  content: string;
};

type FileRecord = {
  /** The file as this device last completely read or wrote it, or null before its first write is complete. */
  file: LocalFile | null;
  /** What the file becomes when the current write is complete. After a crash it marks a file that may be cut off. */
  unfinishedWrite: LocalFile | null;
  /** True from the moment that this device edits the note until the server confirms that it has the edit. Until then a delete of another device must not win. */
  hasUnsentEdit: boolean;
  /** What the synced file held when the local file was deleted or moved away. It shows an edit of another device that arrived since. Missing for a file that is still there. */
  contentAtDelete?: string;
};

/** Remembers in IndexedDB which files this device had, so that after a restart it can tell a local change from a remote one. */
export class LocalFileRecords {
  private readonly records = new Map<string, FileRecord>();
  private database: IDBDatabase | null = null;
  private loadedJoinedPlace: JoinedPlace | null = null;

  constructor(private readonly databaseName: string) {}

  async load(): Promise<void> {
    const database = await openDB(this.databaseName, (newDatabase) => createStores(newDatabase, [[RECORDS_STORE], [FOLDER_STORE]]));
    this.database = database;
    const transaction = database.transaction([RECORDS_STORE, FOLDER_STORE], "readonly");
    const recordEntries: { k: string; v: FileRecord }[] = await getAllKeysValues(transaction.objectStore(RECORDS_STORE));
    recordEntries.forEach(({ k: fileId, v: record }) => this.records.set(fileId, record));
    const folderStore = database.transaction(FOLDER_STORE, "readonly").objectStore(FOLDER_STORE);
    this.loadedJoinedPlace = ((await get(folderStore, JOINED_PLACE_KEY)) as unknown as JoinedPlace | undefined) ?? null;
  }

  close(): void {
    this.database?.close();
  }

  /** The vault, folder and server that these records are about, or null when this device never joined. */
  get joinedPlace(): JoinedPlace | null {
    return this.loadedJoinedPlace;
  }

  /** Forgets every file, because records of another vault or folder would turn its missing files into deletes. */
  async startPlace(place: JoinedPlace): Promise<void> {
    this.records.clear();
    this.loadedJoinedPlace = place;
    await this.change([RECORDS_STORE, FOLDER_STORE], (transaction) => {
      transaction.objectStore(RECORDS_STORE).clear();
      transaction.objectStore(FOLDER_STORE).put(place, JOINED_PLACE_KEY);
    });
  }

  /** Keeps the records, because the server with this key has the same notes. */
  async changeServerKey(serverKey: string | null): Promise<void> {
    const place = { ...this.loadedJoinedPlace!, serverKey };
    this.loadedJoinedPlace = place;
    await this.change([FOLDER_STORE], (transaction) => transaction.objectStore(FOLDER_STORE).put(place, JOINED_PLACE_KEY));
  }

  getFile(fileId: string): LocalFile | undefined {
    return this.records.get(fileId)?.file ?? undefined;
  }

  hasUnsentEdit(fileId: string): boolean {
    return this.records.get(fileId)?.hasUnsentEdit ?? false;
  }

  findFileId(path: string): string | undefined {
    for (const [fileId, { file }] of this.records) {
      if (file?.path === path) {
        return fileId;
      }
    }
    return undefined;
  }

  listFiles(): Map<string, LocalFile> {
    const files = new Map<string, LocalFile>();
    for (const [fileId, { file }] of this.records) {
      if (file !== null) {
        files.set(fileId, file);
      }
    }
    return files;
  }

  listUnfinishedWrites(): Map<string, LocalFile> {
    const unfinishedWrites = new Map<string, LocalFile>();
    for (const [fileId, { unfinishedWrite }] of this.records) {
      if (unfinishedWrite !== null) {
        unfinishedWrites.set(fileId, unfinishedWrite);
      }
    }
    return unfinishedWrites;
  }

  async markUnsentEdit(fileId: string): Promise<void> {
    if (!this.hasUnsentEdit(fileId)) {
      const record = this.records.get(fileId) ?? { file: null, unfinishedWrite: null };
      await this.saveRecord(fileId, { ...record, hasUnsentEdit: true });
    }
  }

  async confirmEdits(fileId: string): Promise<void> {
    const record = this.records.get(fileId);
    if (record?.hasUnsentEdit) {
      await this.saveRecord(fileId, { ...record, hasUnsentEdit: false });
    }
  }

  getContentAtDelete(fileId: string): string | undefined {
    return this.records.get(fileId)?.contentAtDelete;
  }

  async saveContentAtDelete(fileId: string, contentAtDelete: string | undefined): Promise<void> {
    const record = this.records.get(fileId);
    if (record !== undefined && record.contentAtDelete !== contentAtDelete) {
      await this.saveRecord(fileId, { ...record, contentAtDelete });
    }
  }

  async startWrite(fileId: string, unfinishedWrite: LocalFile): Promise<void> {
    await this.saveRecord(fileId, { file: this.getFile(fileId) ?? null, unfinishedWrite, hasUnsentEdit: this.hasUnsentEdit(fileId) });
  }

  async finishWrite(fileId: string): Promise<void> {
    const unfinishedWrite = this.records.get(fileId)?.unfinishedWrite ?? null;
    if (unfinishedWrite !== null) {
      await this.saveRecord(fileId, { file: unfinishedWrite, unfinishedWrite: null, hasUnsentEdit: this.hasUnsentEdit(fileId) });
    }
  }

  async cancelWrite(fileId: string): Promise<void> {
    const file = this.getFile(fileId);
    if (file === undefined) {
      await this.removeFile(fileId);
      return;
    }
    await this.saveRecord(fileId, { file, unfinishedWrite: null, hasUnsentEdit: this.hasUnsentEdit(fileId) });
  }

  async saveFile(fileId: string, file: LocalFile): Promise<void> {
    await this.saveRecord(fileId, { file, unfinishedWrite: null, hasUnsentEdit: this.hasUnsentEdit(fileId) });
  }

  /** Keeps the mark of an unsent edit, because the note doc still holds that edit. */
  async removeFile(fileId: string): Promise<void> {
    await this.saveRecord(fileId, { file: null, unfinishedWrite: null, hasUnsentEdit: this.hasUnsentEdit(fileId) });
  }

  private async saveRecord(fileId: string, record: FileRecord): Promise<void> {
    if (record.file === null && record.unfinishedWrite === null && !record.hasUnsentEdit) {
      this.records.delete(fileId);
      await this.change([RECORDS_STORE], (transaction) => transaction.objectStore(RECORDS_STORE).delete(fileId));
      return;
    }
    this.records.set(fileId, record);
    await this.change([RECORDS_STORE], (transaction) => transaction.objectStore(RECORDS_STORE).put(record, fileId));
  }

  private change(storeNames: string[], makeRequests: (transaction: IDBTransaction) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = this.database!.transaction(storeNames, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Sync Notes: IndexedDB stopped a change"));
      makeRequests(transaction);
    });
  }
}
