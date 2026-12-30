import { decodeFrame } from "@obsidian-collab/protocol";

type ProxySocketData = { protocol: string; relaySocket: WebSocket | null; unsentFrames: (string | Buffer<ArrayBuffer>)[]; heldFrames: Uint8Array<ArrayBuffer>[] };

/** Sits between one device and the relay, and can hold or lose frames as a bad connection does. */
export class RelayProxy {
  isFrameHeld: (docName: string) => boolean = () => false;
  isDead = false;
  private readonly sockets = new Set<Bun.ServerWebSocket<ProxySocketData>>();
  private readonly server: Bun.Server<ProxySocketData>;

  constructor(relayUrl: string) {
    const { sockets } = this;
    this.server = Bun.serve<ProxySocketData>({
      port: 0,
      fetch(request, server) {
        const protocol = request.headers.get("Sec-WebSocket-Protocol") ?? "";
        server.upgrade(request, {
          data: { protocol, relaySocket: null, unsentFrames: [], heldFrames: [] },
          headers: { "Sec-WebSocket-Protocol": protocol },
        });
        return undefined;
      },
      websocket: {
        open: (socket) => {
          sockets.add(socket);
          const relaySocket = new WebSocket(relayUrl, socket.data.protocol);
          relaySocket.binaryType = "arraybuffer";
          socket.data.relaySocket = relaySocket;
          relaySocket.onopen = () => socket.data.unsentFrames.splice(0).forEach((frame) => relaySocket.send(frame));
          relaySocket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
            if (typeof data === "string") {
              socket.send(data);
              return;
            }
            const frame = new Uint8Array(data);
            if (this.isDead || this.isFrameHeld(decodeFrame(frame).docName)) {
              socket.data.heldFrames.push(frame);
            } else {
              socket.send(frame);
            }
          };
          relaySocket.onclose = () => socket.close();
        },
        message: ({ data }, frame) => {
          if (this.isDead) {
            return;
          }
          if (data.relaySocket?.readyState === WebSocket.OPEN) {
            data.relaySocket.send(frame as string);
          } else {
            data.unsentFrames.push(frame as string);
          }
        },
        close: (socket) => {
          sockets.delete(socket);
          socket.data.relaySocket?.close();
        },
      },
    });
  }

  get url(): string {
    return `ws://localhost:${this.server.port}`;
  }

  releaseHeldFrames(): void {
    this.isFrameHeld = () => false;
    this.sockets.forEach((socket) => socket.data.heldFrames.splice(0).forEach((frame) => socket.send(frame)));
  }

  closeConnections(): void {
    this.isDead = false;
    this.sockets.forEach((socket) => socket.close());
  }
}
