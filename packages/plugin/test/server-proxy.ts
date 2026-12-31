import { decodeFrame } from "@sync-notes/protocol";

type ProxySocketData = { protocol: string; serverSocket: WebSocket | null; unsentFrames: (string | Buffer<ArrayBuffer>)[]; heldFrames: Uint8Array<ArrayBuffer>[] };

/** Sits between one device and the server, and can hold or lose frames as a bad connection does. */
export class ServerProxy {
  isFrameHeld: (docName: string) => boolean = () => false;
  isDead = false;
  private readonly sockets = new Set<Bun.ServerWebSocket<ProxySocketData>>();
  private readonly server: Bun.Server<ProxySocketData>;

  constructor(serverUrl: string) {
    const { sockets } = this;
    this.server = Bun.serve<ProxySocketData>({
      port: 0,
      fetch(request, server) {
        const protocol = request.headers.get("Sec-WebSocket-Protocol") ?? "";
        server.upgrade(request, {
          data: { protocol, serverSocket: null, unsentFrames: [], heldFrames: [] },
          headers: { "Sec-WebSocket-Protocol": protocol },
        });
        return undefined;
      },
      websocket: {
        open: (socket) => {
          sockets.add(socket);
          const serverSocket = new WebSocket(serverUrl, socket.data.protocol);
          serverSocket.binaryType = "arraybuffer";
          socket.data.serverSocket = serverSocket;
          serverSocket.onopen = () => socket.data.unsentFrames.splice(0).forEach((frame) => serverSocket.send(frame));
          serverSocket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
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
          serverSocket.onclose = () => socket.close();
        },
        message: ({ data }, frame) => {
          if (this.isDead) {
            return;
          }
          if (data.serverSocket?.readyState === WebSocket.OPEN) {
            data.serverSocket.send(frame as string);
          } else {
            data.unsentFrames.push(frame as string);
          }
        },
        close: (socket) => {
          sockets.delete(socket);
          socket.data.serverSocket?.close();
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
