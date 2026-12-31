import type { ServerWebSocket } from "bun";
import { type DeviceHello, makeNonce } from "@sync-notes/protocol";

export const MALFORMED_MESSAGE_CLOSE_CODE = 1007;
const SLOW_DEVICE_CLOSE_CODE = 1013;

export type SocketState = {
  nonce: string;
  hello: DeviceHello | null;
  isAuthenticated: boolean;
  handshakeTimer: Timer | null;
  blobToken: string;
  docIds: Set<string>;
  awarenessClientIdsByDocId: Map<string, Set<number>>;
};

/** The connection of one device. */
export type SyncSocket = ServerWebSocket<SocketState>;

export function makeSocketState(): SocketState {
  return {
    nonce: makeNonce(),
    hello: null,
    isAuthenticated: false,
    handshakeTimer: null,
    blobToken: makeNonce(),
    docIds: new Set(),
    awarenessClientIdsByDocId: new Map(),
  };
}

/** Bun drops a frame for a device that reads too slowly. Without that frame the device would stay incomplete, so it must connect again. */
export function sendFrame(socket: SyncSocket, frame: Uint8Array): void {
  const isDropped = socket.send(frame) === 0;
  if (isDropped) {
    socket.close(SLOW_DEVICE_CLOSE_CODE, "too slow");
  }
}
