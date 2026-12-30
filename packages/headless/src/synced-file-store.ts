import type { Database } from "bun:sqlite";
import type { FileStamp } from "./local-folder";

/** A file as it was when the disk and the docs last agreed on it. */
export type SyncedFile = {
  fileId: string;
  path: string;
  hash: string;
  stamp: FileStamp;
  /** The Yjs state of the note at that moment, or null for an attachment. */
  noteState: Uint8Array | null;
};

type SyncedFileRow = {
  fileId: string;
  path: string;
  hash: string;
  inode: number;
  modifiedMillis: number;
  size: number;
  noteState: Uint8Array | null;
};

type SyncedFileTable = "synced_files" | "pending_writes";

/** Remembers what this device last synced, so that after a restart it can tell a local change from a remote one. */
export class SyncedFileStore {
  private readonly syncedFiles: Map<string, SyncedFile>;

  constructor(private readonly database: Database) {
    this.createTable("synced_files");
    this.createTable("pending_writes");
    database.run("CREATE TABLE IF NOT EXISTS folder_state (id INTEGER PRIMARY KEY CHECK (id = 1), state BLOB NOT NULL)");
    database.run("CREATE TABLE IF NOT EXISTS joined_place (id INTEGER PRIMARY KEY CHECK (id = 1), place TEXT NOT NULL)");
    this.syncedFiles = new Map(this.loadRows("synced_files").map((syncedFile) => [syncedFile.fileId, syncedFile]));
  }

  /**
   * Ties this state to a vault and a folder. Returns false when it is about another one:
   * its files would then turn into deletes, or into notes of the wrong vault.
   */
  joinPlace(vaultId: string, folderPath: string): boolean {
    const place = JSON.stringify([vaultId, folderPath]);
    const joinedPlace = this.database.query<{ place: string }, []>("SELECT place FROM joined_place").get()?.place;
    if (joinedPlace === undefined && this.loadFolderState() === null && this.syncedFiles.size === 0) {
      this.database.run("INSERT INTO joined_place (id, place) VALUES (1, ?)", [place]);
      return true;
    }
    return joinedPlace === place;
  }

  listSyncedFiles(): SyncedFile[] {
    return [...this.syncedFiles.values()];
  }

  findSyncedFile(fileId: string): SyncedFile | undefined {
    return this.syncedFiles.get(fileId);
  }

  saveSyncedFile(syncedFile: SyncedFile): void {
    this.saveTogether(() => {
      this.saveRow("synced_files", syncedFile);
      this.removePendingWrite(syncedFile.fileId);
    });
    this.syncedFiles.set(syncedFile.fileId, syncedFile);
  }

  removeSyncedFile(fileId: string): void {
    this.database.run("DELETE FROM synced_files WHERE fileId = ?", [fileId]);
    this.syncedFiles.delete(fileId);
  }

  /** Files that this device was about to write. After a crash, the inode in the stamp tells whether the write reached the path. */
  listPendingWrites(): SyncedFile[] {
    return this.loadRows("pending_writes");
  }

  savePendingWrite(pendingWrite: SyncedFile): void {
    this.saveRow("pending_writes", pendingWrite);
  }

  removePendingWrite(fileId: string): void {
    this.database.run("DELETE FROM pending_writes WHERE fileId = ?", [fileId]);
  }

  loadFolderState(): Uint8Array | null {
    const row = this.database.query<{ state: Uint8Array }, []>("SELECT state FROM folder_state").get();
    return row?.state ?? null;
  }

  saveFolderState(state: Uint8Array): void {
    this.database.run("INSERT OR REPLACE INTO folder_state (id, state) VALUES (1, ?)", [state]);
  }

  /** A crash keeps all of these saves or none of them. */
  saveTogether(save: () => void): void {
    this.database.transaction(save)();
  }

  private createTable(table: SyncedFileTable): void {
    this.database.run(`
      CREATE TABLE IF NOT EXISTS ${table} (
        fileId TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        inode INTEGER NOT NULL,
        modifiedMillis REAL NOT NULL,
        size INTEGER NOT NULL,
        noteState BLOB
      )
    `);
  }

  private loadRows(table: SyncedFileTable): SyncedFile[] {
    const rows = this.database.query<SyncedFileRow, []>(`SELECT * FROM ${table}`).all();
    return rows.map(({ fileId, path, hash, inode, modifiedMillis, size, noteState }) => ({
      fileId,
      path,
      hash,
      stamp: { inode, modifiedMillis, size },
      noteState,
    }));
  }

  private saveRow(table: SyncedFileTable, { fileId, path, hash, stamp, noteState }: SyncedFile): void {
    this.database.run(
      `INSERT OR REPLACE INTO ${table} (fileId, path, hash, inode, modifiedMillis, size, noteState) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [fileId, path, hash, stamp.inode, stamp.modifiedMillis, stamp.size, noteState],
    );
  }
}
