import "fake-indexeddb/auto";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOLDER_DOC_NAME, getFilePaths, getNoteText } from "@obsidian-collab/protocol";
import { DocUpdateStore } from "@obsidian-collab/server/src/doc-update-store";
import { startSyncServer } from "@obsidian-collab/server/src/sync-server";
import type { FolderSync as FolderSyncType } from "../src/folder-sync";
import type { CollabSettings } from "../src/settings";
import * as fakeObsidian from "./fake-obsidian";
import { FakeVault, Notice } from "./fake-obsidian";

mock.module("obsidian", () => fakeObsidian);
Object.assign(globalThis, { window: globalThis });
const { FolderSync } = await import("../src/folder-sync");

const SECRET = "test-secret";
const NOTE_COUNT = 40;

let database: Database;
let server: ReturnType<typeof startSyncServer>;
let runningSyncs: FolderSyncType[];

beforeEach(() => {
  database = new Database(":memory:");
  const blobFolderPath = mkdtempSync(join(tmpdir(), "collab-plugin-"));
  server = startSyncServer({ port: 0, secret: SECRET, database, blobFolderPath });
  runningSyncs = [];
  Notice.messages.length = 0;
});

afterEach(() => {
  runningSyncs.forEach((folderSync) => void folderSync.stop());
  server.stop(true);
});

type Device = { vault: FakeVault; settings: CollabSettings };

function makeDevice(notes: Record<string, string> = {}): Device {
  const vault = new FakeVault(crypto.randomUUID());
  Object.entries(notes).forEach(([path, text]) => vault.putFile(path, text));
  return { vault, settings: { serverUrls: [`ws://localhost:${server.port}`], deviceName: "Test", folderPath: "", hasJoined: false } };
}

function startSync({ vault, settings }: Device): FolderSyncType {
  const folderSync = new FolderSync({
    app: vault.app,
    settings,
    secret: SECRET,
    onJoined: async () => {},
    onFilesChanged: () => {},
    onStatusChange: () => {},
  });
  runningSyncs.push(folderSync);
  void folderSync.start();
  return folderSync;
}

function makeNotes(noteCount: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: noteCount }, (_, index) => [`Projects/Note ${index}.md`, `Text ${index}`]));
}

function readRelayNotes(): Record<string, string> {
  const docUpdateStore = new DocUpdateStore(database);
  const filePaths = [...getFilePaths(docUpdateStore.loadDoc(FOLDER_DOC_NAME))];
  return Object.fromEntries(filePaths.map(([fileId, path]) => [path, getNoteText(docUpdateStore.loadDoc(fileId)).toString()]));
}

function readVaultNotes({ vault }: Device): Record<string, string> {
  return Object.fromEntries(vault.texts);
}

async function waitUntil(isDone: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!isDone() && Date.now() < deadline) {
    await Bun.sleep(20);
  }
}

async function waitForNotes(readNotes: () => Record<string, string>, notes: Record<string, string>): Promise<void> {
  await waitUntil(() => Bun.deepEquals(readNotes(), notes));
  // A wrong delete or a wrong edit can still follow the correct state.
  await Bun.sleep(500);
  expect(readNotes()).toEqual(notes);
}

async function shareNotes(notes: Record<string, string>): Promise<Device> {
  const laptop = makeDevice(notes);
  startSync(laptop);
  await waitForNotes(readRelayNotes, notes);
  return laptop;
}

test("a first sync that the app's end interrupts continues after a restart and deletes nothing", async () => {
  const notes = makeNotes(NOTE_COUNT);
  await shareNotes(notes);
  const phone = makeDevice();
  phone.vault.createLimit = 5;
  const killedSync = startSync(phone);
  await waitUntil(() => phone.vault.texts.size === 5);
  await Bun.sleep(300);
  void killedSync.stop();
  phone.vault.restartApp();

  startSync(phone);

  await waitForNotes(() => readVaultNotes(phone), notes);
  expect(readRelayNotes()).toEqual(notes);
});

test("a second Connect during the first sync deletes and empties nothing", async () => {
  const notes = makeNotes(NOTE_COUNT);
  await shareNotes(notes);
  const phone = makeDevice();
  const firstSync = startSync(phone);
  await waitUntil(() => phone.vault.texts.size >= 5);

  await firstSync.stop();
  startSync(phone);

  await waitForNotes(() => readVaultNotes(phone), notes);
  expect(readRelayNotes()).toEqual(notes);
});

test("a note that was deleted while the app was closed is deleted on the relay", async () => {
  const laptop = await shareNotes({ "Keep.md": "Keep", "Remove.md": "Remove" });
  await runningSyncs[0]!.stop();
  laptop.vault.removeFile("Remove.md");

  startSync(laptop);

  await waitForNotes(readRelayNotes, { "Keep.md": "Keep" });
});

test("a note that was edited while the app was closed is sent", async () => {
  const laptop = await shareNotes({ "Plan.md": "First plan" });
  await runningSyncs[0]!.stop();
  laptop.vault.putFile("Plan.md", "Second plan");

  startSync(laptop);

  await waitForNotes(readRelayNotes, { "Plan.md": "Second plan" });
});

test("a folder that lost many notes while the app was closed gets them back", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = await shareNotes(notes);
  await runningSyncs[0]!.stop();
  Object.keys(notes).forEach((path) => laptop.vault.removeFile(path));

  startSync(laptop);

  await waitForNotes(() => readVaultNotes(laptop), notes);
  expect(readRelayNotes()).toEqual(notes);
  expect(Notice.messages).toEqual([expect.stringContaining(`${NOTE_COUNT} notes`)]);
});

test("a file that was only partly written stays as a conflict note, and the synced note keeps its text", async () => {
  await shareNotes({ "Plan.md": "The whole plan" });
  const phone = makeDevice();
  phone.vault.createLimit = 0;
  const killedSync = startSync(phone);
  await waitUntil(() => phone.settings.hasJoined);
  await Bun.sleep(300);
  void killedSync.stop();
  phone.vault.restartApp();
  phone.vault.putFile("Plan.md", "The wh");

  startSync(phone);

  const notes = { "Plan.md": "The whole plan", "Plan (conflict).md": "The wh" };
  await waitForNotes(() => readVaultNotes(phone), notes);
  expect(readRelayNotes()).toEqual(notes);
});
