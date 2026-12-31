import type { Awareness } from "y-protocols/awareness";
import { applyAwarenessUpdate } from "y-protocols/awareness";
import type * as Y from "yjs";
import {
  MAX_FRAME_BYTES,
  SYNC_SUBPROTOCOL,
  WRONG_PASSWORD_CLOSE_CODE,
  applySyncFrame,
  decodeFrame,
  encodeAwarenessFrame,
  encodeDocUpdateFrame,
  encodeSyncStep1Frame,
} from "./frame";
import { type DeviceCredentials, DeviceHandshake, type HandshakeResult } from "./handshake";

const FIRST_RECONNECT_DELAY_MILLIS = 1000;
const LONGEST_RECONNECT_DELAY_MILLIS = 30000;
// An unreachable address, such as a Tailscale IP while Tailscale is off, can take over a minute to fail by itself.
const CONNECT_TIMEOUT_MILLIS = 5000;

type HandshakeRefusal = Exclude<HandshakeResult["kind"], "accepted">;
export type AwarenessChange = { added: number[]; updated: number[]; removed: number[] };

export type ConnectionStatus =
  | { kind: "connecting"; serverUrl: string }
  /** The blob token lets this device store and read attachments. */
  | { kind: "connected"; serverUrl: string; blobToken: string }
  | { kind: "offline" }
  | { kind: "wrongPassword" }
  | { kind: "differentServer" }
  | { kind: "stopped" };

export type SyncConnectionEvents = {
  /** `hasServerEveryEdit` is true when the answer proves that the server has every update that this device made. */
  onDocSynced: (docName: string, hasServerEveryEdit: boolean) => void;
  onStatusChange: (status: ConnectionStatus) => void;
};

/** What this connection knows about one doc. Every new connection starts without knowledge. */
type DocProgress = {
  /** One entry for each request that the server has not answered yet, oldest first. */
  unansweredRequests: { canProveEdits: boolean }[];
  /** The updates from before this connection reach the server just before its first answer arrives here. */
  hasFirstAnswer: boolean;
  /** True after an update that was too large to send. */
  hasUnsentUpdate: boolean;
};

/** With "downloadOnly" the server gets no doc update from this device, not even one from an earlier session. */
export type SyncDirection = "sendAndReceive" | "downloadOnly";

type Timer = ReturnType<typeof setTimeout>;

/** One WebSocket to the server that carries every doc of the shared folder. */
export class SyncConnection {
  private socket: WebSocket | null = null;
  private reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
  private reconnectTimer: Timer | null = null;
  private connectTimer: Timer | null = null;
  private serverUrlIndex = 0;
  private isStopped = false;
  /** The server accepts docs only after the handshake. */
  private isAccepted = false;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly awarenessByDocName = new Map<string, Awareness>();
  private readonly progressByDocName = new Map<string, DocProgress>();
  private readonly docListeners = new Map<string, (update: Uint8Array, origin: unknown) => void>();
  private readonly awarenessListeners = new Map<string, (change: AwarenessChange, origin: unknown) => void>();

  constructor(
    /** The first one that works is used. A failed connection moves to the next one, and a lost connection starts at the first again. */
    private readonly serverUrls: string[],
    private readonly credentials: DeviceCredentials,
    private readonly events: SyncConnectionEvents,
    private readonly direction: SyncDirection = "sendAndReceive",
  ) {}

  connect(): void {
    this.isStopped = false;
    const serverUrl = this.serverUrls[this.serverUrlIndex]!;
    const socket = new WebSocket(serverUrl, SYNC_SUBPROTOCOL);
    socket.binaryType = "arraybuffer";
    const handshake = new DeviceHandshake(this.credentials, (message) => socket.send(message));
    let refusal: HandshakeRefusal | null = null;
    this.isAccepted = false;
    this.events.onStatusChange({ kind: "connecting", serverUrl });
    this.startConnectTimer(socket);
    socket.onopen = () => {
      this.startConnectTimer(socket);
      handshake.start();
    };
    socket.onmessage = async ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data !== "string") {
        // A stranger's computer that answers at this address must not change the notes.
        if (this.isAccepted) {
          this.readFrame(new Uint8Array(data));
        }
        return;
      }
      const result = await handshake.readMessage(data);
      if (result === null || this.socket !== socket || this.isAccepted) {
        return;
      }
      if (result.kind === "accepted") {
        this.startSync(socket, serverUrl, result.blobToken);
      } else {
        refusal = result.kind;
        socket.close();
      }
    };
    socket.onclose = (event) => {
      this.clearConnectTimer();
      this.progressByDocName.clear();
      this.socket = null;
      if (this.isStopped) {
        return;
      }
      const isPasswordWrong = event.code === WRONG_PASSWORD_CLOSE_CODE;
      // A refusal can end by itself, for example when the server gets the right password, so this device keeps trying.
      this.events.onStatusChange({ kind: isPasswordWrong ? "wrongPassword" : (refusal ?? "offline") });
      this.serverUrlIndex = this.isAccepted ? 0 : (this.serverUrlIndex + 1) % this.serverUrls.length;
      this.isAccepted = false;
      this.scheduleReconnect();
    };
    this.socket = socket;
  }

  private startSync(socket: WebSocket, serverUrl: string, blobToken: string): void {
    this.clearConnectTimer();
    this.isAccepted = true;
    this.reconnectDelayMillis = FIRST_RECONNECT_DELAY_MILLIS;
    for (const [docName, doc] of this.docs) {
      this.sendRequest(docName, doc);
    }
    for (const [docName, awareness] of this.awarenessByDocName) {
      socket.send(encodeAwarenessFrame(docName, awareness, [awareness.clientID]));
    }
    this.events.onStatusChange({ kind: "connected", serverUrl, blobToken });
  }

  disconnect(): void {
    this.isStopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    this.clearConnectTimer();
    this.socket?.close();
    for (const docName of [...this.docs.keys()]) {
      this.removeDoc(docName);
    }
    this.events.onStatusChange({ kind: "stopped" });
  }

  addDoc(docName: string, doc: Y.Doc): void {
    const sendUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin !== this && this.direction !== "downloadOnly") {
        this.progressByDocName.get(docName)?.unansweredRequests.forEach((request) => (request.canProveEdits = false));
        this.sendUpdate(docName, encodeDocUpdateFrame(docName, update));
      }
    };
    doc.on("update", sendUpdate);
    this.docs.set(docName, doc);
    this.docListeners.set(docName, sendUpdate);
    this.sendRequest(docName, doc);
  }

  removeDoc(docName: string): void {
    this.removeAwareness(docName);
    this.docs.get(docName)?.off("update", this.docListeners.get(docName)!);
    this.docs.delete(docName);
    this.docListeners.delete(docName);
    this.progressByDocName.delete(docName);
  }

  /**
   * Asks the server for the doc again, and onDocSynced follows. The server reads frames in order, so the answer proves
   * that it has every update that this device sent before, and that this device has every earlier update of the server.
   */
  requestDoc(docName: string): void {
    const doc = this.docs.get(docName);
    if (doc !== undefined) {
      this.sendRequest(docName, doc);
    }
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
    const hasServerEveryEdit = isSyncStep2 && this.finishRequest(frame.docName);
    // The only reply is the state that the server misses.
    if (reply !== null && this.direction !== "downloadOnly") {
      this.sendUpdate(frame.docName, reply);
    }
    if (error !== null) {
      console.error(`Sync Notes: the server sent a damaged update for ${frame.docName}`, error);
      return;
    }
    if (isSyncStep2) {
      this.events.onDocSynced(frame.docName, hasServerEveryEdit);
    }
  }

  private sendRequest(docName: string, doc: Y.Doc): void {
    if (!this.send(encodeSyncStep1Frame(docName, doc))) {
      return;
    }
    const progress = this.progressByDocName.get(docName) ?? { unansweredRequests: [], hasFirstAnswer: false, hasUnsentUpdate: false };
    progress.unansweredRequests.push({ canProveEdits: progress.hasFirstAnswer });
    this.progressByDocName.set(docName, progress);
  }

  /** Returns whether the answer proves that the server has every update that this device made. */
  private finishRequest(docName: string): boolean {
    const progress = this.progressByDocName.get(docName);
    const request = progress?.unansweredRequests.shift();
    if (progress === undefined || request === undefined) {
      return false;
    }
    progress.hasFirstAnswer = true;
    return this.direction !== "downloadOnly" && request.canProveEdits && !progress.hasUnsentUpdate;
  }

  private sendUpdate(docName: string, frame: Uint8Array): void {
    const progress = this.progressByDocName.get(docName);
    if (!this.send(frame) && progress !== undefined) {
      progress.hasUnsentUpdate = true;
    }
  }

  /** Returns false when the frame was not sent. */
  private send(frame: Uint8Array): boolean {
    if (!this.isAccepted || this.socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (frame.length > MAX_FRAME_BYTES) {
      // The server would close the connection, and each reconnect would send the same frame again.
      console.error("Sync Notes: a note is larger than the 16 MB that the server accepts, so its last changes do not sync");
      return false;
    }
    this.socket.send(frame);
    return true;
  }

  /** Also limits the handshake, because a stranger's computer can accept the connection and then say nothing. */
  private startConnectTimer(socket: WebSocket): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => socket.close(), CONNECT_TIMEOUT_MILLIS);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.isStopped) {
      return;
    }
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMillis);
    this.reconnectDelayMillis = Math.min(this.reconnectDelayMillis * 2, LONGEST_RECONNECT_DELAY_MILLIS);
  }
}
