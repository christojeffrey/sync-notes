import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  FOLDER_DOC_NAME,
  SYNC_SUBPROTOCOL,
  addFile,
  checkServer,
  describeServerAddress,
  encodeDocUpdateFrame,
  readServerAddress,
} from "@sync-notes/protocol";
import { ServerIdentity } from "@sync-notes/server/src/server-identity";
import * as Y from "yjs";
import {
  editFile,
  joinDevice,
  makeDevice,
  moveToServer,
  PASSWORD,
  readDevice,
  readServer,
  readServerKey,
  removeFile,
  shareFiles,
  startOtherServer,
  startSync,
  useTestServer,
  waitForAll,
  waitForDevice,
  waitUntil,
} from "./devices";

useTestServer();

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
  const wrongPassword = await checkServer(serverUrl!, { ...credentials, password: "guess" });
  const unreachable = await checkServer(UNREACHABLE_URL, credentials);
  const { serverKey } = accepted as { serverKey: string };
  const otherServer = await checkServer(startOtherServer(), { ...credentials, serverKey });

  expect([accepted, wrongPassword, unreachable, otherServer].map(({ kind }) => kind)).toEqual([
    "accepted",
    "wrongPassword",
    "noAnswer",
    "differentServer",
  ]);
});

test("a device skips an address that does not work and another server's address, and uses the next one", async () => {
  await shareFiles({ "Plan.md": "First" });
  const [serverUrl] = makeDevice().settings.serverUrls;
  const serverKey = await readServerKey(serverUrl!);
  const phone = makeDevice({}, { serverUrls: [UNREACHABLE_URL, startOtherServer(), serverUrl!], serverKey });

  startSync(phone);

  await waitUntil(() => phone.statuses.some(({ kind }) => kind === "synced"), 8000);
  await waitForDevice(phone, { "Plan.md": "First" });
  expect(phone.statuses.map(({ kind }) => kind)).toContain("differentServer");
}, 15000);

test("two vaults on one server do not get each other's notes", async () => {
  const work = await shareFiles({ "Plan.md": "Work plan" });
  const personal = makeDevice({ "Plan.md": "Personal plan" }, { vaultName: "Personal" });
  startSync(personal);
  await waitUntil(() => readServer("personal")["Plan.md"] === "Personal plan");

  await editFile(work, "Plan.md", "New work plan");
  const workPhone = await joinDevice();

  await waitForAll([work, workPhone], { "Plan.md": "New work plan" });
  expect(readDevice(personal)).toEqual({ "Plan.md": "Personal plan" });
});

test("a device whose vault name changes to another vault with notes is refused, also when it changes back", async () => {
  const personal = makeDevice({ "Private.md": "Private" }, { vaultName: "Personal" });
  startSync(personal);
  await waitUntil(() => readServer("personal")["Private.md"] === "Private");
  const work = await shareFiles({ "Plan.md": "Work plan" });

  await work.folderSync!.stop();
  work.settings.vaultName = "Personal";
  startSync(work);
  await waitUntil(() => work.statuses.at(-1)?.kind === "joinRefused");

  expect(readDevice(work)).toEqual({ "Plan.md": "Work plan" });
  expect(readServer("personal")).toEqual({ "Private.md": "Private" });

  await work.folderSync!.stop();
  work.settings.vaultName = "test";
  startSync(work);
  await editFile(work, "Plan.md", "New work plan");
  await waitUntil(() => readServer()["Plan.md"] === "New work plan");
  expect(readServer()).toEqual({ "Plan.md": "New work plan" });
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
  const serverUrl = laptop.settings.serverUrls[0]!;
  await laptop.folderSync!.stop();
  laptop.settings.serverUrls = [`ws://localhost:${stranger.port}`, serverUrl];
  laptop.statuses.length = 0;

  startSync(laptop);
  await waitUntil(() => laptop.statuses.some(({ kind }) => kind === "synced"), 8000);

  expect(readServer()).toEqual({ "Plan.md": "First" });
  await stranger.stop(true);
}, 15000);

test("a device that moves to another server with other notes is refused, until its vault is empty", async () => {
  const otherUrl = startOtherServer();
  const stranger = makeDevice({ "Plan.md": "Other plan" }, { serverUrls: [otherUrl] });
  startSync(stranger);
  await waitUntil(() => stranger.statuses.at(-1)?.kind === "synced");
  const laptop = await shareFiles({ "Plan.md": "My plan", "Private.md": "Private" });
  const ownUrl = laptop.settings.serverUrls[0]!;
  await moveToServer(laptop, ownUrl);

  await moveToServer(laptop, otherUrl);
  await waitUntil(() => laptop.statuses.at(-1)?.kind === "joinRefused");

  expect(laptop.statuses.at(-1)?.kind).toBe("joinRefused");
  expect(laptop.folderSync!.findFileId("Plan.md")).toBeUndefined();
  expect(readDevice(laptop)).toEqual({ "Plan.md": "My plan", "Private.md": "Private" });
  expect(readDevice(stranger)).toEqual({ "Plan.md": "Other plan" });

  Object.keys(readDevice(laptop)).forEach((path) => laptop.vault.removeFile(path));
  await moveToServer(laptop, otherUrl);
  await waitForDevice(laptop, { "Plan.md": "Other plan" });
  await waitForDevice(stranger, { "Plan.md": "Other plan" });
  expect(readServer()).toEqual({ "Plan.md": "My plan", "Private.md": "Private" });
}, 15000);

test("devices that share notes move to a new empty server one after the other without conflicts", async () => {
  const laptop = await shareFiles({ "Plan.md": "My plan", "Old.md": "Old" });
  const phone = await joinDevice();
  const ownUrl = laptop.settings.serverUrls[0]!;
  await moveToServer(laptop, ownUrl);
  await moveToServer(phone, ownUrl);
  const newUrl = startOtherServer();

  await moveToServer(laptop, newUrl);
  await waitUntil(() => laptop.statuses.at(-1)?.kind === "synced");
  await moveToServer(phone, newUrl);
  await waitUntil(() => phone.statuses.at(-1)?.kind === "synced");
  await editFile(phone, "Plan.md", "New plan");
  await removeFile(phone, "Old.md");

  await waitForDevice(laptop, { "Plan.md": "New plan" });
  expect(readDevice(phone)).toEqual({ "Plan.md": "New plan" });
}, 15000);

test("a server that welcomes a device without knowing the password gets no notes", async () => {
  const { serverKey, sign } = await ServerIdentity.load(new Database(":memory:"));
  const sentFrames: unknown[] = [];
  const stranger = Bun.serve({
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL }, data: undefined }) ? undefined : new Response("No"),
    websocket: {
      message: async (socket, message) => {
        if (typeof message !== "string") {
          sentFrames.push(message);
          return;
        }
        const { nonce } = JSON.parse(message) as { nonce?: string };
        const answer = nonce === undefined ? { blobToken: "token", proof: "guess" } : { serverKey, signature: await sign(nonce), nonce };
        socket.send(JSON.stringify(answer));
      },
    },
  });
  const laptop = makeDevice({ "Plan.md": "First" }, { serverUrls: [`ws://localhost:${stranger.port}`] });

  startSync(laptop);
  await waitUntil(() => laptop.statuses.some(({ kind }) => kind === "differentServer"));
  await stranger.stop(true);

  expect(laptop.statuses.map(({ kind }) => kind)).toContain("differentServer");
  expect(sentFrames).toEqual([]);
});
