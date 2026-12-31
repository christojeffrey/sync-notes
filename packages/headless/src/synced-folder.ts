import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { INSTALL_NAME } from "./install-name";

/** One folder that this computer syncs, as its settings file has it. */
export type SyncedFolder = {
  folderPath: string;
  vaultName: string;
  password: string;
  /** In the order in which they are tried. */
  serverUrls: string[];
  /** The public key of the server that has the notes. */
  serverKey: string;
  /** True: the folder follows the server, and no local change is sent. */
  isDownloadOnly: boolean;
};

const SETTINGS_PATH = join(homedir(), ".config", INSTALL_NAME);
const STATE_PATH = join(homedir(), ".local/state", INSTALL_NAME);

/** The name of the settings file, the state folder and the systemd service of a folder. */
export function toFolderId(folderPath: string): string {
  return new Bun.CryptoHasher("sha256").update(folderPath).digest("hex").slice(0, 12);
}

export function listSyncedFolders(): SyncedFolder[] {
  mkdirSync(SETTINGS_PATH, { recursive: true });
  const settingsFiles = readdirSync(SETTINGS_PATH).filter((fileName) => fileName.endsWith(".json"));
  const syncedFolders = settingsFiles.map((fileName) => readSyncedFolder(fileName.slice(0, -".json".length)));
  return syncedFolders.sort((first, second) => first.folderPath.localeCompare(second.folderPath));
}

export function readSyncedFolder(folderId: string): SyncedFolder {
  return JSON.parse(readFileSync(toSettingsPath(folderId), "utf8"));
}

/** Only this user can read the file, because it holds the password. */
export function saveSyncedFolder(syncedFolder: SyncedFolder): void {
  mkdirSync(SETTINGS_PATH, { recursive: true });
  const settingsPath = toSettingsPath(toFolderId(syncedFolder.folderPath));
  const tempPath = `${settingsPath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(syncedFolder, null, 2), { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, settingsPath);
}

export function removeSyncedFolder(folderPath: string): void {
  const folderId = toFolderId(folderPath);
  rmSync(toSettingsPath(folderId), { force: true });
  rmSync(toStatePath(folderId), { recursive: true, force: true });
}

/** The next sync then compares the folder with the server as a new device does. */
export function forgetSyncState(folderPath: string): void {
  rmSync(toStatePath(toFolderId(folderPath)), { recursive: true, force: true });
}

export function toStatePath(folderId: string): string {
  return join(STATE_PATH, folderId);
}

export function toDatabasePath(folderId: string): string {
  return join(toStatePath(folderId), "state.sqlite");
}

export function isInside(path: string, parentPath: string): boolean {
  const parentPrefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`;
  return path === parentPath || path.startsWith(parentPrefix);
}

function toSettingsPath(folderId: string): string {
  return join(SETTINGS_PATH, `${folderId}.json`);
}
