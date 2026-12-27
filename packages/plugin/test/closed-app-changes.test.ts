import { expect, test } from "bun:test";
import {
  clearRelay,
  closeApp,
  editFile,
  joinDevice,
  makeDevice,
  makeNotes,
  readDevice,
  readRelay,
  readTrash,
  shareFiles,
  startSync,
  useTestRelay,
  waitForAll,
  waitUntil,
} from "./devices";
import { Notice } from "./fake-obsidian";

useTestRelay();

test("a note that was deleted while the app was closed is deleted on the other devices", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep", "Remove.md": "Remove" });
  const phone = await joinDevice();
  await closeApp(laptop);
  laptop.vault.removeFile("Remove.md");

  startSync(laptop);

  await waitForAll([laptop, phone], { "Keep.md": "Keep" });
});

test("a note that was deleted while the app was closed comes back when another device edited it", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep", "Plan.md": "First" });
  const phone = await joinDevice();
  await closeApp(phone);
  phone.vault.removeFile("Plan.md");
  await editFile(laptop, "Plan.md", "First and second");

  startSync(phone);

  await waitForAll([laptop, phone], { "Keep.md": "Keep", "Plan.md": "First and second" });
});

test("edits that two devices made in one note while they were closed both survive", async () => {
  const laptop = await shareFiles({ "Plan.md": "one two three" });
  const phone = await joinDevice();
  await closeApp(laptop);
  await closeApp(phone);
  laptop.vault.putFile("Plan.md", "ONE two three");
  phone.vault.putFile("Plan.md", "one two THREE");

  startSync(laptop);
  startSync(phone);

  await waitForAll([laptop, phone], { "Plan.md": "ONE two THREE" });
});

test("two notes that two devices created at one path while they were closed both stay", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep" });
  const phone = await joinDevice();
  await closeApp(laptop);
  await closeApp(phone);
  laptop.vault.putFile("New.md", "From the laptop");
  phone.vault.putFile("New.md", "From the phone");

  startSync(laptop);
  startSync(phone);
  await waitUntil(() => Object.keys(readDevice(laptop)).length === 3 && Bun.deepEquals(readDevice(laptop), readDevice(phone)));

  expect(Object.keys(readRelay()).sort()).toEqual(["Keep.md", "New (conflict).md", "New.md"]);
  expect(Object.values(readRelay()).sort()).toEqual(["From the laptop", "From the phone", "Keep"]);
  await waitForAll([laptop, phone], readRelay());
});

test("a folder of many notes that was renamed while the app was closed is renamed on the other devices", async () => {
  const laptop = await shareFiles(makeNotes(25, "Old"));
  const phone = await joinDevice();
  await closeApp(laptop);
  Object.keys(makeNotes(25, "Old")).forEach((path) => laptop.vault.moveFileWhileClosed(path, path.replace("Old/", "New/")));

  startSync(laptop);

  await waitForAll([laptop, phone], makeNotes(25, "New"));
  expect(readTrash(phone)).toEqual({});
});

test("a folder that lost all of its few notes while the app was closed gets them back", async () => {
  const files = { ...makeNotes(5), "Keep.md": "Keep" };
  const laptop = await shareFiles(files);
  await closeApp(laptop);
  Object.keys(makeNotes(5)).forEach((path) => laptop.vault.removeFile(path));

  startSync(laptop);

  await waitForAll([laptop], files);
  expect(Notice.messages).toEqual([expect.stringContaining("5 files were missing")]);
});

test("a device whose local sync state is gone is refused and duplicates nothing", async () => {
  const notes = makeNotes(5);
  await shareFiles(notes);
  const phone = await joinDevice();
  await closeApp(phone);
  // Obsidian gives a copied vault a new id, so the copy has no local database.
  phone.vault.appId = crypto.randomUUID();
  phone.settings.hasJoined = true;

  startSync(phone);
  await waitUntil(() => phone.statuses.at(-1)?.kind === "joinRefused");

  expect(phone.statuses.at(-1)).toEqual({ kind: "joinRefused" });
  expect(readRelay()).toEqual(notes);
  expect(readDevice(phone)).toEqual(notes);
});

test("a device with its own files is refused and changes nothing", async () => {
  const notes = makeNotes(5);
  await shareFiles(notes);
  const phone = makeDevice({ "Mine.md": "Mine" });

  startSync(phone);
  await waitUntil(() => phone.statuses.at(-1)?.kind === "joinRefused");

  expect(Notice.messages).toEqual([expect.stringContaining("must have no files on this device")]);
  expect(readRelay()).toEqual(notes);
  expect(readDevice(phone)).toEqual({ "Mine.md": "Mine" });
});

test("a relay that lost its data gets the notes back from a device", async () => {
  const notes = makeNotes(10);
  const laptop = await shareFiles(notes);
  await closeApp(laptop);
  await Bun.sleep(50);
  clearRelay();

  startSync(laptop);

  await waitForAll([laptop], notes);
});

test("a note that disappears while the app starts does not stop the sync of the others", async () => {
  const laptop = await shareFiles(makeNotes(10));
  await closeApp(laptop);
  laptop.vault.readDelayMillis = 15;
  startSync(laptop);
  await Bun.sleep(40);

  laptop.vault.removeFile("Projects/Note 8.md");
  await laptop.vault.create("New.md", "New");

  await waitUntil(() => readRelay()["New.md"] === "New");
  expect(readRelay()["New.md"]).toBe("New");
});
