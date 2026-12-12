import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Awareness, applyAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  FOLDER_DOC_NAME,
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
  const server = startSyncServer({ port: 0, secret: SECRET, database });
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
  const socket = new WebSocket(`ws://localhost:${port}`);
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
  const socket = new WebSocket(`ws://localhost:${port}`);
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
