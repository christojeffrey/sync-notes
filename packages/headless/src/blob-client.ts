/** Reads and writes attachments on the server, which serves them over HTTP on the host and port of its WebSocket. */
export class BlobClient {
  private connection: { serverUrl: string; blobToken: string } | null = null;

  /** Each connection can have another address, and gets a new token from the server. */
  useConnection(serverUrl: string, blobToken: string): void {
    this.connection = { serverUrl, blobToken };
  }

  async uploadBlob(hash: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.request(hash, { method: "PUT", body: bytes });
  }

  async downloadBlob(hash: string): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.request(hash, { method: "GET" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (hashBytes(bytes) !== hash) {
      throw new Error(`The server sent bytes that do not match the hash ${hash}`);
    }
    return bytes;
  }

  /** Lists which of these blobs the server does not have, for example after its data was reset. */
  async findMissingHashes(hashes: string[]): Promise<string[]> {
    const response = await this.request("missing", { method: "POST", body: JSON.stringify(hashes) });
    return response.json();
  }

  private async request(blobName: string, init: RequestInit): Promise<Response> {
    if (this.connection === null) {
      throw new Error("no server is connected");
    }
    const { serverUrl, blobToken } = this.connection;
    const blobUrl = new URL(serverUrl);
    blobUrl.protocol = blobUrl.protocol === "wss:" ? "https:" : "http:";
    blobUrl.pathname = `/blobs/${blobName}`;
    const response = await fetch(blobUrl, { ...init, headers: { Authorization: `Bearer ${blobToken}` } });
    if (!response.ok) {
      throw new Error(`The server answered ${response.status} for the blob ${blobName}`);
    }
    return response;
  }
}

export function hashBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
