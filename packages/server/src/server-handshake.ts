import { timingSafeEqual } from "node:crypto";
import { type DeviceHello, type PasswordProof, WRONG_PASSWORD_CLOSE_CODE, provePassword } from "@sync-notes/protocol";
import type { ServerIdentity } from "./server-identity";
import { MALFORMED_MESSAGE_CLOSE_CODE, type SyncSocket } from "./sync-socket";

const HANDSHAKE_TIMEOUT_MILLIS = 5000;
const NO_HANDSHAKE_CLOSE_CODE = 1008;

/** The server's side of the handshake. A device can send docs only after it proved that it knows the password. */
export class ServerHandshake {
  constructor(
    private readonly password: string,
    private readonly serverIdentity: Promise<ServerIdentity>,
    private readonly onAccepted: (socket: SyncSocket) => void,
  ) {}

  start(socket: SyncSocket): void {
    socket.data.handshakeTimer = setTimeout(() => socket.close(NO_HANDSHAKE_CLOSE_CODE, "no handshake"), HANDSHAKE_TIMEOUT_MILLIS);
  }

  readMessage(socket: SyncSocket, message: string | Buffer): void {
    void this.answerMessage(socket, message).catch(() => socket.close(MALFORMED_MESSAGE_CLOSE_CODE, "malformed handshake"));
  }

  stop(socket: SyncSocket): void {
    if (socket.data.handshakeTimer !== null) {
      clearTimeout(socket.data.handshakeTimer);
      socket.data.handshakeTimer = null;
    }
  }

  private async answerMessage(socket: SyncSocket, message: string | Buffer): Promise<void> {
    if (typeof message !== "string") {
      socket.close(NO_HANDSHAKE_CLOSE_CODE, "no handshake");
      return;
    }
    const { hello, nonce } = socket.data;
    if (hello === null) {
      const newHello = readDeviceHello(message);
      socket.data.hello = newHello;
      const { serverKey, sign } = await this.serverIdentity;
      const signature = await sign(newHello.nonce);
      socket.send(JSON.stringify({ serverKey, signature, nonce }));
      return;
    }
    const { serverKey } = await this.serverIdentity;
    const { proof } = JSON.parse(message) as PasswordProof;
    const expectedProof = await provePassword(this.password, "device", nonce, serverKey);
    if (!areEqual(String(proof), expectedProof)) {
      socket.close(WRONG_PASSWORD_CLOSE_CODE, "wrong password");
      return;
    }
    const serverProof = await provePassword(this.password, "server", hello.nonce, serverKey);
    this.welcomeDevice(socket, serverProof);
  }

  private welcomeDevice(socket: SyncSocket, proof: string): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const { blobToken } = socket.data;
    socket.data.isAuthenticated = true;
    this.stop(socket);
    this.onAccepted(socket);
    socket.send(JSON.stringify({ blobToken, proof }));
  }
}

function readDeviceHello(message: string): DeviceHello {
  const { vaultId, nonce } = JSON.parse(message) as Partial<DeviceHello>;
  if (typeof vaultId !== "string" || vaultId === "" || typeof nonce !== "string") {
    throw new Error("A device must name its vault and send a nonce.");
  }
  return { vaultId, nonce };
}

function areEqual(sentProof: string, expectedProof: string): boolean {
  const sentBytes = Buffer.from(sentProof);
  const expectedBytes = Buffer.from(expectedProof);
  return sentBytes.length === expectedBytes.length && timingSafeEqual(sentBytes, expectedBytes);
}
