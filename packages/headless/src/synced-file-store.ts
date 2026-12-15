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

/** Remembers what this device last synced, so that after a restart it can tell a local change from a remote one. */
export class SyncedFileStore {
  constructor(private readonly database: Database) {
    database.run(`
      CREATE TABLE IF NOT EXISTS synced_files (
        fileId TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        inode INTEGER NOT NULL,
        modifiedMillis REAL NOT NULL,
        size INTEGER NOT NULL,
        noteState BLOB
      )
    `);
    database.run("CREATE TABLE IF NOT EXISTS folder_state (id INTEGER PRIMARY KEY CHECK (id = 1), state BLOB NOT NULL)");
  }

  loadSyncedFiles(): SyncedFile[] {
    const rows = this.database.query<SyncedFileRow, []>("SELECT * FROM synced_files").all();
    return rows.map(({ fileId, path, hash, inode, modifiedMillis, size, noteState }) => ({
      fileId,
      path,
      hash,
      stamp: { inode, modifiedMillis, size },
      noteState,
    }));
  }

  saveSyncedFile({ fileId, path, hash, stamp, noteState }: SyncedFile): void {
    this.database.run(
      "INSERT OR REPLACE INTO synced_files (fileId, path, hash, inode, modifiedMillis, size, noteState) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [fileId, path, hash, stamp.inode, stamp.modifiedMillis, stamp.size, noteState],
    );
  }

  removeSyncedFile(fileId: string): void {
    this.database.run("DELETE FROM synced_files WHERE fileId = ?", [fileId]);
  }

  loadFolderState(): Uint8Array | null {
    const row = this.database.query<{ state: Uint8Array }, []>("SELECT state FROM folder_state").get();
    return row?.state ?? null;
  }

  saveFolderState(state: Uint8Array): void {
    this.database.run("INSERT OR REPLACE INTO folder_state (id, state) VALUES (1, ?)", [state]);
  }
}
