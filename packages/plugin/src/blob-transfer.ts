import { requestUrl } from "obsidian";
import { toBlobUrl } from "@sync-notes/protocol";

export async function hashBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Sends and gets the bytes of attachments over HTTP, on the host and port of the server's WebSocket. */
export class BlobTransfer {
  private serverUrl = "";
  private blobToken = "";

  /** A request that is waiting when the connection changes uses the new connection. */
  useServer(serverUrl: string, blobToken: string): void {
    this.serverUrl = serverUrl;
    this.blobToken = blobToken;
  }

  // requestUrl, unlike fetch, is not blocked by CORS, and it throws on a status of 400 or more.
  async uploadBlob(hash: string, bytes: ArrayBuffer): Promise<void> {
    await requestUrl({ ...this.makeRequest(hash), method: "PUT", contentType: "application/octet-stream", body: bytes });
  }

  async downloadBlob(hash: string): Promise<ArrayBuffer> {
    const response = await requestUrl(this.makeRequest(hash));
    if ((await hashBytes(response.arrayBuffer)) !== hash) {
      throw new Error(`Sync Notes: the server sent other bytes than the attachment ${hash}`);
    }
    return response.arrayBuffer;
  }

  private makeRequest(hash: string): { url: string; headers: Record<string, string> } {
    return { url: toBlobUrl(this.serverUrl, hash), headers: { Authorization: `Bearer ${this.blobToken}` } };
  }
}
