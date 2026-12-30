import { expect, test } from "bun:test";
import {
  type Device,
  closeApp,
  editFile,
  joinDevice,
  removeFile,
  shareFiles,
  startSync,
  useTestRelay,
  waitForAll,
  waitForRelay,
  waitUntil,
} from "./devices";
import { RelayProxy } from "./relay-proxy";

useTestRelay();

const SLOW_TEST_MILLIS = 20_000;

/** Starts the closed app with a proxy that holds back this note. */
async function startWithSlowNote(device: Device, slowNoteId: string): Promise<RelayProxy> {
  const relayProxy = new RelayProxy(device.settings.serverUrls[0]!);
  relayProxy.isFrameHeld = (docName) => docName === slowNoteId;
  device.settings.serverUrls = [relayProxy.url];
  startSync(device);
  await Bun.sleep(400);
  return relayProxy;
}

async function startWithProxy(device: Device): Promise<RelayProxy> {
  await closeApp(device);
  return startWithSlowNote(device, "");
}

test("a delete made while the app was closed waits for a slow note, also when a person deletes another note", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Other.md": "Other", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const planId = phone.folderSync!.findFileId("Plan.md")!;
  await closeApp(phone);
  phone.vault.removeFile("Plan.md");
  await editFile(laptop, "Plan.md", "First and second");
  await waitForRelay({ "Plan.md": "First and second", "Other.md": "Other", "Keep.md": "Keep" });
  const relayProxy = await startWithSlowNote(phone, planId);

  await removeFile(phone, "Other.md");
  await Bun.sleep(1500);
  relayProxy.releaseHeldFrames();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
}, SLOW_TEST_MILLIS);

test("a delete of a note whose newest text has not arrived does not win over that text", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const planId = phone.folderSync!.findFileId("Plan.md")!;
  await closeApp(phone);
  await editFile(laptop, "Plan.md", "First and second");
  await waitForRelay({ "Plan.md": "First and second", "Keep.md": "Keep" });
  const relayProxy = await startWithSlowNote(phone, planId);

  await removeFile(phone, "Plan.md");
  await Bun.sleep(1500);
  relayProxy.releaseHeldFrames();

  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
}, SLOW_TEST_MILLIS);

test("an edit whose file could not be read once is sent at the next connection", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const planId = phone.folderSync!.findFileId("Plan.md")!;
  await closeApp(phone);
  phone.vault.putFile("Plan.md", "First and second");
  const relayProxy = await startWithSlowNote(phone, planId);
  const { read } = phone.vault;
  let failureCount = 0;
  phone.vault.read = async () => {
    failureCount++;
    throw new Error("EIO");
  };
  relayProxy.releaseHeldFrames();
  await waitUntil(() => failureCount > 0);
  await Bun.sleep(50);
  phone.vault.read = read;

  relayProxy.closeConnections();

  await Bun.sleep(1200);
  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
}, SLOW_TEST_MILLIS);

test("text typed on a dead connection wins over a delete on another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const relayProxy = await startWithProxy(phone);
  relayProxy.isDead = true;
  const { noteText } = phone.folderSync!.openInEditor(phone.folderSync!.findFileId("Plan.md")!);
  noteText.insert(noteText.length, " and second");
  await editFile(phone, "Plan.md", "First and second");
  await removeFile(laptop, "Plan.md");
  await waitForRelay({ "Keep.md": "Keep" });

  relayProxy.closeConnections();

  await Bun.sleep(1200);
  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
}, SLOW_TEST_MILLIS);

test("a delete made on a dead connection does not win over an edit of another device", async () => {
  const laptop = await shareFiles({ "Plan.md": "First", "Keep.md": "Keep" });
  const phone = await joinDevice();
  const relayProxy = await startWithProxy(phone);
  relayProxy.isDead = true;
  await editFile(laptop, "Plan.md", "First and second");
  await removeFile(phone, "Plan.md");
  await Bun.sleep(1500);

  relayProxy.closeConnections();

  await Bun.sleep(1200);
  await waitForAll([laptop, phone], { "Plan.md": "First and second", "Keep.md": "Keep" });
}, SLOW_TEST_MILLIS);

test("a device whose connection died notices it by itself after an edit", async () => {
  const laptop = await shareFiles({ "Plan.md": "First" });
  const phone = await joinDevice();
  const relayProxy = await startWithProxy(phone);
  relayProxy.isDead = true;
  await editFile(phone, "Plan.md", "First and second");
  await waitUntil(() => phone.statuses.at(-1)?.kind === "offline");
  expect(phone.statuses.at(-1)?.kind).not.toBe("offline");

  await Bun.sleep(7000);
  relayProxy.isDead = false;

  await Bun.sleep(3000);
  await waitForAll([laptop, phone], { "Plan.md": "First and second" });
}, SLOW_TEST_MILLIS);
