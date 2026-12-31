import {
  type AwarenessChange,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
} from "@sync-notes/protocol";
import { Awareness, applyAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import type * as Y from "yjs";
import type { DocUpdateStore } from "./doc-update-store";
import { type SyncSocket, sendFrame } from "./sync-socket";

const NOT_STORED_CLOSE_CODE = 1011;

type Room = {
  doc: Y.Doc;
  awareness: Awareness;
  sockets: Set<SyncSocket>;
};

/** Keeps each doc in memory while a device has it open, stores its updates, and sends them to the other devices. */
export class DocRooms {
  private readonly rooms = new Map<string, Room>();

  constructor(private readonly docUpdateStore: DocUpdateStore) {}

  /** Throws for a malformed frame. */
  readFrame(socket: SyncSocket, data: Uint8Array): void {
    const frame = decodeFrame(data);
    const room = this.joinRoomUnlessDamaged(socket, frame.docName);
    if (room === null) {
      return;
    }
    if (frame.kind === "awareness") {
      const isFirstAwarenessOfSocket = !socket.data.awarenessClientIdsByDocId.has(toDocId(socket, frame.docName));
      applyAwarenessUpdate(room.awareness, frame.awarenessUpdate, socket);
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

  leaveRooms(socket: SyncSocket): void {
    for (const docId of socket.data.docIds) {
      const room = this.rooms.get(docId);
      if (room === undefined || !room.sockets.delete(socket)) {
        continue;
      }
      const awarenessClientIds = socket.data.awarenessClientIdsByDocId.get(docId);
      if (awarenessClientIds !== undefined) {
        removeAwarenessStates(room.awareness, [...awarenessClientIds], null);
      }
      if (room.sockets.size === 0) {
        this.closeRoom(docId, room);
      }
    }
  }

  private joinRoom(socket: SyncSocket, docName: string): Room {
    const docId = toDocId(socket, docName);
    const room = this.rooms.get(docId) ?? this.openRoom(docId, docName);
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
  private joinRoomUnlessDamaged(socket: SyncSocket, docName: string): Room | null {
    try {
      return this.joinRoom(socket, docName);
    } catch (error) {
      console.error(`The doc ${toDocId(socket, docName)} cannot be loaded, so it does not sync.`, error);
      return null;
    }
  }

  private openRoom(docId: string, docName: string): Room {
    const doc = this.docUpdateStore.loadDoc(docId);
    const awareness = new Awareness(doc);
    awareness.setLocalState(null);
    const room: Room = { doc, awareness, sockets: new Set() };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      try {
        this.docUpdateStore.appendUpdate(docId, update);
      } catch (error) {
        console.error(`Storing an update of the doc ${docId} failed, so its devices must connect and send it again.`, error);
        this.dropRoom(docId, room);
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

    this.rooms.set(docId, room);
    return room;
  }

  /** Forgets a doc that holds an update which the database does not have. A device that connects again sends what the database misses. */
  private dropRoom(docId: string, room: Room): void {
    this.rooms.delete(docId);
    room.awareness.destroy();
    for (const socket of [...room.sockets]) {
      socket.close(NOT_STORED_CLOSE_CODE, "an update was not stored");
    }
  }

  private closeRoom(docId: string, room: Room): void {
    this.rooms.delete(docId);
    room.awareness.destroy();
    room.doc.destroy();
    try {
      this.docUpdateStore.mergeUpdates(docId);
    } catch (error) {
      console.error(`Merging the updates of the doc ${docId} failed, so they stay separate.`, error);
    }
  }
}

/** A doc name never holds a slash, so two vaults cannot get the same doc id. */
function toDocId(socket: SyncSocket, docName: string): string {
  return `${socket.data.hello!.vaultId}/${docName}`;
}
