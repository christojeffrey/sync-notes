import { expect, test } from "bun:test";
import {
  type Device,
  closeApp,
  editFile,
  joinDevice,
  makeNotes,
  moveFile,
  readDevice,
  readTrash,
  removeFile,
  restartKilledApp,
  shareFiles,
  startSync,
  useTestRelay,
  waitForAll,
  waitForRelay,
  waitUntil,
} from "./devices";

useTestRelay();

/** Restarts the app with no route to the relay, and returns a function that restarts it with one. */
async function goOffline(device: Device): Promise<() => Promise<void>> {
  const { serverUrls } = device.settings;
  await closeApp(device);
  device.settings.serverUrls = ["ws://localhost:1"];
  startSync(device);
  await Bun.sleep(100);
  return async () => {
    await closeApp(device);
    device.settings.serverUrls = serverUrls;
    startSync(device);
  };
}

test("an edit made offline wins over a delete on another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await editFile(phone, "Plan.md", "First and second");
  await removeFile(laptop, "Plan.md");
  await waitForRelay({ "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("text typed offline in an open note wins over a delete on another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  const { noteText } = phone.folderSync!.openInEditor(phone.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " and second");
  await editFile(phone, "Plan.md", "First and second");
  await Bun.sleep(100);
  await removeFile(laptop, "Plan.md");
  await waitForRelay({ "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("text typed offline wins over a delete when Obsidian never saved it and the plugin wrote it to disk", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  const fileId = phone.folderSync!.findFileId("Plan.md")!;
  const { noteText } = phone.folderSync!.openInEditor(fileId);
  noteText.insert(noteText.length, " and second");
  await Bun.sleep(100);
  await restartKilledApp(phone);
  await waitUntil(() => readDevice(phone)["Plan.md"] === "First and second");
  await removeFile(laptop, "Plan.md");
  await waitForRelay({ "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("text typed offline in an open note merges once with an edit of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "one two three" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  const { noteText } = phone.folderSync!.openInEditor(phone.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " four");
  await editFile(phone, "Plan.md", "one two three four");
  await Bun.sleep(100);
  await editFile(laptop, "Plan.md", "ONE two three");
  await waitForRelay({ "Plan.md": "ONE two three" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "ONE two three four" });
});

test("a delete made offline does not win over an edit of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await removeFile(phone, "Plan.md");
  await editFile(laptop, "Plan.md", "First and second");
  await waitForRelay({ "Plan.md": "First and second", "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("deletes, renames and new notes made offline reach the other device", async () => {
  const laptop = await shareFiles({ "Remove.md": "Remove", "Old.md": "Moved", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await removeFile(phone, "Remove.md");
  await moveFile(phone, "Old.md", "New.md");
  await phone.vault.create("Added.md", "Added");

  await goOnline();

  await waitForAll([laptop, phone], { "New.md": "Moved", "Keep.md": "Keep", "Added.md": "Added" });
  expect(Object.keys(readTrash(laptop))).toEqual(["Remove.md"]);
});

test("an attachment renamed offline and deleted on another device stays on both", async () => {
  const laptop = await shareFiles({ "pic.png": "pixels", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await moveFile(phone, "pic.png", "new.png");
  await removeFile(laptop, "pic.png");
  await waitForRelay({ "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "new.png": "pixels", "Keep.md": "Keep" });
});

test("a shared folder that is renamed while the app runs is restored and deletes nothing", async () => {
  const notes = makeNotes(40);
  const laptop = await shareFiles(notes);
  const phone = await joinDevice({ folderPath: "Shared" });
  for (const path of Object.keys(notes)) {
    await moveFile(phone, `Shared/${path}`, `Work/${path}`);
  }

  const notesOnPhone = Object.fromEntries(Object.entries(notes).flatMap(([path, text]) => [[`Work/${path}`, text], [`Shared/${path}`, text]]));
  await waitUntil(() => Object.keys(readDevice(phone)).length === 80);
  expect(readDevice(phone)).toEqual(notesOnPhone);
  await waitForAll([laptop], notes);
});

test("a new note of another device that arrives while the shared folder is moved away deletes nothing", async () => {
  const notes = makeNotes(40);
  const laptop = await shareFiles(notes);
  const phone = await joinDevice({ folderPath: "Shared" });
  for (const path of Object.keys(notes)) {
    await moveFile(phone, `Shared/${path}`, `Work/${path}`);
  }

  await laptop.vault.create("New.md", "New");

  await waitUntil(() => Object.keys(readDevice(phone)).length === 81);
  expect(Object.keys(readDevice(phone))).toHaveLength(81);
  await waitForAll([laptop], { ...notes, "New.md": "New" });
}, 10_000);

test("a big folder that a person deletes while the app runs is deleted on the other device", async () => {
  const laptop = await shareFiles({ ...makeNotes(40), "Keep.md": "Keep" });
  const phone = await joinDevice();

  await Promise.all(Object.keys(makeNotes(40)).map((path) => removeFile(laptop, path)));

  await waitForAll([laptop, phone], { "Keep.md": "Keep" });
  expect(Object.keys(readTrash(phone))).toHaveLength(40);
});

test("a note above 16 MB does not stop the sync of the others", async () => {
  const laptop = await shareFiles({ "Small.md": "small" });
  const phone = await joinDevice();

  await laptop.vault.create("Big.md", "x".repeat(17 * 1024 * 1024));
  await laptop.vault.create("After.md", "after");

  await waitUntil(() => readDevice(phone)["After.md"] === "after");
  expect(readDevice(phone)).toEqual({ "Small.md": "small", "After.md": "after" });
  expect(laptop.statuses.at(-1)).toMatchObject({ kind: "filesFailed", failedFileCount: 1 });
});
