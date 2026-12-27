import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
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

afterEach(() => {
  openSockets.forEach((socket) => socket.close());
  runningServers.forEach((server) => server.stop(true));
  openSockets.length = 0;
  runningServers.length = 0;
});

function startServer(database = new Database(":memory:")): number {
  const blobFolderPath = mkdtempSync(join(tmpdir(), "collab-blobs-"));
  const server = startSyncServer({ port: 0, secret: SECRET, database, blobFolderPath });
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
