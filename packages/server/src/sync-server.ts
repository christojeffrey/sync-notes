import type { Database } from "bun:sqlite";
import type { Server } from "bun";
import { BLOB_PATH_PREFIX, MAX_FRAME_BYTES, SERVER_ANSWER, SERVER_CHECK_PATH, SYNC_SUBPROTOCOL } from "@sync-notes/protocol";
import { BlobRequests } from "./blob-requests";
import { BlobStore } from "./blob-store";
import { DocRooms } from "./doc-rooms";
import { DocUpdateStore } from "./doc-update-store";
import { ServerHandshake } from "./server-handshake";
import { ServerIdentity } from "./server-identity";
import { renderSetupPage } from "./setup-page";
import { MALFORMED_MESSAGE_CLOSE_CODE, type SocketState, type SyncSocket, makeSocketState } from "./sync-socket";

// An upload over a weak mobile connection can pause for longer than the 10 seconds that Bun allows by default.
const REQUEST_IDLE_TIMEOUT_SECONDS = 120;

export type SyncServerOptions = {
  port: number;
  password: string;
  database: Database;
  blobFolderPath: string;
};

export function startSyncServer({ port, password, database, blobFolderPath }: SyncServerOptions): Server<SocketState> {
  const docRooms = new DocRooms(new DocUpdateStore(database));
  const blobRequests = new BlobRequests(new BlobStore(blobFolderPath));
  const serverHandshake = new ServerHandshake(password, ServerIdentity.load(database), (socket) => blobRequests.allowToken(socket.data.blobToken));

  return Bun.serve<SocketState>({
    port,
    idleTimeout: REQUEST_IDLE_TIMEOUT_SECONDS,
    async fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith(BLOB_PATH_PREFIX)) {
        return blobRequests.answerRequest(request, pathname);
      }
      if (request.headers.get("Upgrade") === null) {
        return answerPageRequest(request, pathname);
      }
      return connectDevice(request, server);
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      open: (socket) => serverHandshake.start(socket),
      message: (socket, message) => {
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (!socket.data.isAuthenticated) {
          serverHandshake.readMessage(socket, message);
        } else if (typeof message !== "string") {
          readDocMessage(docRooms, socket, message);
        }
      },
      close: (socket) => {
        serverHandshake.stop(socket);
        blobRequests.forgetTokenLater(socket.data.blobToken);
        docRooms.leaveRooms(socket);
      },
    },
  });
}

function readDocMessage(docRooms: DocRooms, socket: SyncSocket, message: Buffer): void {
  try {
    docRooms.readFrame(socket, new Uint8Array(message));
  } catch (error) {
    console.error("A device sent a malformed frame, so its connection is closed.", error);
    socket.close(MALFORMED_MESSAGE_CLOSE_CODE, "malformed frame");
  }
}

/** Returns nothing when the request became a WebSocket. */
function connectDevice(request: Request, server: Server<SocketState>): Response | undefined {
  if (request.headers.get("Sec-WebSocket-Protocol") !== SYNC_SUBPROTOCOL) {
    return new Response("This client is outdated. Update it to the version of the server.", { status: 426 });
  }
  const isUpgraded = server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": SYNC_SUBPROTOCOL }, data: makeSocketState() });
  return isUpgraded ? undefined : new Response("This server accepts WebSocket connections only.", { status: 426 });
}

function answerPageRequest(request: Request, pathname: string): Response {
  if (pathname === SERVER_CHECK_PATH) {
    return new Response(SERVER_ANSWER);
  }
  if (pathname === "/") {
    return new Response(renderSetupPage(new URL(request.url).host), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  return new Response("Not found.", { status: 404 });
}
