import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { toVaultId } from "@obsidian-collab/protocol";
import { BlobClient } from "./blob-client";
import { FolderMirror } from "./folder-mirror";
import { LocalFolder } from "./local-folder";
import { writeServiceStatus } from "./service-status";
import { SyncLoop } from "./sync-loop";
import { SyncedFileStore } from "./synced-file-store";
import { readSyncedFolder, toDatabasePath, toStatePath } from "./synced-folder";

/** systemd starts this file for one folder, with the folder id as its argument. It does not start it again after this code. */
const NEEDS_ATTENTION_EXIT_CODE = 2;

// SyncConnection comes from the plugin and calls window.setTimeout, and Bun has no window.
Object.assign(globalThis, { window: globalThis });

const folderId = process.argv[2]!;
const { folderPath, vaultName, password, serverUrls, serverKey, isDownloadOnly } = readSyncedFolder(folderId);
if (!statSync(folderPath, { throwIfNoEntry: false })?.isDirectory()) {
  stopForAttention(`The folder ${folderPath} does not exist.`);
}

mkdirSync(toStatePath(folderId), { recursive: true });
const database = new Database(toDatabasePath(folderId), { create: true });
database.run("PRAGMA journal_mode = WAL");

const syncedFileStore = new SyncedFileStore(database);
if (!syncedFileStore.joinPlace(toVaultId(vaultName), folderPath)) {
  stopForAttention("The saved sync state is about another vault. Run sync-notes remove, then sync-notes setup.");
}

const folderMirror = new FolderMirror({
  serverUrls,
  credentials: { vaultName, password, serverKey },
  localFolder: new LocalFolder(folderPath),
  syncedFileStore,
  blobClient: new BlobClient(),
  isDownloadOnly,
  log: (message) => console.log(message),
});

let writtenStatus = "";
const syncLoop = new SyncLoop(folderPath, folderMirror, () => console.log(`Synced ${folderPath}`), () => {
  const { status } = folderMirror;
  if (JSON.stringify(status) !== writtenStatus) {
    writtenStatus = JSON.stringify(status);
    writeServiceStatus(folderId, status);
  }
});
await syncLoop.run();

function stopForAttention(reason: string): never {
  console.error(reason);
  writeServiceStatus(folderId, { kind: "stopped", reason });
  process.exit(NEEDS_ATTENTION_EXIT_CODE);
}
