import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Awareness, applyAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
  SYNC_SUBPROTOCOL,
  WRONG_SECRET_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
  getNoteText,
} from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";

const SECRET = "test-secret";
const NOTE_ID = "note-1";

const openSockets: WebSocket[] = [];
const runningServers: { stop: (closeActiveConnections?: boolean) => unknown }[] = [];

const blobFolderPaths: string[] = [];

afterEach(() => {
  openSockets.forEach((socket) => socket.close());
  runningServers.forEach((server) => server.stop(true));
  openSockets.length = 0;
  runningServers.length = 0;
  blobFolderPaths.forEach((blobFolderPath) => rmSync(blobFolderPath, { recursive: true, force: true }));
  blobFolderPaths.length = 0;
});

function makeBlobFolder(): string {
  const blobFolderPath = mkdtempSync(join(tmpdir(), "collab-blobs-"));
  blobFolderPaths.push(blobFolderPath);
  return blobFolderPath;
}

function startServer(database = new Database(":memory:"), blobFolderPath = makeBlobFolder()): number {
  const server = startSyncServer({ port: 0, secret: SECRET, database, blobFolderPath, isTrustedDevice: async () => false });
  runningServers.push(server);
  return server.port!;
}

type TestDevice = {
  socket: WebSocket;
  noteDoc: Y.Doc;
  awareness: Awareness;
  whenNoteSynced: Promise<void>;
  whenClosed: Promise<number>;
};

/** Connects like the plugin does: the secret first, then sync step 1 for the note. */
function connectDevice(port: number, secret: string): TestDevice {
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  socket.binaryType = "arraybuffer";
  openSockets.push(socket);
  const noteDoc = new Y.Doc();
  const awareness = new Awareness(noteDoc);
  let resolveNoteSynced: () => void;
  const whenNoteSynced = new Promise<void>((resolve) => (resolveNoteSynced = resolve));
  const whenClosed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  socket.onopen = () => {
    socket.send(secret);
    socket.send(encodeSyncStep1Frame(NOTE_ID, noteDoc));
  };
  socket.onmessage = (event: MessageEvent<ArrayBuffer>) => {
    const frame = decodeFrame(new Uint8Array(event.data));
    if (frame.kind === "awareness") {
      applyAwarenessUpdate(awareness, frame.awarenessUpdate, socket);
      return;
    }
    const { reply, isSyncStep2 } = applySyncFrame(frame, noteDoc, socket);
    if (reply !== null) {
      socket.send(reply);
    }
    if (isSyncStep2) {
      resolveNoteSynced();
    }
  };
  noteDoc.on("update", (update: Uint8Array, origin: unknown) => {
    // Before the socket opens, sync step 1 on open carries these edits, as in the plugin.
    if (origin !== socket && socket.readyState === WebSocket.OPEN) {
      socket.send(encodeDocUpdateFrame(NOTE_ID, update));
    }
  });
  return { socket, noteDoc, awareness, whenNoteSynced, whenClosed };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
}

test("a device with a wrong secret is disconnected and receives no note text", async () => {
  const port = startServer();
  const laptop = connectDevice(port, SECRET);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "private");

  const stranger = connectDevice(port, "guess");

  expect(await stranger.whenClosed).toBe(WRONG_SECRET_CLOSE_CODE);
  expect(getNoteText(stranger.noteDoc).toString()).toBe("");
});

test("a device that sends a doc frame before the secret is disconnected", async () => {
  const port = startServer();
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(socket);
  const whenClosed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  socket.onopen = () => socket.send(encodeSyncStep1Frame(FOLDER_DOC_NAME, new Y.Doc()));

  expect(await whenClosed).toBe(WRONG_SECRET_CLOSE_CODE);
});

test("typing on one device appears on the other device", async () => {
  const port = startServer();
  const laptop = connectDevice(port, SECRET);
  const phone = connectDevice(port, SECRET);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);

  getNoteText(laptop.noteDoc).insert(0, "ship v1");

  await waitFor(() => getNoteText(phone.noteDoc).toString() === "ship v1");
});

test("edits made while a device was offline merge into the server copy when it connects", async () => {
  const port = startServer();
  const laptop = connectDevice(port, SECRET);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "online ");
  const offlinePhoneDoc = new Y.Doc();
  getNoteText(offlinePhoneDoc).insert(0, "offline");

  const phone = connectDevice(port, SECRET);
  Y.applyUpdate(phone.noteDoc, Y.encodeStateAsUpdate(offlinePhoneDoc));
  await phone.whenNoteSynced;

  await waitFor(() => getNoteText(laptop.noteDoc).toString() === getNoteText(phone.noteDoc).toString());
  expect(getNoteText(laptop.noteDoc).toString()).toContain("offline");
  expect(getNoteText(laptop.noteDoc).toString()).toContain("online ");
});

test("a note survives a server restart", async () => {
  const database = new Database(":memory:");
  const firstPort = startServer(database);
  const laptop = connectDevice(firstPort, SECRET);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "kept");
  await Bun.sleep(50);
  runningServers.pop()!.stop(true);
  await laptop.whenClosed;

  const secondPort = startServer(database);
  const phone = connectDevice(secondPort, SECRET);
  await phone.whenNoteSynced;

  expect(getNoteText(phone.noteDoc).toString()).toBe("kept");
});

test("a device that opens a note late still sees the cursor of a device that opened it earlier", async () => {
  const port = startServer();
  const laptop = connectDevice(port, SECRET);
  const phone = connectDevice(port, SECRET);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);
  laptop.awareness.setLocalStateField("user", { name: "laptop" });
  laptop.socket.send(encodeAwarenessFrame(NOTE_ID, laptop.awareness, [laptop.awareness.clientID]));
  await Bun.sleep(50);

  phone.awareness.setLocalStateField("user", { name: "phone" });
  phone.socket.send(encodeAwarenessFrame(NOTE_ID, phone.awareness, [phone.awareness.clientID]));

  await waitFor(() => phone.awareness.getStates().get(laptop.awareness.clientID)?.user?.name === "laptop");
});

function hashBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function sendBlobRequest(port: number, hash: string, init: { method: string; secret: string; body?: Uint8Array<ArrayBuffer> }): Promise<Response> {
  return fetch(`http://localhost:${port}/blobs/${hash}`, {
    method: init.method,
    headers: { Authorization: `Bearer ${init.secret}` },
    body: init.body,
  });
}

test("an attachment uploaded by one device downloads with the same bytes on another device", async () => {
  const port = startServer();
  const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const hash = hashBytes(imageBytes);

  const uploadResponse = await sendBlobRequest(port, hash, { method: "PUT", secret: SECRET, body: imageBytes });
  const downloadResponse = await sendBlobRequest(port, hash, { method: "GET", secret: SECRET });

  expect(uploadResponse.status).toBe(204);
  expect(new Uint8Array(await downloadResponse.arrayBuffer())).toEqual(imageBytes);
});

test("an attachment upload with a wrong secret is refused and stores nothing", async () => {
  const port = startServer();
  const imageBytes = new Uint8Array([1, 2, 3]);
  const hash = hashBytes(imageBytes);

  const uploadResponse = await sendBlobRequest(port, hash, { method: "PUT", secret: "wrong-secret", body: imageBytes });
  const downloadResponse = await sendBlobRequest(port, hash, { method: "GET", secret: SECRET });

  expect(uploadResponse.status).toBe(401);
  expect(downloadResponse.status).toBe(404);
});

test("an attachment whose bytes do not match its hash is refused and stores nothing", async () => {
  const port = startServer();
  const claimedHash = hashBytes(new Uint8Array([1, 2, 3]));

  const uploadResponse = await sendBlobRequest(port, claimedHash, { method: "PUT", secret: SECRET, body: new Uint8Array([9, 9, 9]) });
  const downloadResponse = await sendBlobRequest(port, claimedHash, { method: "GET", secret: SECRET });

  expect(uploadResponse.status).toBe(400);
  expect(downloadResponse.status).toBe(404);
});

test("an outdated client that asks for no subprotocol is refused", async () => {
  const port = startServer();
  const socket = new WebSocket(`ws://localhost:${port}`);
  openSockets.push(socket);

  const outcome = await new Promise<string>((resolve) => {
    socket.onopen = () => resolve("opened");
    socket.onclose = () => resolve("refused");
  });

  expect(outcome).toBe("refused");
});

test("a malformed frame closes the connection of its sender and no other connection", async () => {
  const port = startServer();
  const laptop = connectDevice(port, SECRET);
  await laptop.whenNoteSynced;
  const malformedFrames = [
    new Uint8Array(),
    new Uint8Array([200, 1, 65]),
    new Uint8Array([1, 65, 1, 3, 255, 255, 255]),
    new Uint8Array([1, 65, 0, 99]),
    new Uint8Array([1, 65, 0, 2, 3, 9, 9, 9]),
  ];

  for (const malformedFrame of malformedFrames) {
    const faultyDevice = connectDevice(port, SECRET);
    await faultyDevice.whenNoteSynced;
    faultyDevice.socket.send(malformedFrame);
    expect(await faultyDevice.whenClosed).toBe(1007);
  }

  const phone = connectDevice(port, SECRET);
  await phone.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "still live");
  await waitFor(() => getNoteText(phone.noteDoc).toString() === "still live");
});

test("a doc with a damaged row gets no answer, and the other docs of that device sync", async () => {
  const database = new Database(":memory:");
  const port = startServer(database);
  database.run("INSERT INTO doc_updates (doc_id, \"update\") VALUES ('damaged-note', ?)", [new Uint8Array([1, 1, 5])]);
  const laptop = connectDevice(port, SECRET);
  const phone = connectDevice(port, SECRET);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);

  laptop.socket.send(encodeSyncStep1Frame("damaged-note", new Y.Doc()));
  getNoteText(laptop.noteDoc).insert(0, "other note");

  await waitFor(() => getNoteText(phone.noteDoc).toString() === "other note");
  expect(laptop.socket.readyState).toBe(WebSocket.OPEN);
});

test("an update that the database refuses disconnects its devices, and is stored when they connect again", async () => {
  const database = new Database(":memory:");
  const port = startServer(database);
  const laptop = connectDevice(port, SECRET);
  const phone = connectDevice(port, SECRET);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);
  database.run("CREATE TRIGGER disk_full BEFORE INSERT ON doc_updates BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  getNoteText(laptop.noteDoc).insert(0, "not lost");
  const closeCodes = await Promise.all([laptop.whenClosed, phone.whenClosed]);
  database.run("DROP TRIGGER disk_full");
  const reconnectedLaptop = connectDevice(port, SECRET);
  Y.applyUpdate(reconnectedLaptop.noteDoc, Y.encodeStateAsUpdate(laptop.noteDoc));
  await reconnectedLaptop.whenNoteSynced;
  const reconnectedPhone = connectDevice(port, SECRET);
  await reconnectedPhone.whenNoteSynced;

  expect(closeCodes).toEqual([1011, 1011]);
  await waitFor(() => getNoteText(reconnectedPhone.noteDoc).toString() === "not lost");
});

test("a device that reads too slowly is disconnected, so it does not miss a dropped frame", async () => {
  const database = new Database(":memory:");
  const port = startServer(database);
  const noteCount = 60;
  const largeDoc = new Y.Doc();
  getNoteText(largeDoc).insert(0, "x".repeat(1_000_000));
  const largeUpdate = Y.encodeStateAsUpdate(largeDoc);
  for (let noteNumber = 0; noteNumber < noteCount; noteNumber++) {
    database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [`large-${noteNumber}`, largeUpdate]);
  }

  // A WebSocket client always reads, so a plain socket plays the device that does not.
  const slowSocket = connect(port, "localhost");
  const whenEnded = new Promise<void>((resolve) => slowSocket.on("close", () => resolve()));
  slowSocket.on("error", () => {});
  slowSocket.write(
    `GET / HTTP/1.1\r\nHost: relay\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: ${SYNC_SUBPROTOCOL}\r\n` +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  await new Promise<void>((resolve) => slowSocket.once("data", () => resolve()));
  slowSocket.pause();
  slowSocket.write(encodeClientMessage(new TextEncoder().encode(SECRET), "text"));
  for (let noteNumber = 0; noteNumber < noteCount; noteNumber++) {
    slowSocket.write(encodeClientMessage(encodeSyncStep1Frame(`large-${noteNumber}`, new Y.Doc()), "binary"));
  }
  await Bun.sleep(1000);
  slowSocket.resume();

  await whenEnded;
}, 10000);

/** A WebSocket message of less than 126 bytes, masked with zeros. */
function encodeClientMessage(payload: Uint8Array, kind: "text" | "binary"): Uint8Array {
  const finalFrameOpcode = kind === "text" ? 0x81 : 0x82;
  return new Uint8Array([finalFrameOpcode, 0x80 | payload.length, 0, 0, 0, 0, ...payload]);
}

test("a connection that never sends the secret is closed", async () => {
  const port = startServer();
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(socket);

  const closeCode = await new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  expect(closeCode).toBe(1008);
}, 10000);

test("a blob that a power loss emptied is reported as missing, not served, and replaced by the next upload", async () => {
  const blobFolderPath = makeBlobFolder();
  const port = startServer(undefined, blobFolderPath);
  const imageBytes = new Uint8Array([1, 2, 3]);
  const hash = hashBytes(imageBytes);
  await sendBlobRequest(port, hash, { method: "PUT", secret: SECRET, body: imageBytes });
  writeFileSync(join(blobFolderPath, hash), "");

  const missingHashes = await askMissingHashes(port, [hash]).then((response) => response.json());
  const damagedDownload = await sendBlobRequest(port, hash, { method: "GET", secret: SECRET });
  await sendBlobRequest(port, hash, { method: "PUT", secret: SECRET, body: imageBytes });
  const download = await sendBlobRequest(port, hash, { method: "GET", secret: SECRET });

  expect(missingHashes).toEqual([hash]);
  expect(damagedDownload.status).toBe(404);
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(imageBytes);
  expect(await askMissingHashes(port, [hash]).then((response) => response.json())).toEqual([]);
  expect(readdirSync(blobFolderPath)).toEqual([hash]);
});

test("a question about missing blobs needs the secret and accepts only hashes", async () => {
  const port = startServer();

  const strangerResponse = await askMissingHashes(port, [], "wrong-secret");
  const pathResponse = await askMissingHashes(port, ["../sync.sqlite"]);

  expect(strangerResponse.status).toBe(401);
  expect(pathResponse.status).toBe(400);
});

function askMissingHashes(port: number, hashes: string[], secret = SECRET): Promise<Response> {
  return fetch(`http://localhost:${port}/blobs/missing`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
    body: JSON.stringify(hashes),
  });
}
