import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { toVaultId } from "@obsidian-collab/protocol";
import { BlobClient } from "./blob-client";
import { FolderMirror, WrongPasswordError } from "./folder-mirror";
import { LocalFolder } from "./local-folder";
import { SyncLoop } from "./sync-loop";
import { SyncedFileStore } from "./synced-file-store";

/** The service does not restart after this code, because a restart finds the same problem. */
const NEEDS_ATTENTION_EXIT_CODE = 2;

// SyncConnection comes from the plugin and calls window.setTimeout, and Bun has no window.
Object.assign(globalThis, { window: globalThis });

const serverUrl = readVariable("SERVER_URL");
const vaultName = readVariable("VAULT_NAME");
const password = readVariable("SYNC_PASSWORD");
const folderPath = resolve(readVariable("FOLDER_PATH"));
const statePath = resolve(readVariable("STATE_PATH"));
if (!statSync(folderPath, { throwIfNoEntry: false })?.isDirectory()) {
  stopForAttention(`The folder ${folderPath} does not exist.`);
}

mkdirSync(dirname(statePath), { recursive: true });
const database = new Database(statePath, { create: true });
database.run("PRAGMA journal_mode = WAL");

const syncedFileStore = new SyncedFileStore(database);
if (!syncedFileStore.joinPlace(toVaultId(vaultName), folderPath)) {
  stopForAttention(`The state file ${statePath} is about another vault or folder. Set STATE_PATH to a new file.`);
}

const folderMirror = new FolderMirror({
  serverUrl,
  vaultName,
  password,
  localFolder: new LocalFolder(folderPath),
  syncedFileStore,
  blobClient: new BlobClient(serverUrl),
  isDownloadOnly: process.env.DOWNLOAD_ONLY === "1",
  log: (message) => console.log(message),
});

const syncLoop = new SyncLoop(folderPath, folderMirror, () => console.log(`Synced ${folderPath}`));
try {
  await syncLoop.run();
} catch (error) {
  if (error instanceof WrongPasswordError) {
    stopForAttention(error.message);
  }
  throw error;
}

function readVariable(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    return stopForAttention(`Set ${name}.`);
  }
  return value;
}

function stopForAttention(message: string): never {
  console.error(message);
  process.exit(NEEDS_ATTENTION_EXIT_CODE);
}
