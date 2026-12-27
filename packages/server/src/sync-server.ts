import { createHash, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket } from "bun";
import * as awarenessProtocol from "y-protocols/awareness";
import * as Y from "yjs";
import {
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

const BLOB_PATH_PREFIX = "/blobs/";

type SocketState = {
  isAuthenticated: boolean;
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
};

export function startSyncServer({ port, secret, database, blobFolderPath }: SyncServerOptions): Server<SocketState> {
  const docUpdateStore = new DocUpdateStore(database);
  const blobStore = new BlobStore(blobFolderPath);
  const rooms = new Map<string, Room>();
  const secretHash = hashSecret(secret);

  function joinRoom(socket: SyncSocket, docId: string): Room {
    const room = rooms.get(docId) ?? openRoom(docId);
    if (!room.sockets.has(socket)) {
      room.sockets.add(socket);
      socket.data.docIds.add(docId);
      socket.send(encodeSyncStep1Frame(docId, room.doc));
      const awarenessClientIds = [...room.awareness.getStates().keys()];
      if (awarenessClientIds.length > 0) {
        socket.send(encodeAwarenessFrame(docId, room.awareness, awarenessClientIds));
      }
    }
    return room;
  }

  function openRoom(docId: string): Room {
    const doc = docUpdateStore.loadDoc(docId);
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState(null);
    const room: Room = { doc, awareness, sockets: new Set() };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      docUpdateStore.appendUpdate(docId, update);
      const frame = encodeDocUpdateFrame(docId, update);
      for (const socket of room.sockets) {
        if (socket !== origin) {
          socket.send(frame);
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
          socket.send(frame);
        }
      }
    });

    rooms.set(docId, room);
    return room;
  }

  function leaveRooms(socket: SyncSocket): void {
    for (const docId of socket.data.docIds) {
      const room = rooms.get(docId)!;
      room.sockets.delete(socket);
      const awarenessClientIds = socket.data.awarenessClientIdsByDocId.get(docId);
      if (awarenessClientIds !== undefined) {
        awarenessProtocol.removeAwarenessStates(room.awareness, [...awarenessClientIds], null);
      }
      if (room.sockets.size === 0) {
        rooms.delete(docId);
        room.awareness.destroy();
        room.doc.destroy();
        docUpdateStore.mergeUpdates(docId);
      }
    }
  }

  function readMessage(socket: SyncSocket, message: string | Buffer): void {
    if (!socket.data.isAuthenticated) {
      if (typeof message === "string" && secretMatches(message, secretHash)) {
        socket.data.isAuthenticated = true;
      } else {
        socket.close(WRONG_SECRET_CLOSE_CODE, "wrong secret");
      }
      return;
    }
    if (typeof message === "string") {
      return;
    }
    const frame = decodeFrame(new Uint8Array(message));
    const room = joinRoom(socket, frame.docName);
    if (frame.kind === "awareness") {
      const isFirstAwarenessOfSocket = !socket.data.awarenessClientIdsByDocId.has(frame.docName);
      awarenessProtocol.applyAwarenessUpdate(room.awareness, frame.awarenessUpdate, socket);
      // A client creates its awareness only when it opens the note, so it missed the states that other clients sent earlier.
      if (isFirstAwarenessOfSocket) {
        socket.send(encodeAwarenessFrame(frame.docName, room.awareness, [...room.awareness.getStates().keys()]));
      }
      return;
    }
    const { reply } = applySyncFrame(frame, room.doc, socket);
    if (reply !== null) {
      socket.send(reply);
    }
  }

  async function answerBlobRequest(request: Request, hash: string): Promise<Response> {
    const sentSecret = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!secretMatches(sentSecret, secretHash)) {
      return new Response("Wrong secret.", { status: 401 });
    }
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

  return Bun.serve<SocketState>({
    port,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith(BLOB_PATH_PREFIX)) {
        return answerBlobRequest(request, pathname.slice(BLOB_PATH_PREFIX.length));
      }
      if (request.headers.get("Upgrade") !== null && request.headers.get("Sec-WebSocket-Protocol") !== SYNC_SUBPROTOCOL) {
        return new Response("This client is outdated. Update it to the version of the relay.", { status: 426 });
      }
      const upgraded = server.upgrade(request, {
        headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL },
        data: { isAuthenticated: false, docIds: new Set(), awarenessClientIdsByDocId: new Map() },
      });
      return upgraded ? undefined : new Response("This server accepts WebSocket connections only.", { status: 426 });
    },
    websocket: {
      message: readMessage,
      close: leaveRooms,
    },
  });
}

function hashSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

// Hashing gives both sides the same length, which timingSafeEqual needs.
function secretMatches(sentSecret: string, secretHash: Buffer): boolean {
  return timingSafeEqual(hashSecret(sentSecret), secretHash);
}
