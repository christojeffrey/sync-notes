import { expect, test } from "bun:test";
import {
  type Device,
  closeApp,
  editFile,
  joinDevice,
  makeDevice,
  makeNotes,
  moveFile,
  readDevice,
  readServer,
  readTrash,
  removeFile,
  restartKilledApp,
  restartServer,
  shareFiles,
  startSync,
  useTestServer,
  waitForAll,
  waitUntil,
} from "./devices";
import { Notice } from "./fake-obsidian";

useTestServer();

const NOTE_COUNT = 40;

function killAfterCreates(device: Device, fileCount: number): void {
  device.vault.killDuringWrite = (write) => (write === "create" && device.vault.contents.size >= fileCount ? "before" : null);
}

async function waitForKill(device: Device): Promise<void> {
  await waitUntil(() => device.vault.isAppKilled);
  expect(device.vault.isAppKilled).toBe(true);
}

test("a first sync that is killed several times ends with every note and deletes nothing", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = await shareFiles(notes);
  const phone = makeDevice();
  killAfterCreates(phone, 5);
  startSync(phone);
  await waitForKill(phone);
  await restartKilledApp(phone);
  killAfterCreates(phone, 25);
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], notes);
});

test("a second Connect during the first sync deletes and empties nothing", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = await shareFiles(notes);
  const phone = makeDevice();
  startSync(phone);
  await waitUntil(() => phone.vault.contents.size >= 5);

  await closeApp(phone);
  startSync(phone);

  await waitForAll([laptop, phone], notes);
});

test("a kill while a lost folder is restored deletes none of the notes that were not back yet", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = await shareFiles(notes);
  const phone = await joinDevice();
  await closeApp(phone);
  Object.keys(notes).forEach((path) => phone.vault.removeFile(path));
  killAfterCreates(phone, NOTE_COUNT - 10);
  startSync(phone);
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], notes);
  expect(Notice.messages).toEqual([expect.stringContaining(`all ${NOTE_COUNT} shared files were missing`)]);
});

test("a kill while a device joins again with another folder deletes none of the notes that did not arrive yet", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = await shareFiles(notes);
  const phone = await joinDevice({ folderPath: "Shared" });
  await closeApp(phone);
  Object.keys(notes).forEach((path) => phone.vault.removeFile(`Shared/${path}`));
  phone.settings.folderPath = "";
  killAfterCreates(phone, NOTE_COUNT - 10);
  startSync(phone);
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], notes);
});

test("a new note that was cut off by a kill is written again", async () => {
  const notes = { "Plan.md": "The whole plan" };
  const laptop = await shareFiles(notes);
  const phone = makeDevice();
  phone.vault.killDuringWrite = (write) => (write === "create" ? 6 : null);
  startSync(phone);
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], notes);
});

test("a changed note that was emptied by a kill does not empty the note on the other devices", async () => {
  const laptop = await shareFiles({ "Plan.md": "First" });
  const phone = await joinDevice();
  phone.vault.killDuringWrite = (write) => (write === "modify" ? 0 : null);
  await editFile(laptop, "Plan.md", "First and second");
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], { "Plan.md": "First and second" });
});

test("a kill during the renames of another device's folder rename still ends with every note at its new path", async () => {
  const laptop = await shareFiles(makeNotes(10, "Old"));
  const phone = await joinDevice();
  let renameCount = 0;
  phone.vault.killDuringWrite = (write) => (write === "rename" && ++renameCount > 3 ? "before" : null);
  for (const path of Object.keys(makeNotes(10, "Old"))) {
    await moveFile(laptop, path, path.replace("Old/", "New/"));
  }
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], makeNotes(10, "New"));
  expect(readTrash(laptop)).toEqual({});
});

test("a kill during the deletes of another device brings no note back", async () => {
  const laptop = await shareFiles({ ...makeNotes(6), "Keep.md": "Keep" });
  const phone = await joinDevice();
  let trashCount = 0;
  phone.vault.killDuringWrite = (write) => (write === "trash" && ++trashCount > 2 ? "before" : null);
  for (const path of Object.keys(makeNotes(6))) {
    await removeFile(laptop, path);
  }
  await waitForKill(phone);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], { "Keep.md": "Keep" });
});

test("a first upload that is killed goes on after a restart", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = makeDevice(notes);
  laptop.vault.readDelayMillis = 5;
  startSync(laptop);
  await waitUntil(() => Object.keys(readServer()).length >= 10);

  await restartKilledApp(laptop);

  await waitForAll([laptop], notes);
});

test("a first upload that a second Connect interrupts goes on", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = makeDevice(notes);
  laptop.vault.readDelayMillis = 5;
  startSync(laptop);
  await waitUntil(() => Object.keys(readServer()).length >= 10);

  await closeApp(laptop);
  startSync(laptop);

  await waitForAll([laptop], notes);
});

test("a first upload that loses its connection goes on after the reconnect", async () => {
  const notes = makeNotes(NOTE_COUNT);
  const laptop = makeDevice(notes);
  laptop.vault.readDelayMillis = 20;
  startSync(laptop);
  await waitUntil(() => Object.keys(readServer()).length >= 10);

  await restartServer();

  await waitForAll([laptop], notes);
});

test("a kill while many notes are imported leaves no empty note and no conflict note", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep" });
  const importedNotes = makeNotes(10, "Import");
  laptop.vault.readDelayMillis = 200;
  await Promise.all(Object.entries(importedNotes).map(([path, text]) => laptop.vault.create(path, text)));
  await Bun.sleep(60);

  await restartKilledApp(laptop);

  laptop.vault.readDelayMillis = 0;
  await waitForAll([laptop], { "Keep.md": "Keep", ...importedNotes });
});

test("stop waits for the write that is running", async () => {
  await shareFiles(makeNotes(NOTE_COUNT));
  const phone = makeDevice();
  startSync(phone);
  await waitUntil(() => phone.vault.contents.size >= 5);

  await closeApp(phone);
  const filesAtStop = readDevice(phone);
  await Bun.sleep(100);

  expect(readDevice(phone)).toEqual(filesAtStop);
});
