import { expect, test } from "bun:test";
import {
  closeApp,
  editFile,
  joinDevice,
  makeDevice,
  moveFile,
  readDevice,
  removeFile,
  restartKilledApp,
  restartServer,
  shareFiles,
  startSync,
  toFileContent,
  useTestServer,
  waitForAll,
  waitForDevice,
  waitUntil,
} from "./devices";
import { network } from "./fake-obsidian";

useTestServer();

test("a new attachment that was cut off by a kill is written again and does not spread", async () => {
  const files = { "Photo.png": "all the bytes of the photo" };
  const laptop = await shareFiles(files);
  const phone = makeDevice();
  phone.vault.killDuringWrite = (write) => (write === "create" ? 6 : null);
  startSync(phone);
  await waitUntil(() => phone.vault.isAppKilled);

  await restartKilledApp(phone);

  await waitForAll([laptop, phone], files);
});

test("an attachment change that failed to download arrives after a restart and is not reverted", async () => {
  const laptop = await shareFiles({ "Board.canvas": "First" });
  const phone = await joinDevice();
  network.beforeRequest = async (method) => {
    if (method === "GET") {
      throw new Error("net::ERR_CONNECTION_RESET");
    }
  };
  await editFile(laptop, "Board.canvas", "Second");
  await waitUntil(() => phone.statuses.at(-1)?.kind === "filesFailed");
  expect(readDevice(phone)).toEqual({ "Board.canvas": "First" });
  network.beforeRequest = async () => {};

  await closeApp(phone);
  startSync(phone);

  await waitForAll([laptop, phone], { "Board.canvas": "Second" });
});

test("an attachment change that failed to download arrives after a reconnect", async () => {
  const laptop = await shareFiles({ "Board.canvas": "First" });
  const phone = await joinDevice();
  network.beforeRequest = async (method) => {
    if (method === "GET") {
      throw new Error("net::ERR_CONNECTION_RESET");
    }
  };
  await editFile(laptop, "Board.canvas", "Second");
  await waitUntil(() => phone.statuses.at(-1)?.kind === "filesFailed");
  network.beforeRequest = async () => {};

  await restartServer();

  await waitForAll([laptop, phone], { "Board.canvas": "Second" });
});

test("a download with wrong bytes is not written", async () => {
  await shareFiles({ "Keep.md": "Keep", "Photo.png": "all the bytes of the photo" });
  network.changeResponse = (bytes) => bytes.slice(0, 5);
  const phone = makeDevice();

  startSync(phone);

  await waitForDevice(phone, { "Keep.md": "Keep" });
  expect(phone.statuses.at(-1)).toMatchObject({ kind: "filesFailed", failedFileCount: 1 });
});

test("two different attachments that two devices add at one path both stay", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep" });
  const phone = await joinDevice();
  let failedUploadCount = 0;
  network.beforeRequest = async (method) => {
    if (method === "PUT" && failedUploadCount++ === 0) {
      throw new Error("net::ERR_TIMED_OUT");
    }
  };
  await phone.vault.create("Photo.png", toFileContent("Photo.png", "From the phone"));
  await waitUntil(() => failedUploadCount === 1);

  await laptop.vault.create("Photo.png", toFileContent("Photo.png", "From the laptop"));

  await waitForAll([laptop, phone], { "Keep.md": "Keep", "Photo.png": "From the laptop", "Photo (conflict).png": "From the phone" });
});

test("an attachment that two devices changed keeps both versions", async () => {
  const laptop = await shareFiles({ "Board.canvas": "First" });
  const phone = await joinDevice();
  await closeApp(phone);
  phone.vault.putFile("Board.canvas", toFileContent("Board.canvas", "From the phone"));
  await editFile(laptop, "Board.canvas", "From the laptop");
  await Bun.sleep(300);
  network.beforeRequest = async () => Bun.sleep(200);

  startSync(phone);

  await waitForAll([laptop, phone], { "Board.canvas": "From the laptop", "Board (conflict).canvas": "From the phone" });
});

test("an attachment that another device renames during its download arrives only at the new path", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep", "Old.png": "Photo" });
  network.beforeRequest = async (method) => Bun.sleep(method === "GET" ? 500 : 0);
  const phone = makeDevice();
  startSync(phone);
  await waitUntil(() => phone.vault.contents.has("Keep.md"));

  await moveFile(laptop, "Old.png", "New.png");

  await waitForAll([laptop, phone], { "Keep.md": "Keep", "New.png": "Photo" });
});

test("an attachment that is deleted during its upload stays deleted", async () => {
  const laptop = await shareFiles({ "Keep.md": "Keep" });
  network.beforeRequest = async () => Bun.sleep(300);
  await laptop.vault.create("Photo.png", toFileContent("Photo.png", "Photo"));
  await Bun.sleep(100);

  await removeFile(laptop, "Photo.png");
  await Bun.sleep(400);

  await waitForAll([laptop], { "Keep.md": "Keep" });
});

test("a stop during a slow attachment write leaves a complete file for the next start", async () => {
  const files = { "Photo.png": "all the bytes of the photo" };
  const laptop = await shareFiles(files);
  const phone = makeDevice();
  const createBinary = phone.vault.createBinary.bind(phone.vault);
  phone.vault.createBinary = async (path, bytes) => {
    phone.vault.putFile(path, bytes.slice(0, 3));
    await Bun.sleep(300);
    phone.vault.removeFile(path);
    await createBinary(path, bytes);
  };
  startSync(phone);
  await waitUntil(() => phone.vault.contents.size === 1);

  await closeApp(phone);
  startSync(phone);

  await waitForAll([laptop, phone], files);
});

test("a note and an attachment that share a new folder both arrive in the first sync", async () => {
  const files = { "New/Photo.png": "Photo", "New/Note.md": "Note", "Other/Photo.png": "Photo 2", "Other/Note.md": "Note 2" };
  const laptop = await shareFiles(files);

  const phone = await joinDevice();

  await waitForAll([laptop, phone], files);
});

test("an attachment whose device loses its connection right after the upload keeps both versions", async () => {
  const laptop = await shareFiles({ "pic.png": "old" });
  const phone = await joinDevice();
  let isServerRestarted = false;
  network.changeResponse = (bytes) => {
    if (!isServerRestarted) {
      isServerRestarted = true;
      void restartServer();
    }
    return bytes;
  };

  await editFile(laptop, "pic.png", "from laptop");
  await waitUntil(() => isServerRestarted);
  await editFile(phone, "pic.png", "from phone");

  const haveBoth = () => [laptop, phone].every((device) => Object.keys(readDevice(device)).length === 2);
  await waitUntil(haveBoth);
  for (const device of [laptop, phone]) {
    expect(Object.values(readDevice(device)).sort()).toEqual(["from laptop", "from phone"]);
  }
});
