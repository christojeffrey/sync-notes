import { expect, test } from "bun:test";
import {
  addServerPath,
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
  restartServer,
  shareFiles,
  startSync,
  useTestServer,
  waitForAll,
  waitForDevice,
  waitForServer,
  waitUntil,
} from "./devices";

useTestServer();

test("a change of the file in one place keeps the typing of another device that is not on disk yet", async () => {
  const laptop = await shareFiles({ "Plan.md": "title\n- [ ] task\nend" });
  const phone = await joinDevice();
  const { noteText } = laptop.folderSync!.openInEditor(laptop.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " typed on the laptop");
  await Bun.sleep(100);

  await editFile(phone, "Plan.md", "title\n- [x] task\nend");

  await waitForServer({ "Plan.md": "title\n- [x] task\nend typed on the laptop" });
  await waitForDevice(phone, { "Plan.md": "title\n- [x] task\nend typed on the laptop" });
});

test("a change of the file at the place where another device types keeps both texts", async () => {
  const laptop = await shareFiles({ "Plan.md": "word" });
  const phone = await joinDevice();
  const { noteText } = laptop.folderSync!.openInEditor(laptop.folderSync!.findFileId("Plan.md")!);
  noteText.insert(4, " laptop");
  await Bun.sleep(100);

  await editFile(phone, "Plan.md", "word phone");

  const notes = { "Plan.md": "word laptop", "Plan (conflict).md": "word phone" };
  await waitForDevice(phone, notes);
  await waitForServer(notes);
});

test("slow reads of the file do not take back what another device typed since", async () => {
  const laptop = await shareFiles({ "Plan.md": "0" });
  const phone = await joinDevice();
  phone.vault.readDelayMillis = 700;
  const { noteText } = laptop.folderSync!.openInEditor(laptop.folderSync!.findFileId("Plan.md")!);

  for (const typedText of ["1", "2", "3", "4"]) {
    noteText.insert(noteText.length, typedText);
    await Bun.sleep(350);
  }

  await waitForServer({ "Plan.md": "01234" });
  await waitForDevice(phone, { "Plan.md": "01234" });
});

test("text that another device removed completely stays in the trash of this device", async () => {
  const laptop = await shareFiles({ "Plan.md": "A long plan" });
  const phone = await joinDevice();

  await editFile(laptop, "Plan.md", "");

  await waitForAll([laptop, phone], { "Plan.md": "" });
  expect(readTrash(phone)).toEqual({ "Plan.md": "A long plan" });
});

test("a note created at a path that waits for a synced note keeps its text, and both notes stay", async () => {
  const notes = makeNotes(60);
  const laptop = await shareFiles(notes);
  const phone = makeDevice();
  startSync(phone);
  await waitUntil(() => phone.vault.contents.size >= 3);

  await phone.vault.create("Projects/Note 59.md", "Typed on the phone");

  await waitUntil(() => phone.vault.contents.size === 61);
  const files = readDevice(phone);
  expect(files["Projects/Note 59.md"]).toBe("Text 59");
  expect(files["Projects/Note 59 (conflict).md"]).toBe("Typed on the phone");
  await waitForAll([laptop, phone], { ...notes, "Projects/Note 59 (conflict).md": "Typed on the phone" });
});

test("a note created while the app starts is not overwritten by another device's note at that path", async () => {
  const laptop = await shareFiles(makeNotes(10));
  const phone = await joinDevice();
  await closeApp(phone);
  await laptop.vault.create("Today.md", "From the laptop");
  await waitUntil(() => readServer()["Today.md"] !== undefined);
  phone.vault.readDelayMillis = 15;
  startSync(phone);
  await Bun.sleep(60);

  await phone.vault.create("Today.md", "From the phone");

  await waitUntil(() => phone.vault.contents.size === 12);
  expect(Object.values(readDevice(phone))).toEqual(expect.arrayContaining(["From the laptop", "From the phone"]));
  await waitForAll([laptop, phone], readServer());
});

test("an edit that is saved while the app starts reaches the server", async () => {
  const notes = { "Today.md": "Morning", ...makeNotes(10) };
  const laptop = await shareFiles(notes);
  await closeApp(laptop);
  laptop.vault.readDelayMillis = 15;
  startSync(laptop);
  await Bun.sleep(100);

  await editFile(laptop, "Today.md", "Morning\nA thought");

  await waitForAll([laptop], { ...notes, "Today.md": "Morning\nA thought" });
});

test("a name that this device refuses holds back only that note, shows as failed and deletes nothing", async () => {
  const laptop = await shareFiles({ "A.md": "a", "Plan.md": "First", "Z.md": "z" });
  const phone = await joinDevice();
  phone.vault.refusesSpecialCharacters = true;
  await moveFile(laptop, "Plan.md", "Why?.md");
  await moveFile(laptop, "A.md", "B.md");
  await waitUntil(() => phone.statuses.at(-1)?.kind === "filesFailed");
  expect(phone.statuses.at(-1)).toMatchObject({ kind: "filesFailed", failedFileCount: 1 });
  await editFile(laptop, "Why?.md", "First and second");
  await waitForDevice(phone, { "B.md": "a", "Plan.md": "First and second", "Z.md": "z" });

  await closeApp(phone);
  startSync(phone);

  await waitForDevice(phone, { "B.md": "a", "Plan.md": "First and second", "Z.md": "z" });
  await waitForServer({ "B.md": "a", "Why?.md": "First and second", "Z.md": "z" });
  expect(readTrash(laptop)).toEqual({});
});

test("a name that this device refuses does not stop the first sync of the other notes, and is tried again after a reconnect", async () => {
  const notes = { "A.md": "a", "Why?.md": "w", "Z.md": "z" };
  await shareFiles(notes);
  const phone = makeDevice();
  phone.vault.refusesSpecialCharacters = true;
  startSync(phone);
  await waitForDevice(phone, { "A.md": "a", "Z.md": "z" });
  expect(phone.statuses.at(-1)).toMatchObject({ kind: "filesFailed", failedFileCount: 1 });

  phone.vault.refusesSpecialCharacters = false;
  await restartServer();

  await waitForDevice(phone, notes);
  expect(phone.statuses.at(-1)?.kind).toBe("synced");
});

test("a folder name that is changed in the settings without a Connect does not redirect the sync to other notes", async () => {
  const laptop = await shareFiles({ "Plan.md": "First" });
  const phone = await joinDevice({ folderPath: "Team" });
  phone.vault.putFile("Plan.md", "Private");

  phone.settings.folderPath = "";
  await editFile(laptop, "Plan.md", "Second");

  await waitForDevice(phone, { "Plan.md": "Private", "Team/Plan.md": "Second" });
});

test("a rename and a delete reach an open note of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "Plan", "Old.md": "Old" });
  const phone = await joinDevice();
  for (const path of ["Plan.md", "Old.md"]) {
    phone.folderSync!.openInEditor(phone.folderSync!.findFileId(path)!);
  }

  await moveFile(laptop, "Plan.md", "Roadmap.md");
  await removeFile(laptop, "Old.md");

  await waitForAll([laptop, phone], { "Roadmap.md": "Plan" });
});

test("a local edit survives when another device deletes the note", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  phone.vault.readDelayMillis = 300;

  await editFile(phone, "Plan.md", "First and second");
  await removeFile(laptop, "Plan.md");

  await waitForAll([laptop, phone], { "Keep.md": "Keep", "Plan.md": "First and second" });
});

test("two notes that swapped names on another device swap on this device", async () => {
  const laptop = await shareFiles({ "A.md": "a", "B.md": "b" });
  const phone = await joinDevice();
  await closeApp(phone);
  await moveFile(laptop, "A.md", "Temporary.md");
  await waitUntil(() => readServer()["Temporary.md"] === "a");
  await moveFile(laptop, "B.md", "A.md");
  await waitUntil(() => readServer()["A.md"] === "b");
  await moveFile(laptop, "Temporary.md", "B.md");
  await waitForServer({ "A.md": "b", "B.md": "a" });

  startSync(phone);

  await waitForAll([laptop, phone], { "A.md": "b", "B.md": "a" });
  expect(readTrash(phone)).toEqual({});
});

test("the status says synced after a new note, a rename and an edit", async () => {
  const laptop = await shareFiles({ "Plan.md": "Plan" });

  await laptop.vault.create("New.md", "New");
  await moveFile(laptop, "Plan.md", "Roadmap.md");
  await editFile(laptop, "Roadmap.md", "Roadmap");

  await waitForAll([laptop], { "New.md": "New", "Roadmap.md": "Roadmap" });
  expect(laptop.statuses.at(-1)).toMatchObject({ kind: "synced", noteCount: 2, attachmentCount: 0 });
});

test("a path of a faulty client that leads out of the shared folder is not written and does not stop the other notes", async () => {
  const laptop = await shareFiles({ "Plan.md": "Plan" });
  const phone = makeDevice();
  addServerPath("../Outside.md");
  addServerPath(".obsidian/plugins/sync-notes/main.js");

  startSync(phone);

  await waitForDevice(phone, { "Plan.md": "Plan" });
  expect(readDevice(laptop)).toEqual({ "Plan.md": "Plan" });
});

test("folders that another device renamed or deleted do not stay behind empty", async () => {
  const laptop = await shareFiles({ "old/deep/Plan.md": "Plan", "gone/Note.md": "Note", "kept/One.md": "1", "kept/Two.md": "2" });
  const phone = await joinDevice();

  await moveFile(laptop, "old/deep/Plan.md", "new/Plan.md");
  await removeFile(laptop, "gone/Note.md");
  await removeFile(laptop, "kept/One.md");

  await waitForDevice(phone, { "new/Plan.md": "Plan", "kept/Two.md": "2" });
  expect(phone.vault.listFolders()).toEqual(["kept", "new"]);
});

test("a file that a person creates while a note of another device is written at its path is kept", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep" });
  const phone = await joinDevice();
  const { createFolder } = phone.vault;
  phone.vault.createFolder = async (path) => {
    await createFolder.call(phone.vault, path);
    if (phone.vault.getFileByPath("New/Plan.md") === null) {
      await phone.vault.create("New/Plan.md", "mine");
    }
  };

  await laptop.vault.create("New/Plan.md", "theirs");

  await waitForAll([laptop, phone], { "Keep.md": "Keep", "New/Plan.md": "theirs", "New/Plan (conflict).md": "mine" });
});

test("an open note that a program deletes and creates again keeps its new text", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const planId = phone.folderSync!.findFileId("Plan.md")!;
  phone.folderSync!.openInEditor(planId);
  await removeFile(phone, "Plan.md");
  await phone.vault.create("Plan.md", "Rewritten");
  await Bun.sleep(100);

  phone.folderSync!.closeInEditor(planId);

  await Bun.sleep(1200);
  await waitForAll([laptop, phone], { "Plan.md": "Rewritten", "Keep.md": "Keep" });
});
