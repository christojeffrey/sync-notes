import { expect, test } from "bun:test";
import {
  type Device,
  closeApp,
  editFile,
  joinDevice,
  makeNotes,
  moveFile,
  readDevice,
  readServer,
  readTrash,
  removeFile,
  restartKilledApp,
  shareFiles,
  startSync,
  useTestServer,
  waitForAll,
  waitForDevice,
  waitForServer,
  waitUntil,
  waitUntilEditsConfirmed,
} from "./devices";

useTestServer();

/** Restarts the app with no route to the server, and returns a function that restarts it with one. */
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

/** Closes the app when it has the new text of Plan.md in its database and not in the file yet. */
async function closeBeforeWrite(device: Device, newText: string): Promise<void> {
  await waitUntil(() => readServer()["Plan.md"] === newText);
  await Bun.sleep(100);
  await closeApp(device);
  expect(readDevice(device)["Plan.md"]).not.toBe(newText);
}

test("an edit made offline wins over a delete on another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await editFile(phone, "Plan.md", "First and second");
  await removeFile(laptop, "Plan.md");
  await waitForServer({ "Keep.md": "Keep" });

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
  await waitForServer({ "Keep.md": "Keep" });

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
  await waitForServer({ "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

for (const isDownloadOnly of [false, true]) {
  const deviceName = isDownloadOnly ? "download-only device" : "device";
  test(`a ${deviceName} that closed before it wrote the edit of another device follows a later delete`, async () => {
    const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
    const phone = await joinDevice({ isDownloadOnly });
    await editFile(laptop, "Plan.md", "First and second");
    await closeBeforeWrite(phone, "First and second");
    startSync(phone);
    await waitForDevice(phone, { "Plan.md": "First and second", "Keep.md": "Keep" });

    await removeFile(laptop, "Plan.md");

    await waitForAll([laptop, phone], { "Keep.md": "Keep" });
  });
}

test("a note that another device edited and then deleted while this one was closed does not come back", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  await editFile(laptop, "Plan.md", "First and second");
  await closeBeforeWrite(phone, "First and second");
  await removeFile(laptop, "Plan.md");
  await waitForServer({ "Keep.md": "Keep" });

  startSync(phone);

  await Bun.sleep(1000);
  await waitForAll([laptop, phone], { "Keep.md": "Keep" });
});

test("a note moved out of the shared folder before Obsidian saved the typed text is deleted on the other device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice({ folderPath: "Shared" });
  const fileId = phone.folderSync!.findFileId("Shared/Plan.md")!;
  const { noteText } = phone.folderSync!.openInEditor(fileId);
  noteText.insert(noteText.length, " and second");
  await Bun.sleep(800);

  await moveFile(phone, "Shared/Plan.md", "Archive/Plan.md");
  phone.folderSync!.closeInEditor(fileId);
  await editFile(phone, "Archive/Plan.md", "First and second");

  await Bun.sleep(1500);
  await waitForAll([laptop], { "Keep.md": "Keep" });
  expect(readDevice(phone)).toEqual({ "Archive/Plan.md": "First and second", "Shared/Keep.md": "Keep" });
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
  await waitForServer({ "Plan.md": "ONE two three" });

  await goOnline();

  await waitForAll([laptop, phone], { "Plan.md": "ONE two three four" });
});

test("a delete made offline does not win over an edit of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  await removeFile(phone, "Plan.md");
  await editFile(laptop, "Plan.md", "First and second");
  await waitForServer({ "Plan.md": "First and second", "Keep.md": "Keep" });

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
  await waitUntilEditsConfirmed(laptop);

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
  await waitForServer({ "Keep.md": "Keep" });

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

test("a new note or image right after the shared folder was moved away deletes nothing", async () => {
  const notes = makeNotes(10);
  const laptop = await shareFiles(notes);
  const phone = await joinDevice({ folderPath: "Shared" });
  for (const path of Object.keys(notes)) {
    await moveFile(phone, `Shared/${path}`, `Work/${path}`);
  }

  await phone.vault.create("Shared/Today.md", "Today");
  await phone.vault.createBinary("Shared/image.png", new TextEncoder().encode("image").buffer);

  await Bun.sleep(2500);
  await waitForAll([laptop], { ...notes, "Today.md": "Today", "image.png": "image" });
});

test("a note renamed offline before Obsidian saved the typed text merges once with an edit of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  const { noteText } = phone.folderSync!.openInEditor(phone.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " and second");
  await moveFile(phone, "Plan.md", "Ideas.md");
  await editFile(phone, "Ideas.md", "First and second");
  await editFile(laptop, "Plan.md", "Zero First");
  await waitForServer({ "Plan.md": "Zero First", "Keep.md": "Keep" });

  await goOnline();

  await waitForAll([laptop, phone], { "Ideas.md": "Zero First and second", "Keep.md": "Keep" });
});

test("a note deleted offline before Obsidian saved the typed text stays deleted after a restart", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const goOnline = await goOffline(phone);
  const fileId = phone.folderSync!.findFileId("Plan.md")!;
  const { noteText } = phone.folderSync!.openInEditor(fileId);
  noteText.insert(noteText.length, " and second");
  await removeFile(phone, "Plan.md");
  phone.folderSync!.closeInEditor(fileId);
  await waitUntilEditsConfirmed(laptop);

  await goOnline();

  await Bun.sleep(1000);
  await waitForAll([laptop, phone], { "Keep.md": "Keep" });
});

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
