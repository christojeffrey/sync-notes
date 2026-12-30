import type { Awareness } from "y-protocols/awareness";
import { applyAwarenessUpdate } from "y-protocols/awareness";
import type * as Y from "yjs";
import {
  MAX_FRAME_BYTES,
  SYNC_SUBPROTOCOL,
  WRONG_SECRET_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
} from "@obsidian-collab/protocol";

const FIRST_RECONNECT_DELAY_MILLIS = 1000;
const LONGEST_RECONNECT_DELAY_MILLIS = 30000;
// An unreachable address, such as a Tailscale IP while Tailscale is off, can take over a minute to fail by itself.
const CONNECT_TIMEOUT_MILLIS = 5000;
// After a phone wakes up, a dead connection can look open for minutes.
const ANSWER_TIMEOUT_MILLIS = 10000;

type AwarenessChange = { added: number[]; updated: number[]; removed: number[] };

export type ConnectionStatus =
  | { kind: "connecting"; serverUrl: string }
  | { kind: "connected"; serverUrl: string }
  | { kind: "offline" }
  | { kind: "wrongSecret" }
  /** The relay does not know this device through Tailscale, and the device has no secret. */
  | { kind: "notAllowed" }
  | { kind: "stopped" };

export type SyncConnectionEvents = {
  onDocSynced: (docName: string) => void;
  onStatusChange: (status: ConnectionStatus) => void;
};

/** With "receive" the relay gets no doc update from this device, not even one from an earlier session. */
export type SyncDirection = "sendAndReceive" | "receive";

/** One WebSocket to the relay server that carries every doc of the shared folder. */
export class SyncConnection {
  private socket: WebSocket | null = null;
  private reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private answerTimer: number | null = null;
  private serverUrlIndex = 0;
  private isStopped = false;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly awarenessByDocName = new Map<string, Awareness>();
  private readonly docListeners = new Map<string, (update: Uint8Array, origin: unknown) => void>();
  private readonly awarenessListeners = new Map<string, (change: AwarenessChange, origin: unknown) => void>();

  constructor(
    /** Tried in order: each lost or failed connection moves to the next URL. */
    private readonly serverUrls: string[],
    private readonly secret: string,
    private readonly events: SyncConnectionEvents,
    private readonly direction: SyncDirection = "sendAndReceive",
  ) {}

  connect(): void {
    this.isStopped = false;
    const serverUrl = this.serverUrls[this.serverUrlIndex]!;
    const socket = new WebSocket(serverUrl, SYNC_SUBPROTOCOL);
    socket.binaryType = "arraybuffer";
    // The relay answers only after it accepts the secret, so the first frame proves the connection.
    let hasReceivedFrame = false;
    this.events.onStatusChange({ kind: "connecting", serverUrl });
    this.connectTimer = window.setTimeout(() => socket.close(), CONNECT_TIMEOUT_MILLIS);
    socket.onopen = () => {
      this.clearConnectTimer();
      socket.send(this.secret);
      for (const [docName, doc] of this.docs) {
        socket.send(encodeSyncStep1Frame(docName, doc));
      }
      for (const [docName, awareness] of this.awarenessByDocName) {
        socket.send(encodeAwarenessFrame(docName, awareness, [awareness.clientID]));
      }
    };
    socket.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      this.clearAnswerTimer();
      if (!hasReceivedFrame) {
        hasReceivedFrame = true;
        this.reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
        this.events.onStatusChange({ kind: "connected", serverUrl });
      }
      this.readFrame(new Uint8Array(event.data));
    };
    socket.onclose = (event) => {
      this.clearConnectTimer();
      this.clearAnswerTimer();
      this.socket = null;
      if (this.isStopped) {
        return;
      }
      const isRefused = event.code === WRONG_SECRET_CLOSE_CODE;
      if (isRefused && this.secret !== "") {
        this.events.onStatusChange({ kind: "wrongSecret" });
        return;
      }
      // Without a secret the refusal can end by itself, for example when Tailscale starts on the relay.
      this.events.onStatusChange({ kind: isRefused ? "notAllowed" : "offline" });
      this.serverUrlIndex = (this.serverUrlIndex + 1) % this.serverUrls.length;
      this.scheduleReconnect();
    };
    this.socket = socket;
  }

  disconnect(): void {
    this.isStopped = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.clearConnectTimer();
    this.clearAnswerTimer();
    this.socket?.close();
    for (const docName of [...this.docs.keys()]) {
      this.removeDoc(docName);
    }
    this.events.onStatusChange({ kind: "stopped" });
  }

  addDoc(docName: string, doc: Y.Doc): void {
    const sendUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin !== this && this.direction !== "receive") {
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

  /**
   * Asks the relay for the doc again, and onDocSynced follows. The relay reads frames in order, so the answer proves
   * that it has every earlier update of this device, and that this device has every earlier update of the relay.
   */
  requestDoc(docName: string): void {
    const doc = this.docs.get(docName);
    const { socket } = this;
    if (doc === undefined || socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.send(encodeSyncStep1Frame(docName, doc));
    this.answerTimer ??= window.setTimeout(() => socket.close(), ANSWER_TIMEOUT_MILLIS);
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
    const { reply, isSyncStep2, error } = applySyncFrame(frame, doc, this);
    // The only reply is the state that the relay misses.
    if (reply !== null && this.direction !== "receive") {
      this.send(reply);
    }
    if (error !== null) {
      console.error(`Collab: the relay sent a damaged update for ${frame.docName}`, error);
      return;
    }
    if (isSyncStep2) {
      this.events.onDocSynced(frame.docName);
    }
  }

  private send(frame: Uint8Array): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    if (frame.length > MAX_FRAME_BYTES) {
      // The relay would close the connection, and each reconnect would send the same frame again.
      console.error("Collab: a note is larger than the 16 MB that the relay accepts, so its last changes do not sync");
      return;
    }
    this.socket.send(frame);
  }

  private clearAnswerTimer(): void {
    if (this.answerTimer !== null) {
      window.clearTimeout(this.answerTimer);
      this.answerTimer = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
