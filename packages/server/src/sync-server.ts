import { timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket } from "bun";
import * as awarenessProtocol from "y-protocols/awareness";
import * as Y from "yjs";
import {
  type DeviceHello,
  MAX_FRAME_BYTES,
  type PasswordProof,
  RELAY_ANSWER,
  RELAY_CHECK_PATH,
  SYNC_SUBPROTOCOL,
  WRONG_PASSWORD_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
  makeNonce,
  provePassword,
} from "@obsidian-collab/protocol";
import { BlobStore, isBlobHash } from "./blob-store";
import { DocUpdateStore } from "./doc-update-store";
import { ServerIdentity } from "./server-identity";
import { renderSetupPage } from "./setup-page";
import { isSentByWebsite } from "./trusted-request";

const BLOB_PATH_PREFIX = "/blobs/";
const MISSING_BLOBS_PATH = "/blobs/missing";
const HANDSHAKE_TIMEOUT_MILLIS = 5000;
// An upload can start just before its connection drops, and it must still finish.
const BLOB_TOKEN_REST_MILLIS = 10 * 60_000;

const NO_HANDSHAKE_CLOSE_CODE = 1008;
const MALFORMED_FRAME_CLOSE_CODE = 1007;
const NOT_STORED_CLOSE_CODE = 1011;
const SLOW_DEVICE_CLOSE_CODE = 1013;

type SocketState = {
  /** True when Tailscale vouches for the device, so it needs no password. */
  isTrusted: boolean;
  nonce: string;
  hello: DeviceHello | null;
  isAuthenticated: boolean;
  handshakeTimer: Timer | null;
  blobToken: string;
  docIds: Set<string>;
  awarenessClientIdsByDocId: Map<string, Set<number>>;
};

type SyncSocket = ServerWebSocket<SocketState>;

type Room = {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  sockets: Set<SyncSocket>;
};

type AwarenessChange = { added: number[]; updated: number[]; removed: number[] };

export type SyncServerOptions = {
  port: number;
  password: string;
  database: Database;
  blobFolderPath: string;
  /** Tells which devices may sync without the password, by the IP address that they connect from. */
  isTrustedDevice: (ipAddress: string) => Promise<boolean>;
};

export function startSyncServer({ port, password, database, blobFolderPath, isTrustedDevice }: SyncServerOptions): Server<SocketState> {
  const docUpdateStore = new DocUpdateStore(database);
  const blobStore = new BlobStore(blobFolderPath);
  const rooms = new Map<string, Room>();
  const serverIdentity = ServerIdentity.load(database);
  const blobTokens = new Set<string>();

  function joinRoom(socket: SyncSocket, docName: string): Room {
    const docId = toDocId(socket, docName);
    const room = rooms.get(docId) ?? openRoom(docId, docName);
    if (!room.sockets.has(socket)) {
      room.sockets.add(socket);
      socket.data.docIds.add(docId);
      sendFrame(socket, encodeSyncStep1Frame(docName, room.doc));
      const awarenessClientIds = [...room.awareness.getStates().keys()];
      if (awarenessClientIds.length > 0) {
        sendFrame(socket, encodeAwarenessFrame(docName, room.awareness, awarenessClientIds));
      }
    }
    return room;
  }

  /** Returns null for a doc that the database cannot load. The device gets no answer for it, and its other docs still sync. */
  function joinRoomUnlessDamaged(socket: SyncSocket, docName: string): Room | null {
    try {
      return joinRoom(socket, docName);
    } catch (error) {
      console.error(`The doc ${toDocId(socket, docName)} cannot be loaded, so it does not sync.`, error);
      return null;
    }
  }

  function openRoom(docId: string, docName: string): Room {
    const doc = docUpdateStore.loadDoc(docId);
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState(null);
    const room: Room = { doc, awareness, sockets: new Set() };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      try {
        docUpdateStore.appendUpdate(docId, update);
      } catch (error) {
        console.error(`Storing an update of the doc ${docId} failed, so its devices must connect and send it again.`, error);
        dropRoom(docId, room);
        return;
      }
      const frame = encodeDocUpdateFrame(docName, update);
      for (const socket of room.sockets) {
        if (socket !== origin) {
          sendFrame(socket, frame);
        }
      }
    });

    // The origin is the socket that sent the change, null when the server removes a closed socket's states,
    // or "local" when y-protocols changes the server's own empty state.
    awareness.on("update", ({ added, updated, removed }: AwarenessChange, origin: SyncSocket | null | "local") => {
      const changedClientIds = [...added, ...updated, ...removed];
      if (typeof origin === "object" && origin !== null) {
        const clientIds = origin.data.awarenessClientIdsByDocId.get(docId) ?? new Set<number>();
        added.forEach((clientId) => clientIds.add(clientId));
        removed.forEach((clientId) => clientIds.delete(clientId));
        if (clientIds.size > 0) {
          origin.data.awarenessClientIdsByDocId.set(docId, clientIds);
        } else {
          origin.data.awarenessClientIdsByDocId.delete(docId);
        }
      }
      const frame = encodeAwarenessFrame(docName, awareness, changedClientIds);
      for (const socket of room.sockets) {
        if (socket !== origin) {
          sendFrame(socket, frame);
        }
      }
    });

    rooms.set(docId, room);
    return room;
  }

  /** Forgets a doc that holds an update which the database does not have. A device that connects again sends what the database misses. */
  function dropRoom(docId: string, room: Room): void {
    rooms.delete(docId);
    room.awareness.destroy();
    for (const socket of [...room.sockets]) {
      socket.close(NOT_STORED_CLOSE_CODE, "an update was not stored");
    }
  }

  function leaveRooms(socket: SyncSocket): void {
    for (const docId of socket.data.docIds) {
      const room = rooms.get(docId);
      if (room === undefined || !room.sockets.delete(socket)) {
        continue;
      }
      const awarenessClientIds = socket.data.awarenessClientIdsByDocId.get(docId);
      if (awarenessClientIds !== undefined) {
        awarenessProtocol.removeAwarenessStates(room.awareness, [...awarenessClientIds], null);
      }
      if (room.sockets.size === 0) {
        closeRoom(docId, room);
      }
    }
  }

  function closeRoom(docId: string, room: Room): void {
    rooms.delete(docId);
    room.awareness.destroy();
    room.doc.destroy();
    try {
      docUpdateStore.mergeUpdates(docId);
    } catch (error) {
      console.error(`Merging the updates of the doc ${docId} failed, so they stay separate.`, error);
    }
  }

  function readMessage(socket: SyncSocket, message: string | Buffer): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!socket.data.isAuthenticated) {
      void readHandshakeMessage(socket, message).catch(() => socket.close(MALFORMED_FRAME_CLOSE_CODE, "malformed handshake"));
      return;
    }
    if (typeof message === "string") {
      return;
    }
    try {
      readFrame(socket, new Uint8Array(message));
    } catch (error) {
      console.error("A device sent a malformed frame, so its connection is closed.", error);
      socket.close(MALFORMED_FRAME_CLOSE_CODE, "malformed frame");
    }
  }

  async function readHandshakeMessage(socket: SyncSocket, message: string | Buffer): Promise<void> {
    if (typeof message !== "string") {
      socket.close(NO_HANDSHAKE_CLOSE_CODE, "no handshake");
      return;
    }
    const { hello, isTrusted, nonce } = socket.data;
    if (hello === null) {
      const newHello = readDeviceHello(message);
      socket.data.hello = newHello;
      const { serverKey, sign } = await serverIdentity;
      const signature = await sign(newHello.nonce);
      socket.send(JSON.stringify({ serverKey, signature, nonce, isPasswordNeeded: !isTrusted }));
      if (isTrusted) {
        await welcomeDevice(socket, newHello.nonce);
      }
      return;
    }
    const { serverKey } = await serverIdentity;
    const { proof } = JSON.parse(message) as PasswordProof;
    const expectedProof = await provePassword(password, "device", nonce, serverKey);
    if (!areEqual(String(proof), expectedProof)) {
      socket.close(WRONG_PASSWORD_CLOSE_CODE, "wrong password");
      return;
    }
    await welcomeDevice(socket, hello.nonce);
  }

  async function welcomeDevice(socket: SyncSocket, deviceNonce: string): Promise<void> {
    const { serverKey } = await serverIdentity;
    const proof = await provePassword(password, "server", deviceNonce, serverKey);
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const { blobToken } = socket.data;
    socket.data.isAuthenticated = true;
    clearHandshakeTimer(socket);
    blobTokens.add(blobToken);
    socket.send(JSON.stringify({ blobToken, proof }));
  }

  function readFrame(socket: SyncSocket, data: Uint8Array): void {
    const frame = decodeFrame(data);
    const room = joinRoomUnlessDamaged(socket, frame.docName);
    if (room === null) {
      return;
    }
    if (frame.kind === "awareness") {
      const isFirstAwarenessOfSocket = !socket.data.awarenessClientIdsByDocId.has(toDocId(socket, frame.docName));
      awarenessProtocol.applyAwarenessUpdate(room.awareness, frame.awarenessUpdate, socket);
      // A client creates its awareness only when it opens the note, so it missed the states that other clients sent earlier.
      if (isFirstAwarenessOfSocket) {
        sendFrame(socket, encodeAwarenessFrame(frame.docName, room.awareness, [...room.awareness.getStates().keys()]));
      }
      return;
    }
    const { reply, error } = applySyncFrame(frame, room.doc, socket);
    if (error !== null) {
      throw error;
    }
    if (reply !== null) {
      sendFrame(socket, reply);
    }
  }

  async function isTrustedRequest(request: Request, ipAddress: string): Promise<boolean> {
    return !isSentByWebsite(request) && (await isTrustedDevice(ipAddress));
  }

  async function answerBlobRequest(request: Request, pathname: string): Promise<Response> {
    const sentToken = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!blobTokens.has(sentToken)) {
      return new Response("Unknown token.", { status: 401 });
    }
    if (pathname === MISSING_BLOBS_PATH) {
      return answerMissingBlobsRequest(request);
    }
    const hash = pathname.slice(BLOB_PATH_PREFIX.length);
    if (!isBlobHash(hash)) {
      return new Response("A blob path is a lowercase SHA-256 hash.", { status: 400 });
    }
    if (request.method === "GET") {
      return blobStore.readBlob(hash);
    }
    if (request.method === "PUT") {
      return blobStore.writeBlob(hash, request);
    }
    return new Response("Use GET or PUT.", { status: 405 });
  }

  async function answerMissingBlobsRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Use POST.", { status: 405 });
    }
    const hashes: unknown = await request.json().catch(() => null);
    if (!Array.isArray(hashes) || !hashes.every(isBlobHash)) {
      return new Response("Send a JSON array of lowercase SHA-256 hashes.", { status: 400 });
    }
    return Response.json(await blobStore.findMissingHashes(hashes));
  }

  async function answerPageRequest(request: Request, pathname: string, ipAddress: string): Promise<Response> {
    if (!(await isTrustedRequest(request, ipAddress))) {
      return new Response("Open this page through Tailscale, on another device of the account that the server uses.", { status: 403 });
    }
    if (pathname === RELAY_CHECK_PATH) {
      return new Response(RELAY_ANSWER);
    }
    if (pathname === "/") {
      return new Response(renderSetupPage(new URL(request.url).host), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found.", { status: 404 });
  }

  return Bun.serve<SocketState>({
    port,
    async fetch(request, server) {
      const { pathname } = new URL(request.url);
      const ipAddress = readIpAddress(server, request);
      if (pathname.startsWith(BLOB_PATH_PREFIX)) {
        return answerBlobRequest(request, pathname);
      }
      if (request.headers.get("Upgrade") === null) {
        return answerPageRequest(request, pathname, ipAddress);
      }
      if (request.headers.get("Sec-WebSocket-Protocol") !== SYNC_SUBPROTOCOL) {
        return new Response("This client is outdated. Update it to the version of the server.", { status: 426 });
      }
      const isTrusted = await isTrustedRequest(request, ipAddress);
      const upgraded = server.upgrade(request, {
        headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL },
        data: {
          isTrusted,
          nonce: makeNonce(),
          hello: null,
          isAuthenticated: false,
          handshakeTimer: null,
          blobToken: makeNonce(),
          docIds: new Set(),
          awarenessClientIdsByDocId: new Map(),
        },
      });
      return upgraded ? undefined : new Response("This server accepts WebSocket connections only.", { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      open: (socket) => {
        socket.data.handshakeTimer = setTimeout(() => socket.close(NO_HANDSHAKE_CLOSE_CODE, "no handshake"), HANDSHAKE_TIMEOUT_MILLIS);
      },
      message: readMessage,
      close: (socket) => {
        clearHandshakeTimer(socket);
        setTimeout(() => blobTokens.delete(socket.data.blobToken), BLOB_TOKEN_REST_MILLIS).unref();
        leaveRooms(socket);
      },
    },
  });
}

/** Bun drops a frame for a device that reads too slowly. Without that frame the device would stay incomplete, so it must connect again. */
function sendFrame(socket: SyncSocket, frame: Uint8Array): void {
  const isDropped = socket.send(frame) === 0;
  if (isDropped) {
    socket.close(SLOW_DEVICE_CLOSE_CODE, "too slow");
  }
}

/** A server that listens on IPv6 sees an IPv4 address as "::ffff:100.64.0.1". */
function readIpAddress(server: Server<SocketState>, request: Request): string {
  return server.requestIP(request)?.address.replace(/^::ffff:/, "") ?? "";
}

/** A doc name never holds a slash, so two vaults cannot get the same doc id. */
function toDocId(socket: SyncSocket, docName: string): string {
  return `${socket.data.hello!.vaultId}/${docName}`;
}

function readDeviceHello(message: string): DeviceHello {
  const { vaultId, nonce } = JSON.parse(message) as Partial<DeviceHello>;
  if (typeof vaultId !== "string" || vaultId === "" || typeof nonce !== "string") {
    throw new Error("A device must name its vault and send a nonce.");
  }
  return { vaultId, nonce };
}

function clearHandshakeTimer(socket: SyncSocket): void {
  if (socket.data.handshakeTimer !== null) {
    clearTimeout(socket.data.handshakeTimer);
    socket.data.handshakeTimer = null;
  }
}

function areEqual(sentProof: string, expectedProof: string): boolean {
  const sentBytes = Buffer.from(sentProof);
  const expectedBytes = Buffer.from(expectedProof);
  return sentBytes.length === expectedBytes.length && timingSafeEqual(sentBytes, expectedBytes);
}
