import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startSyncServer } from "./sync-server";

/** Starts the server with the notes and attachments that the folder holds. A new folder gives an empty server. */
export function startStoredServer(port: number, password: string, dataFolderPath: string): void {
  const blobFolderPath = join(dataFolderPath, "blobs");
  mkdirSync(blobFolderPath, { recursive: true, mode: 0o700 });
  const database = new Database(join(dataFolderPath, "sync.sqlite"), { create: true });
  database.run("PRAGMA journal_mode = WAL");
  startSyncServer({ port, password, database, blobFolderPath });
}
