/** Reads and writes attachments on the relay, which serves them over HTTP on the host and port of its WebSocket. */
export class BlobClient {
  constructor(
    private readonly serverUrl: string,
    private readonly secret: string,
  ) {}

  async uploadBlob(hash: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.request(hash, { method: "PUT", body: bytes });
  }

  async downloadBlob(hash: string): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.request(hash, { method: "GET" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (hashBytes(bytes) !== hash) {
      throw new Error(`The relay sent bytes that do not match the hash ${hash}`);
    }
    return bytes;
  }

  private async request(hash: string, init: RequestInit): Promise<Response> {
    const blobUrl = new URL(this.serverUrl);
    blobUrl.protocol = blobUrl.protocol === "wss:" ? "https:" : "http:";
    blobUrl.pathname = `/blobs/${hash}`;
    const response = await fetch(blobUrl, { ...init, headers: { Authorization: `Bearer ${this.secret}` } });
    if (!response.ok) {
      throw new Error(`The relay answered ${response.status} for the blob ${hash}`);
    }
    return response;
  }
}

export function hashBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
