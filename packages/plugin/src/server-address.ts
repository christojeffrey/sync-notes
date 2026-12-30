import { type DeviceCredentials, DeviceHandshake, type HandshakeResult, RELAY_PORT, SYNC_SUBPROTOCOL, WRONG_PASSWORD_CLOSE_CODE } from "@obsidian-collab/protocol";

const CHECK_TIMEOUT_MILLIS = 8000;

/** Reads what a person types, such as "192.168.1.20" or "wss://notes.example.com". Returns null for text that is no address. */
export function readServerAddress(address: string): string | null {
  const typedAddress = address.trim();
  const hasProtocol = typedAddress.includes("://");
  const urlText = hasProtocol ? typedAddress.replace(/^http/i, "ws") : `ws://${typedAddress}`;
  if (!URL.canParse(urlText)) {
    return null;
  }
  const { protocol, host, hostname, port } = new URL(urlText);
  if ((protocol !== "ws:" && protocol !== "wss:") || hostname === "") {
    return null;
  }
  const hasPort = port !== "" || hasProtocol;
  return `${protocol}//${host}${hasPort ? "" : `:${RELAY_PORT}`}`;
}

/** The short form that the settings show: "raspberrypi" for "ws://raspberrypi.example.ts.net:8787". */
export function describeServerAddress(serverUrl: string): string {
  const { protocol, host, hostname, port } = new URL(serverUrl);
  if (protocol === "wss:") {
    return serverUrl;
  }
  const shortName = hostname.endsWith(".ts.net") ? hostname.split(".")[0]! : hostname;
  return port === String(RELAY_PORT) ? shortName : host;
}

export type ServerCheckResult = HandshakeResult | { kind: "wrongPassword" } | { kind: "noAnswer" };

/** Does only the handshake, so that the settings can say what is wrong with an address before they add it. */
export function checkServer(serverUrl: string, credentials: DeviceCredentials): Promise<ServerCheckResult> {
  return new Promise((resolve) => {
    const socket = new WebSocket(serverUrl, SYNC_SUBPROTOCOL);
    const handshake = new DeviceHandshake(credentials, (message) => socket.send(message));
    const finish = (result: ServerCheckResult) => {
      window.clearTimeout(timer);
      resolve(result);
      socket.close();
    };
    const timer = window.setTimeout(() => finish({ kind: "noAnswer" }), CHECK_TIMEOUT_MILLIS);
    socket.onopen = () => handshake.start();
    socket.onmessage = async ({ data }: MessageEvent<string>) => {
      const result = await handshake.readMessage(data);
      if (result !== null) {
        finish(result);
      }
    };
    socket.onclose = ({ code }) => finish({ kind: code === WRONG_PASSWORD_CLOSE_CODE ? "wrongPassword" : "noAnswer" });
  });
}
