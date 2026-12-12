import type { Awareness } from "y-protocols/awareness";
import { applyAwarenessUpdate } from "y-protocols/awareness";
import type * as Y from "yjs";
import {
  WRONG_SECRET_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
} from "@obsidian-collab/protocol";

const FIRST_RECONNECT_DELAY_MILLIS = 1000;
const LONGEST_RECONNECT_DELAY_MILLIS = 30000;

type AwarenessChange = { added: number[]; updated: number[]; removed: number[] };

export type SyncConnectionEvents = {
  onDocSynced: (docName: string) => void;
  onWrongSecret: () => void;
};

/** One WebSocket to the relay server that carries every doc of the shared folder. */
export class SyncConnection {
  private socket: WebSocket | null = null;
  private reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
  private reconnectTimer: number | null = null;
  private isStopped = false;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly awarenessByDocName = new Map<string, Awareness>();
  private readonly docListeners = new Map<string, (update: Uint8Array, origin: unknown) => void>();
  private readonly awarenessListeners = new Map<string, (change: AwarenessChange, origin: unknown) => void>();

  constructor(
    private readonly serverUrl: string,
    private readonly secret: string,
    private readonly events: SyncConnectionEvents,
  ) {}

  connect(): void {
    this.isStopped = false;
    const socket = new WebSocket(this.serverUrl);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      this.reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
      socket.send(this.secret);
      for (const [docName, doc] of this.docs) {
        socket.send(encodeSyncStep1Frame(docName, doc));
      }
      for (const [docName, awareness] of this.awarenessByDocName) {
        socket.send(encodeAwarenessFrame(docName, awareness, [awareness.clientID]));
      }
    };
    socket.onmessage = (event: MessageEvent<ArrayBuffer>) => this.readFrame(new Uint8Array(event.data));
    socket.onclose = (event) => {
      this.socket = null;
      if (event.code === WRONG_SECRET_CLOSE_CODE) {
        this.events.onWrongSecret();
        return;
      }
      this.scheduleReconnect();
    };
    this.socket = socket;
  }

  disconnect(): void {
    this.isStopped = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.socket?.close();
    for (const docName of [...this.docs.keys()]) {
      this.removeDoc(docName);
    }
  }

  addDoc(docName: string, doc: Y.Doc): void {
    const sendUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin !== this) {
        this.send(encodeDocUpdateFrame(docName, update));
      }
    };
    doc.on("update", sendUpdate);
    this.docs.set(docName, doc);
    this.docListeners.set(docName, sendUpdate);
    this.send(encodeSyncStep1Frame(docName, doc));
  }

  removeDoc(docName: string): void {
    this.removeAwareness(docName);
    this.docs.get(docName)?.off("update", this.docListeners.get(docName)!);
    this.docs.delete(docName);
    this.docListeners.delete(docName);
  }

  addAwareness(docName: string, awareness: Awareness): void {
    const sendAwareness = ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
      if (origin !== this) {
        this.send(encodeAwarenessFrame(docName, awareness, [...added, ...updated, ...removed]));
      }
    };
    awareness.on("update", sendAwareness);
    this.awarenessByDocName.set(docName, awareness);
    this.awarenessListeners.set(docName, sendAwareness);
    this.send(encodeAwarenessFrame(docName, awareness, [awareness.clientID]));
  }

  private removeAwareness(docName: string): void {
    const awareness = this.awarenessByDocName.get(docName);
    if (awareness === undefined) {
      return;
    }
    awareness.off("update", this.awarenessListeners.get(docName)!);
    this.awarenessByDocName.delete(docName);
    this.awarenessListeners.delete(docName);
  }

  private readFrame(data: Uint8Array): void {
    const frame = decodeFrame(data);
    if (frame.kind === "awareness") {
      const awareness = this.awarenessByDocName.get(frame.docName);
      if (awareness !== undefined) {
        applyAwarenessUpdate(awareness, frame.awarenessUpdate, this);
      }
      return;
    }
    const doc = this.docs.get(frame.docName);
    if (doc === undefined) {
      return;
    }
    const { reply, isSyncStep2 } = applySyncFrame(frame, doc, this);
    if (reply !== null) {
      this.send(reply);
    }
    if (isSyncStep2) {
      this.events.onDocSynced(frame.docName);
    }
  }

  private send(frame: Uint8Array): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(frame);
    }
  }

  private scheduleReconnect(): void {
    if (this.isStopped) {
      return;
    }
    this.reconnectTimer = window.setTimeout(() => this.connect(), this.reconnectDelayMillis);
    this.reconnectDelayMillis = Math.min(this.reconnectDelayMillis * 2, LONGEST_RECONNECT_DELAY_MILLIS);
  }
}
