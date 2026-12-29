import { createHash, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket } from "bun";
import * as awarenessProtocol from "y-protocols/awareness";
import * as Y from "yjs";
import {
  MAX_FRAME_BYTES,
  RELAY_ANSWER,
  RELAY_CHECK_PATH,
  SYNC_SUBPROTOCOL,
  WRONG_SECRET_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
} from "@obsidian-collab/protocol";
import { BlobStore, isBlobHash } from "./blob-store";
import { DocUpdateStore } from "./doc-update-store";
import { renderSetupPage } from "./setup-page";
import { isSentByWebsite } from "./trusted-request";

const BLOB_PATH_PREFIX = "/blobs/";
const MISSING_BLOBS_PATH = "/blobs/missing";
const SECRET_TIMEOUT_MILLIS = 5000;

const NO_SECRET_CLOSE_CODE = 1008;
const MALFORMED_FRAME_CLOSE_CODE = 1007;
const NOT_STORED_CLOSE_CODE = 1011;
const SLOW_DEVICE_CLOSE_CODE = 1013;

type SocketState = {
  isAuthenticated: boolean;
  secretTimer: Timer | null;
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
  secret: string;
  database: Database;
  blobFolderPath: string;
  /** Tells which devices may sync without the secret, by the IP address that they connect from. */
  isTrustedDevice: (ipAddress: string) => Promise<boolean>;
};

export function startSyncServer({ port, secret, database, blobFolderPath, isTrustedDevice }: SyncServerOptions): Server<SocketState> {
  const docUpdateStore = new DocUpdateStore(database);
  const blobStore = new BlobStore(blobFolderPath);
  const rooms = new Map<string, Room>();
  const secretHash = hashSecret(secret);

  function joinRoom(socket: SyncSocket, docId: string): Room {
    const room = rooms.get(docId) ?? openRoom(docId);
    if (!room.sockets.has(socket)) {
      room.sockets.add(socket);
      socket.data.docIds.add(docId);
      sendFrame(socket, encodeSyncStep1Frame(docId, room.doc));
      const awarenessClientIds = [...room.awareness.getStates().keys()];
      if (awarenessClientIds.length > 0) {
        sendFrame(socket, encodeAwarenessFrame(docId, room.awareness, awarenessClientIds));
      }
    }
    return room;
  }

  /** Returns null for a doc that the database cannot load. The device gets no answer for it, and its other docs still sync. */
  function joinRoomUnlessDamaged(socket: SyncSocket, docId: string): Room | null {
    try {
      return joinRoom(socket, docId);
    } catch (error) {
      console.error(`The doc ${docId} cannot be loaded, so it does not sync.`, error);
      return null;
    }
  }

  function openRoom(docId: string): Room {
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
      const frame = encodeDocUpdateFrame(docId, update);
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
      const frame = encodeAwarenessFrame(docId, awareness, changedClientIds);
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
      if (typeof message === "string" && secretMatches(message, secretHash)) {
        socket.data.isAuthenticated = true;
        clearSecretTimer(socket);
      } else {
        socket.close(WRONG_SECRET_CLOSE_CODE, "wrong secret");
      }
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

  function readFrame(socket: SyncSocket, data: Uint8Array): void {
    const frame = decodeFrame(data);
    const room = joinRoomUnlessDamaged(socket, frame.docName);
    if (room === null) {
      return;
    }
    if (frame.kind === "awareness") {
      const isFirstAwarenessOfSocket = !socket.data.awarenessClientIdsByDocId.has(frame.docName);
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

  async function answerBlobRequest(request: Request, pathname: string, ipAddress: string): Promise<Response> {
    const sentSecret = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!secretMatches(sentSecret, secretHash) && !(await isTrustedRequest(request, ipAddress))) {
      return new Response("Wrong secret.", { status: 401 });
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
      return new Response("Open this page through Tailscale, on another device of the account that the relay uses.", { status: 403 });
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
        return answerBlobRequest(request, pathname, ipAddress);
      }
      if (request.headers.get("Upgrade") === null) {
        return answerPageRequest(request, pathname, ipAddress);
      }
      if (request.headers.get("Sec-WebSocket-Protocol") !== SYNC_SUBPROTOCOL) {
        return new Response("This client is outdated. Update it to the version of the relay.", { status: 426 });
      }
      const isAuthenticated = await isTrustedRequest(request, ipAddress);
      const upgraded = server.upgrade(request, {
        headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL },
        data: { isAuthenticated, secretTimer: null, docIds: new Set(), awarenessClientIdsByDocId: new Map() },
      });
      return upgraded ? undefined : new Response("This server accepts WebSocket connections only.", { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      open: (socket) => {
        if (!socket.data.isAuthenticated) {
          socket.data.secretTimer = setTimeout(() => socket.close(NO_SECRET_CLOSE_CODE, "no secret"), SECRET_TIMEOUT_MILLIS);
        }
      },
      message: readMessage,
      close: (socket) => {
        clearSecretTimer(socket);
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

function clearSecretTimer(socket: SyncSocket): void {
  if (socket.data.secretTimer !== null) {
    clearTimeout(socket.data.secretTimer);
    socket.data.secretTimer = null;
  }
}

function hashSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

// Hashing gives both sides the same length, which timingSafeEqual needs.
function secretMatches(sentSecret: string, secretHash: Buffer): boolean {
  return timingSafeEqual(hashSecret(sentSecret), secretHash);
}
