import { requestUrl } from "obsidian";

export async function hashBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// requestUrl, unlike fetch, is not blocked by CORS, and it throws on a status of 400 or more.
export async function uploadBlob(serverUrl: string, secret: string, hash: string, bytes: ArrayBuffer): Promise<void> {
  await requestUrl({
    url: toBlobUrl(serverUrl, hash),
    method: "PUT",
    headers: { Authorization: `Bearer ${secret}` },
    contentType: "application/octet-stream",
    body: bytes,
  });
}

export async function downloadBlob(serverUrl: string, secret: string, hash: string): Promise<ArrayBuffer> {
  const response = await requestUrl({ url: toBlobUrl(serverUrl, hash), headers: { Authorization: `Bearer ${secret}` } });
  if ((await hashBytes(response.arrayBuffer)) !== hash) {
    throw new Error(`Sync Notes: the relay sent other bytes than the attachment ${hash}`);
  }
  return response.arrayBuffer;
}

/** The relay serves blobs over HTTP on the host and port of its WebSocket. */
function toBlobUrl(serverUrl: string, hash: string): string {
  const blobUrl = new URL(serverUrl);
  blobUrl.protocol = blobUrl.protocol === "wss:" ? "https:" : "http:";
  blobUrl.pathname = `/blobs/${hash}`;
  return blobUrl.toString();
}
