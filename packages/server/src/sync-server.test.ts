import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Awareness, applyAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  DeviceHandshake,
  FOLDER_DOC_NAME,
  SYNC_SUBPROTOCOL,
  type ServerHello,
  WRONG_PASSWORD_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
  getNoteText,
  provePassword,
} from "@sync-notes/protocol";
import { startSyncServer } from "./sync-server";

const PASSWORD = "test-password";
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
  const blobFolderPath = mkdtempSync(join(tmpdir(), "sync-notes-blobs-"));
  blobFolderPaths.push(blobFolderPath);
  return blobFolderPath;
}

function startServer(database = new Database(":memory:"), blobFolderPath = makeBlobFolder()): number {
  const server = startSyncServer({ port: 0, password: PASSWORD, database, blobFolderPath });
  runningServers.push(server);
  return server.port!;
}

type TestDevice = {
  socket: WebSocket;
  noteDoc: Y.Doc;
  awareness: Awareness;
  whenAccepted: Promise<{ blobToken: string; serverKey: string }>;
  whenNoteSynced: Promise<void>;
  whenClosed: Promise<number>;
};

/** Connects like the plugin does: the handshake first, then sync step 1 for the note. */
function connectDevice(port: number, password: string, vaultName = "test"): TestDevice {
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  socket.binaryType = "arraybuffer";
  openSockets.push(socket);
  const noteDoc = new Y.Doc();
  const awareness = new Awareness(noteDoc);
  let resolveNoteSynced: () => void;
  const whenNoteSynced = new Promise<void>((resolve) => (resolveNoteSynced = resolve));
  const whenClosed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  const handshake = new DeviceHandshake({ vaultName, password, serverKey: null }, (message) => socket.send(message));
  let resolveAccepted: (accepted: { blobToken: string; serverKey: string }) => void;
  const whenAccepted = new Promise<{ blobToken: string; serverKey: string }>((resolve) => (resolveAccepted = resolve));
  let isAccepted = false;

  socket.onopen = () => handshake.start();
  socket.onmessage = async (event: MessageEvent<string | ArrayBuffer>) => {
    if (typeof event.data === "string") {
      const result = await handshake.readMessage(event.data);
      if (result?.kind === "accepted") {
        isAccepted = true;
        socket.send(encodeSyncStep1Frame(NOTE_ID, noteDoc));
        resolveAccepted(result);
      }
      return;
    }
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
    // Before the handshake ends, the first sync step 1 carries these edits, as in the plugin.
    if (origin !== socket && isAccepted && socket.readyState === WebSocket.OPEN) {
      socket.send(encodeDocUpdateFrame(NOTE_ID, update));
    }
  });
  return { socket, noteDoc, awareness, whenAccepted, whenNoteSynced, whenClosed };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
}

test("a device with a wrong password is disconnected and receives no note text", async () => {
  const port = startServer();
  const laptop = connectDevice(port, PASSWORD);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "private");

  const stranger = connectDevice(port, "guess");

  expect(await stranger.whenClosed).toBe(WRONG_PASSWORD_CLOSE_CODE);
  expect(getNoteText(stranger.noteDoc).toString()).toBe("");
});

test("a device that sends a doc frame before the handshake is disconnected", async () => {
  const port = startServer();
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(socket);
  const whenClosed = new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  socket.onopen = () => socket.send(encodeSyncStep1Frame(FOLDER_DOC_NAME, new Y.Doc()));

  expect(await whenClosed).toBe(1008);
});

test("typing on one device appears on the other device", async () => {
  const port = startServer();
  const laptop = connectDevice(port, PASSWORD);
  const phone = connectDevice(port, PASSWORD);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);

  getNoteText(laptop.noteDoc).insert(0, "ship v1");

  await waitFor(() => getNoteText(phone.noteDoc).toString() === "ship v1");
});

test("edits made while a device was offline merge into the server copy when it connects", async () => {
  const port = startServer();
  const laptop = connectDevice(port, PASSWORD);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "online ");
  const offlinePhoneDoc = new Y.Doc();
  getNoteText(offlinePhoneDoc).insert(0, "offline");

  const phone = connectDevice(port, PASSWORD);
  Y.applyUpdate(phone.noteDoc, Y.encodeStateAsUpdate(offlinePhoneDoc));
  await phone.whenNoteSynced;

  await waitFor(() => getNoteText(laptop.noteDoc).toString() === getNoteText(phone.noteDoc).toString());
  expect(getNoteText(laptop.noteDoc).toString()).toContain("offline");
  expect(getNoteText(laptop.noteDoc).toString()).toContain("online ");
});

test("a note survives a server restart", async () => {
  const database = new Database(":memory:");
  const firstPort = startServer(database);
  const laptop = connectDevice(firstPort, PASSWORD);
  await laptop.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "kept");
  await Bun.sleep(50);
  runningServers.pop()!.stop(true);
  await laptop.whenClosed;

  const secondPort = startServer(database);
  const phone = connectDevice(secondPort, PASSWORD);
  await phone.whenNoteSynced;

  expect(getNoteText(phone.noteDoc).toString()).toBe("kept");
});

test("a device that opens a note late still sees the cursor of a device that opened it earlier", async () => {
  const port = startServer();
  const laptop = connectDevice(port, PASSWORD);
  const phone = connectDevice(port, PASSWORD);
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

function sendBlobRequest(port: number, hash: string, init: { method: string; blobToken: string; body?: Uint8Array<ArrayBuffer> }): Promise<Response> {
  return fetch(`http://localhost:${port}/blobs/${hash}`, {
    method: init.method,
    headers: { Authorization: `Bearer ${init.blobToken}` },
    body: init.body,
  });
}

test("an attachment uploaded by one device downloads with the same bytes on another device", async () => {
  const port = startServer();
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;
  const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const hash = hashBytes(imageBytes);

  const uploadResponse = await sendBlobRequest(port, hash, { method: "PUT", blobToken, body: imageBytes });
  const downloadResponse = await sendBlobRequest(port, hash, { method: "GET", blobToken });

  expect(uploadResponse.status).toBe(204);
  expect(new Uint8Array(await downloadResponse.arrayBuffer())).toEqual(imageBytes);
});

test("an attachment upload that pauses for longer than ten seconds still arrives", async () => {
  const port = startServer();
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;
  const imageBytes = new Uint8Array(1000).fill(7);
  const hash = hashBytes(imageBytes);
  const requestHead = [`PUT /blobs/${hash} HTTP/1.1`, "Host: localhost", `Authorization: Bearer ${blobToken}`, "Content-Length: 1000", "", ""];
  const connection = connect(port, "localhost");
  const whenAnswered = new Promise<string>((resolve) => {
    connection.on("data", (answer) => resolve(answer.toString()));
    connection.on("close", () => resolve("closed without an answer"));
  });

  connection.write(requestHead.join("\r\n"));
  connection.write(imageBytes.subarray(0, 500));
  await Bun.sleep(16_000);
  connection.write(imageBytes.subarray(500));
  const answer = await whenAnswered;
  connection.destroy();

  expect(answer).toStartWith("HTTP/1.1 204");
}, 30_000);

test("an attachment upload with a wrong token is refused and stores nothing", async () => {
  const port = startServer();
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;
  const imageBytes = new Uint8Array([1, 2, 3]);
  const hash = hashBytes(imageBytes);

  const uploadResponse = await sendBlobRequest(port, hash, { method: "PUT", blobToken: "wrong-token", body: imageBytes });
  const downloadResponse = await sendBlobRequest(port, hash, { method: "GET", blobToken });

  expect(uploadResponse.status).toBe(401);
  expect(downloadResponse.status).toBe(404);
});

test("an attachment whose bytes do not match its hash is refused and stores nothing", async () => {
  const port = startServer();
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;
  const claimedHash = hashBytes(new Uint8Array([1, 2, 3]));

  const uploadResponse = await sendBlobRequest(port, claimedHash, { method: "PUT", blobToken, body: new Uint8Array([9, 9, 9]) });
  const downloadResponse = await sendBlobRequest(port, claimedHash, { method: "GET", blobToken });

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
  const laptop = connectDevice(port, PASSWORD);
  await laptop.whenNoteSynced;
  const malformedFrames = [
    new Uint8Array(),
    new Uint8Array([200, 1, 65]),
    new Uint8Array([1, 65, 1, 3, 255, 255, 255]),
    new Uint8Array([1, 65, 0, 99]),
    new Uint8Array([1, 65, 0, 2, 3, 9, 9, 9]),
  ];

  for (const malformedFrame of malformedFrames) {
    const faultyDevice = connectDevice(port, PASSWORD);
    await faultyDevice.whenNoteSynced;
    faultyDevice.socket.send(malformedFrame);
    expect(await faultyDevice.whenClosed).toBe(1007);
  }

  const phone = connectDevice(port, PASSWORD);
  await phone.whenNoteSynced;
  getNoteText(laptop.noteDoc).insert(0, "still live");
  await waitFor(() => getNoteText(phone.noteDoc).toString() === "still live");
});

test("a doc with a damaged row gets no answer, and the other docs of that device sync", async () => {
  const database = new Database(":memory:");
  const port = startServer(database);
  database.run("INSERT INTO doc_updates (doc_id, \"update\") VALUES ('test/damaged-note', ?)", [new Uint8Array([1, 1, 5])]);
  const laptop = connectDevice(port, PASSWORD);
  const phone = connectDevice(port, PASSWORD);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);

  laptop.socket.send(encodeSyncStep1Frame("damaged-note", new Y.Doc()));
  getNoteText(laptop.noteDoc).insert(0, "other note");

  await waitFor(() => getNoteText(phone.noteDoc).toString() === "other note");
  expect(laptop.socket.readyState).toBe(WebSocket.OPEN);
});

test("an update that the database refuses disconnects its devices, and is stored when they connect again", async () => {
  const database = new Database(":memory:");
  const port = startServer(database);
  const laptop = connectDevice(port, PASSWORD);
  const phone = connectDevice(port, PASSWORD);
  await Promise.all([laptop.whenNoteSynced, phone.whenNoteSynced]);
  database.run("CREATE TRIGGER disk_full BEFORE INSERT ON doc_updates BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  getNoteText(laptop.noteDoc).insert(0, "not lost");
  const closeCodes = await Promise.all([laptop.whenClosed, phone.whenClosed]);
  database.run("DROP TRIGGER disk_full");
  const reconnectedLaptop = connectDevice(port, PASSWORD);
  Y.applyUpdate(reconnectedLaptop.noteDoc, Y.encodeStateAsUpdate(laptop.noteDoc));
  await reconnectedLaptop.whenNoteSynced;
  const reconnectedPhone = connectDevice(port, PASSWORD);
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
    database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [`test/large-${noteNumber}`, largeUpdate]);
  }

  // A WebSocket client always reads, so a plain socket plays the device that does not.
  const slowSocket = connect(port, "localhost");
  const whenEnded = new Promise<void>((resolve) => slowSocket.on("close", () => resolve()));
  slowSocket.on("error", () => {});
  slowSocket.write(
    `GET / HTTP/1.1\r\nHost: server\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: ${SYNC_SUBPROTOCOL}\r\n` +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  await new Promise<void>((resolve) => slowSocket.once("data", () => resolve()));
  const whenHello = new Promise<string>((resolve) => slowSocket.once("data", (data) => resolve(data.toString("latin1"))));
  slowSocket.write(encodeClientMessage(new TextEncoder().encode(JSON.stringify({ vaultId: "test", nonce: "" })), "text"));
  const helloFrame = await whenHello;
  const { nonce, serverKey } = JSON.parse(helloFrame.slice(helloFrame.indexOf("{"))) as ServerHello;
  const proof = await provePassword(PASSWORD, "device", nonce, serverKey);
  slowSocket.write(encodeClientMessage(new TextEncoder().encode(JSON.stringify({ proof })), "text"));
  await Bun.sleep(200);
  slowSocket.pause();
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

test("a connection that never starts the handshake is closed", async () => {
  const port = startServer();
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(socket);

  const closeCode = await new Promise<number>((resolve) => (socket.onclose = (event) => resolve(event.code)));

  expect(closeCode).toBe(1008);
}, 10000);

test("a blob that a power loss emptied is reported as missing, not served, and replaced by the next upload", async () => {
  const blobFolderPath = makeBlobFolder();
  const port = startServer(undefined, blobFolderPath);
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;
  const imageBytes = new Uint8Array([1, 2, 3]);
  const hash = hashBytes(imageBytes);
  await sendBlobRequest(port, hash, { method: "PUT", blobToken, body: imageBytes });
  writeFileSync(join(blobFolderPath, hash), "");

  const missingHashes = await askMissingHashes(port, [hash], blobToken).then((response) => response.json());
  const damagedDownload = await sendBlobRequest(port, hash, { method: "GET", blobToken });
  await sendBlobRequest(port, hash, { method: "PUT", blobToken, body: imageBytes });
  const download = await sendBlobRequest(port, hash, { method: "GET", blobToken });

  expect(missingHashes).toEqual([hash]);
  expect(damagedDownload.status).toBe(404);
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(imageBytes);
  expect(await askMissingHashes(port, [hash], blobToken).then((response) => response.json())).toEqual([]);
  expect(readdirSync(blobFolderPath)).toEqual([hash]);
});

test("a question about missing blobs needs a token and accepts only hashes", async () => {
  const port = startServer();
  const { blobToken } = await connectDevice(port, PASSWORD).whenAccepted;

  const strangerResponse = await askMissingHashes(port, [], "wrong-token");
  const pathResponse = await askMissingHashes(port, ["../sync.sqlite"], blobToken);

  expect(strangerResponse.status).toBe(401);
  expect(pathResponse.status).toBe(400);
});

function askMissingHashes(port: number, hashes: string[], blobToken: string): Promise<Response> {
  return fetch(`http://localhost:${port}/blobs/missing`, {
    method: "POST",
    headers: { Authorization: `Bearer ${blobToken}` },
    body: JSON.stringify(hashes),
  });
}

test("two vaults on one server keep their notes apart, and capitals in the name do not matter", async () => {
  const port = startServer();
  const work = connectDevice(port, PASSWORD, "Work");
  await work.whenNoteSynced;
  getNoteText(work.noteDoc).insert(0, "work text");

  const otherWork = connectDevice(port, PASSWORD, " work ");
  const personal = connectDevice(port, PASSWORD, "Personal");
  await Promise.all([otherWork.whenNoteSynced, personal.whenNoteSynced]);

  await waitFor(() => getNoteText(otherWork.noteDoc).toString() === "work text");
  getNoteText(personal.noteDoc).insert(0, "personal text");
  await Bun.sleep(100);
  expect(getNoteText(work.noteDoc).toString()).toBe("work text");
  expect(getNoteText(personal.noteDoc).toString()).toBe("personal text");
});

test("a server keeps its key after a restart", async () => {
  const database = new Database(":memory:");
  const { serverKey } = await connectDevice(startServer(database), PASSWORD).whenAccepted;

  const restarted = await connectDevice(startServer(database), PASSWORD).whenAccepted;

  expect(restarted.serverKey).toBe(serverKey);
});

test("the password never travels, and a stranger's proof does not work for the next connection", async () => {
  const port = startServer();
  const sentMessages: string[] = [];
  const socket = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(socket);
  const handshake = new DeviceHandshake({ vaultName: "test", password: PASSWORD, serverKey: null }, (message) => {
    sentMessages.push(message);
    socket.send(message);
  });
  socket.onopen = () => handshake.start();
  await new Promise<void>((resolve) => {
    socket.onmessage = async ({ data }: MessageEvent<string>) => {
      if ((await handshake.readMessage(data))?.kind === "accepted") {
        resolve();
      }
    };
  });

  const replay = new WebSocket(`ws://localhost:${port}`, SYNC_SUBPROTOCOL);
  openSockets.push(replay);
  replay.onopen = () => sentMessages.forEach((message) => replay.send(message));
  const closeCode = await new Promise<number>((resolve) => (replay.onclose = ({ code }) => resolve(code)));

  expect(sentMessages.join()).not.toContain(PASSWORD);
  expect(closeCode).toBe(WRONG_PASSWORD_CLOSE_CODE);
});
