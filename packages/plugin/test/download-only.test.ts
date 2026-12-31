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
  removeFile,
  shareFiles,
  startSync,
  toFileContent,
  useTestServer,
  waitForAll,
  waitForDevice,
  waitForServer,
} from "./devices";

useTestServer();

test("a download-only device gets every change of the other devices", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Old.md": "Old", "Remove.md": "Remove", "Board.canvas": "First" });
  const phone = await joinDevice({ isDownloadOnly: true });

  await editFile(laptop, "Plan.md", "Second");
  await editFile(laptop, "Board.canvas", "Second");
  await moveFile(laptop, "Old.md", "New.md");
  await removeFile(laptop, "Remove.md");

  await waitForAll([laptop, phone], { "Plan.md": "Second", "Board.canvas": "Second", "New.md": "Old" });
});

test("a download-only device sends no change, and leaves its changed files alone, also after a restart", async () => {
  const sharedFiles = { "Edited.md": "Edited", "Moved.md": "Moved", "Removed.md": "Removed", "Board.canvas": "Board" };
  const laptop = await shareFiles(sharedFiles);
  const phone = await joinDevice({ isDownloadOnly: true });
  await editFile(phone, "Edited.md", "Edited on the phone");
  await editFile(phone, "Board.canvas", "Board of the phone");
  await moveFile(phone, "Moved.md", "Moved on the phone.md");
  await removeFile(phone, "Removed.md");
  await phone.vault.create("New.md", "New on the phone");
  await phone.vault.create("New.png", toFileContent("New.png", "Photo of the phone"));
  const phoneFiles = {
    "Edited.md": "Edited on the phone",
    "Board.canvas": "Board of the phone",
    "Moved on the phone.md": "Moved",
    "New.md": "New on the phone",
    "New.png": "Photo of the phone",
  };
  await waitForAll([laptop], sharedFiles);

  await closeApp(phone);
  startSync(phone);
  await editFile(laptop, "Edited.md", "Edited on the laptop");
  await laptop.vault.create("New.md", "New on the laptop");

  await waitForDevice(phone, phoneFiles);
  await waitForAll([laptop], { ...sharedFiles, "Edited.md": "Edited on the laptop", "New.md": "New on the laptop" });
});

test("a device that becomes download-only does not send what it changed offline", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", ...makeNotes(2) });
  const phone = await joinDevice();
  await closeApp(phone);
  const { serverUrls } = phone.settings;
  phone.settings.serverUrls = ["ws://localhost:1"];
  startSync(phone);
  await Bun.sleep(200);
  await editFile(phone, "Plan.md", "First on the phone");
  await Bun.sleep(200);
  await closeApp(phone);

  Object.assign(phone.settings, { serverUrls, isDownloadOnly: true });
  startSync(phone);
  await Bun.sleep(500);

  expect(readServer()["Plan.md"]).toBe("First");
  await waitForAll([laptop], { "Plan.md": "First", ...makeNotes(2) });
});

/** Leaves the phone with an edit that the server never got, connected as a download-only device. */
async function makeDownloadOnlyWithUnsentEdit(phone: Device): Promise<void> {
  const { serverUrls } = phone.settings;
  await closeApp(phone);
  phone.settings.serverUrls = ["ws://localhost:1"];
  startSync(phone);
  await Bun.sleep(100);
  const { noteText } = phone.folderSync!.openInEditor(phone.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " and second");
  await editFile(phone, "Plan.md", "First and second");
  await Bun.sleep(400);
  await closeApp(phone);
  Object.assign(phone.settings, { serverUrls, isDownloadOnly: true });
  startSync(phone);
  await Bun.sleep(800);
}

test("a download-only device keeps an edit that it never sent when another device deletes the note", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  await makeDownloadOnlyWithUnsentEdit(phone);

  await removeFile(laptop, "Plan.md");

  await waitForServer({ "Keep.md": "Keep" });
  await Bun.sleep(500);
  expect(readDevice(phone)).toEqual({ "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("an edit from before a device was download-only wins over a delete when the device sends again", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  await makeDownloadOnlyWithUnsentEdit(phone);
  await closeApp(phone);
  await removeFile(laptop, "Plan.md");
  await waitForServer({ "Keep.md": "Keep" });

  phone.settings.isDownloadOnly = false;
  startSync(phone);

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
});

test("a download-only device does not bind a note to an editor", async () => {
  await shareFiles({ "Plan.md": "Plan" });
  const { folderSync } = await joinDevice({ isDownloadOnly: true });

  expect(folderSync!.canOpenInEditor(folderSync!.findFileId("Plan.md")!, "Plan")).toBe(false);
});
