import "fake-indexeddb/auto";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { FOLDER_DOC_NAME, addFile, getAttachmentHashes, getFilePaths, getNoteText } from "@sync-notes/protocol";
import { DocUpdateStore } from "@sync-notes/server/src/doc-update-store";
import { startSyncServer } from "@sync-notes/server/src/sync-server";
import type { FolderSync as FolderSyncType, SyncStatus } from "../src/folder-sync";
import type { SyncNotesSettings } from "../src/settings";
import * as fakeObsidian from "./fake-obsidian";
import { FakeVault, Notice, network } from "./fake-obsidian";

mock.module("obsidian", () => fakeObsidian);
Object.assign(globalThis, { window: globalThis });
export const { FolderSync } = await import("../src/folder-sync");
export const { EditorBindings } = await import("../src/editor-binding");
export const { default: SyncNotesPlugin } = await import("../src/main");
export const { findServerUrls } = await import("../src/server-finder");
export const { checkServer, describeServerAddress, readServerAddress } = await import("../src/server-address");

export const PASSWORD = "test-password";
const VAULT_NAME = "test";
/** Longer than the delay of a disk write, so a wrong late write shows up. */
const QUIET_MILLIS = 400;
const SETTLE_MILLIS = 80;
const LONGEST_WAIT_MILLIS = 4000;

let database: Database;
let server: ReturnType<typeof startSyncServer>;
let blobFolderPath: string;
let runningSyncs: FolderSyncType[];
const otherServers: (typeof server)[] = [];
let vaults: FakeVault[];

/** Every test file calls this, because Bun runs the hooks of a module only for the first file that imports it. */
export function useTestServer(): void {
  beforeEach(() => {
    database = new Database(":memory:");
    blobFolderPath = mkdtempSync(join(tmpdir(), "sync-notes-plugin-"));
    server = startSyncServer({ port: 0, password: PASSWORD, database, blobFolderPath });
    runningSyncs = [];
    vaults = [];
    Notice.messages.length = 0;
    network.beforeRequest = async () => {};
    network.changeResponse = (bytes) => bytes;
  });

  afterEach(() => {
    runningSyncs.forEach((folderSync) => void folderSync.stop());
    // Bun never finishes this stop after the server refused a device.
    void server.stop(true);
    otherServers.splice(0).forEach((otherServer) => void otherServer.stop(true));
    expect(vaults.flatMap((vault) => vault.listUselessFolders())).toEqual([]);
  });
}

export async function readServerKey(serverUrl: string): Promise<string> {
  const result = await checkServer(serverUrl, { vaultName: VAULT_NAME, password: PASSWORD, serverKey: null });
  return (result as { serverKey: string }).serverKey;
}

/** Points the device to this server, as when a person removes every address and adds another one. */
export async function moveToServer(device: Device, serverUrl: string): Promise<void> {
  await device.folderSync!.stop();
  device.settings.serverUrls = [serverUrl];
  device.settings.serverKey = await readServerKey(serverUrl);
  device.statuses.length = 0;
  startSync(device);
}

/** Starts a server that has the same password and its own notes. Returns its URL. */
export function startOtherServer(): string {
  const otherDatabase = new Database(":memory:");
  const otherServer = startSyncServer({ port: 0, password: PASSWORD, database: otherDatabase, blobFolderPath });
  otherServers.push(otherServer);
  return `ws://localhost:${otherServer.port}`;
}

export type Files = Record<string, string>;

export type Device = {
  vault: FakeVault;
  settings: SyncNotesSettings;
  password: string;
  folderSync: FolderSyncType | null;
  statuses: SyncStatus[];
};

/** A path that ends with .md becomes a note, and every other path becomes an attachment with the bytes of the text. */
export function makeDevice(files: Files = {}, settings: Partial<SyncNotesSettings> = {}): Device {
  const vault = new FakeVault(crypto.randomUUID());
  vaults.push(vault);
  Object.entries(files).forEach(([path, text]) => vault.putFile(path, toFileContent(path, text)));
  const defaultSettings = { serverUrls: [`ws://localhost:${server.port}`], deviceName: "Test", folderPath: "", vaultName: VAULT_NAME, serverKey: null, isDownloadOnly: false };
  return { vault, settings: { ...defaultSettings, ...settings }, password: PASSWORD, folderSync: null, statuses: [] };
}

export function startSync(device: Device): FolderSyncType {
  const folderSync = new FolderSync({
    app: device.vault.app,
    settings: device.settings,
    password: device.password,
    onFilesChanged: () => {},
    onStatusChange: (status) => device.statuses.push(status),
  });
  runningSyncs.push(folderSync);
  device.folderSync = folderSync;
  void folderSync.start();
  return folderSync;
}

export async function closeApp(device: Device): Promise<void> {
  await device.folderSync!.stop();
}

/** Starts the app again after a kill, which gives the old one no time to finish anything. */
export async function restartKilledApp(device: Device): Promise<void> {
  device.vault.isAppKilled = true;
  void device.folderSync!.stop();
  await Bun.sleep(50);
  device.vault.restartApp();
  startSync(device);
}

/** Starts a device with these files and waits until the server has them. */
export async function shareFiles(files: Files, settings: Partial<SyncNotesSettings> = {}): Promise<Device> {
  const device = makeDevice(files, settings);
  startSync(device);
  await waitUntil(() => Bun.deepEquals(readServer(), toServerFiles(files)));
  await Bun.sleep(SETTLE_MILLIS);
  expect(readServer()).toEqual(toServerFiles(files));
  return device;
}

/** Starts an empty device and waits until it has all files of the server. */
export async function joinDevice(settings: Partial<SyncNotesSettings> = {}): Promise<Device> {
  const device = makeDevice({}, settings);
  startSync(device);
  const hasEveryContent = () => Bun.deepEquals(Object.values(toServerFiles(readDevice(device))).sort(), Object.values(readServer()).sort());
  await waitUntil(hasEveryContent);
  await Bun.sleep(SETTLE_MILLIS);
  return device;
}

/** Until the server confirms the text that a device gave a note, that device keeps the note when another device deletes it. */
export async function waitUntilEditsConfirmed(device: Device): Promise<void> {
  const localFileRecords = device.folderSync!["localFileRecords"];
  const hasUnsentEdit = () => [...localFileRecords.listFiles().keys()].some((fileId) => localFileRecords.hasUnsentEdit(fileId));
  await waitUntil(() => !hasUnsentEdit());
  expect(hasUnsentEdit()).toBe(false);
}

export async function editFile(device: Device, path: string, text: string): Promise<void> {
  await device.vault.modify(device.vault.getFileByPath(path)!, toFileContent(path, text));
}

export async function moveFile(device: Device, path: string, toPath: string): Promise<void> {
  await device.vault.rename(device.vault.getFileByPath(path)!, toPath);
}

export async function removeFile(device: Device, path: string): Promise<void> {
  await device.vault.trash(device.vault.getFileByPath(path)!);
}

export function makeNotes(noteCount: number, folderPath = "Projects"): Files {
  return Object.fromEntries(Array.from({ length: noteCount }, (_, index) => [`${folderPath}/Note ${index}.md`, `Text ${index}`]));
}

export function toFileContent(path: string, text: string): string | ArrayBuffer {
  return path.endsWith(".md") ? text : new TextEncoder().encode(text).slice().buffer;
}

export function readDevice({ vault }: Device): Files {
  return toTexts(vault.contents);
}

export function readTrash({ vault }: Device): Files {
  return toTexts(vault.trashedContents);
}

/** An attachment shows as its hash, because the server's folder doc holds no bytes. */
export function readServer(vaultName = VAULT_NAME): Files {
  const docUpdateStore = new DocUpdateStore(database);
  const folderDoc = docUpdateStore.loadDoc(toDocId(vaultName, FOLDER_DOC_NAME));
  const attachmentHashes = getAttachmentHashes(folderDoc);
  return Object.fromEntries(
    [...getFilePaths(folderDoc)].map(([fileId, path]) => [
      path,
      attachmentHashes.get(fileId) ?? getNoteText(docUpdateStore.loadDoc(toDocId(vaultName, fileId))).toString(),
    ]),
  );
}

export async function waitUntil(isDone: () => boolean, longestWaitMillis = LONGEST_WAIT_MILLIS): Promise<void> {
  const deadline = Date.now() + longestWaitMillis;
  while (!isDone() && Date.now() < deadline) {
    await Bun.sleep(10);
  }
}

export async function waitForServer(files: Files): Promise<void> {
  await waitForFiles(() => readServer(), toServerFiles(files));
}

export async function waitForDevice(device: Device, files: Files): Promise<void> {
  await waitForFiles(() => readDevice(device), files);
}

/** Waits until every device and the server have exactly these files, and nothing else follows. */
export async function waitForAll(devices: Device[], files: Files): Promise<void> {
  const isEverywhere = () => devices.every((device) => Bun.deepEquals(readDevice(device), files));
  await waitUntil(isEverywhere);
  await waitForServer(files);
  devices.forEach((device) => expect(readDevice(device)).toEqual(files));
}

async function waitForFiles(readFiles: () => Files, files: Files): Promise<void> {
  await waitUntil(() => Bun.deepEquals(readFiles(), files));
  // A wrong delete or a wrong edit can still follow the correct state.
  await Bun.sleep(QUIET_MILLIS);
  expect(readFiles()).toEqual(files);
}

function toTexts(contents: ReadonlyMap<string, string | ArrayBuffer>): Files {
  return Object.fromEntries([...contents].map(([path, content]) => [path, typeof content === "string" ? content : new TextDecoder().decode(content)]));
}

function toServerFiles(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [path, path.endsWith(".md") ? text : hashText(text)]));
}

function toDocId(vaultName: string, docName: string): string {
  return `${vaultName}/${docName}`;
}

function hashText(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Removes what the server stored, as when its data folder is lost. */
export function clearServer(): void {
  database.run("DELETE FROM doc_updates");
}

/** Closes every connection. The devices connect again by themselves. */
export async function restartServer(): Promise<void> {
  const { port } = server;
  await server.stop(true);
  server = startSyncServer({ port: port!, password: PASSWORD, database, blobFolderPath });
}

/** Stores an entry in the server's folder doc that the plugin itself would never send. */
export function addServerPath(path: string): void {
  const docUpdateStore = new DocUpdateStore(database);
  const folderDoc = new Y.Doc();
  addFile(folderDoc, path);
  docUpdateStore.appendUpdate(toDocId(VAULT_NAME, FOLDER_DOC_NAME), Y.encodeStateAsUpdate(folderDoc));
}
