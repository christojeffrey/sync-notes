import { expect, test } from "bun:test";
import { FOLDER_DOC_NAME, SYNC_SUBPROTOCOL, addFile, encodeDocUpdateFrame } from "@obsidian-collab/protocol";
import * as Y from "yjs";
import {
  checkServer,
  describeServerAddress,
  editFile,
  joinDevice,
  makeDevice,
  PASSWORD,
  readDevice,
  readRelay,
  readServerAddress,
  relayTrust,
  shareFiles,
  startOtherRelay,
  startSync,
  useTestRelay,
  waitForAll,
  waitForDevice,
  waitUntil,
} from "./devices";

useTestRelay();

const UNREACHABLE_URL = "ws://localhost:1";

test("a typed address becomes the address of the server, and the settings show its short form", () => {
  const addresses = ["192.168.1.20", " raspberrypi ", "pi.example.ts.net", "pi.local:9000", "ws://pi.local", "https://notes.example.com"];

  const serverUrls = addresses.map(readServerAddress);

  expect(serverUrls).toEqual([
    "ws://192.168.1.20:8787",
    "ws://raspberrypi:8787",
    "ws://pi.example.ts.net:8787",
    "ws://pi.local:9000",
    "ws://pi.local",
    "wss://notes.example.com",
  ]);
  expect(serverUrls.map((serverUrl) => describeServerAddress(serverUrl!))).toEqual([
    "192.168.1.20",
    "raspberrypi",
    "pi",
    "pi.local:9000",
    "pi.local",
    "wss://notes.example.com",
  ]);
  expect(["", "my server", "ftp://pi.local"].map(readServerAddress)).toEqual([null, null, null]);
});

test("the check of an address says what is wrong with it", async () => {
  const [serverUrl] = makeDevice().settings.serverUrls;
  const credentials = { vaultName: "test", password: PASSWORD, serverKey: null };

  const accepted = await checkServer(serverUrl!, credentials);
  const withoutPassword = await checkServer(serverUrl!, { ...credentials, password: "" });
  const wrongPassword = await checkServer(serverUrl!, { ...credentials, password: "guess" });
  const unreachable = await checkServer(UNREACHABLE_URL, credentials);
  const { serverKey } = accepted as { serverKey: string };
  const otherServer = await checkServer(startOtherRelay(), { ...credentials, serverKey });
  relayTrust.isDeviceTrusted = true;
  const trusted = await checkServer(serverUrl!, { ...credentials, password: "" });

  expect([accepted, withoutPassword, wrongPassword, unreachable, otherServer, trusted].map(({ kind }) => kind)).toEqual([
    "accepted",
    "passwordNeeded",
    "wrongPassword",
    "noAnswer",
    "differentServer",
    "accepted",
  ]);
});

test("a device skips an address that does not work and another server's address, and uses the next one", async () => {
  await shareFiles({ "Plan.md": "First" });
  const [serverUrl] = makeDevice().settings.serverUrls;
  const accepted = await checkServer(serverUrl!, { vaultName: "test", password: PASSWORD, serverKey: null });
  const { serverKey } = accepted as { serverKey: string };
  const phone = makeDevice({}, { serverUrls: [UNREACHABLE_URL, startOtherRelay(), serverUrl!], serverKey });

  startSync(phone);

  await waitUntil(() => phone.statuses.some(({ kind }) => kind === "synced"), 8000);
  await waitForDevice(phone, { "Plan.md": "First" });
  expect(phone.statuses.map(({ kind }) => kind)).toContain("differentServer");
}, 15000);

test("two vaults on one server do not get each other's notes", async () => {
  const work = await shareFiles({ "Plan.md": "Work plan" });
  const personal = makeDevice({ "Plan.md": "Personal plan" }, { vaultName: "Personal" });
  startSync(personal);
  await waitUntil(() => readRelay("personal")["Plan.md"] === "Personal plan");

  await editFile(work, "Plan.md", "New work plan");
  const workPhone = await joinDevice();

  await waitForAll([work, workPhone], { "Plan.md": "New work plan" });
  expect(readDevice(personal)).toEqual({ "Plan.md": "Personal plan" });
});

test("a device whose vault name changes to another vault with notes is refused, also when it changes back", async () => {
  const personal = makeDevice({ "Private.md": "Private" }, { vaultName: "Personal" });
  startSync(personal);
  await waitUntil(() => readRelay("personal")["Private.md"] === "Private");
  const work = await shareFiles({ "Plan.md": "Work plan" });

  await work.folderSync!.stop();
  work.settings.vaultName = "Personal";
  startSync(work);
  await waitUntil(() => work.statuses.at(-1)?.kind === "joinRefused");

  expect(readDevice(work)).toEqual({ "Plan.md": "Work plan" });
  expect(readRelay("personal")).toEqual({ "Private.md": "Private" });

  await work.folderSync!.stop();
  work.settings.vaultName = "test";
  startSync(work);
  await editFile(work, "Plan.md", "New work plan");
  await waitUntil(() => readRelay()["Plan.md"] === "New work plan");
  expect(readRelay()).toEqual({ "Plan.md": "New work plan" });
});

test("a device ignores notes that another server sends before it proves who it is", async () => {
  const folderDoc = new Y.Doc();
  addFile(folderDoc, "stranger", "Stranger.md");
  const stranger = Bun.serve({
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL }, data: undefined }) ? undefined : new Response("No"),
    websocket: { message: (socket) => void socket.send(encodeDocUpdateFrame(FOLDER_DOC_NAME, Y.encodeStateAsUpdate(folderDoc))) },
  });
  const laptop = await shareFiles({ "Plan.md": "First" });
  const relayUrl = laptop.settings.serverUrls[0]!;
  await laptop.folderSync!.stop();
  laptop.settings.serverUrls = [`ws://localhost:${stranger.port}`, relayUrl];
  laptop.statuses.length = 0;

  startSync(laptop);
  await waitUntil(() => laptop.statuses.some(({ kind }) => kind === "synced"), 8000);

  expect(readRelay()).toEqual({ "Plan.md": "First" });
  await stranger.stop(true);
}, 15000);
