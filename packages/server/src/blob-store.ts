import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Keeps each attachment's bytes once, in a file named by the SHA-256 hash of the bytes. */
export class BlobStore {
  constructor(private readonly folderPath: string) {}

  async readBlob(hash: string): Promise<Response> {
    if (!(await this.hasIntactBlob(hash))) {
      return new Response("No blob with this hash.", { status: 404 });
    }
    return new Response(Bun.file(this.toBlobPath(hash)));
  }

  /** Writes to a temp file first, so a reader never sees half a blob or bytes whose hash differs from the name. */
  async writeBlob(hash: string, request: Request): Promise<Response> {
    if (await this.hasIntactBlob(hash)) {
      return new Response(null, { status: 204 });
    }
    const blobPath = this.toBlobPath(hash);
    const tempPath = `${blobPath}.${crypto.randomUUID()}.tmp`;
    try {
      await Bun.write(tempPath, request);
      if ((await hashFile(tempPath)) !== hash) {
        return new Response("The bytes do not match the hash.", { status: 400 });
      }
      await flushToDisk(tempPath);
      await rename(tempPath, blobPath);
      await flushToDisk(this.folderPath);
    } finally {
      await rm(tempPath, { force: true });
    }
    return new Response(null, { status: 204 });
  }

  /**
   * Lists which of these blobs a client must upload again.
   * It finds an empty file, which a power loss can leave, but no other damage, because hashing every blob takes too long.
   */
  async findMissingHashes(hashes: string[]): Promise<string[]> {
    const missingHashes: string[] = [];
    for (const hash of hashes) {
      const blobFile = Bun.file(this.toBlobPath(hash));
      if (!(await blobFile.exists()) || blobFile.size === 0) {
        missingHashes.push(hash);
      }
    }
    return missingHashes;
  }

  private async hasIntactBlob(hash: string): Promise<boolean> {
    const blobPath = this.toBlobPath(hash);
    return (await Bun.file(blobPath).exists()) && (await hashFile(blobPath)) === hash;
  }

  private toBlobPath(hash: string): string {
    return join(this.folderPath, hash);
  }
}

export function isBlobHash(text: unknown): text is string {
  return typeof text === "string" && HASH_PATTERN.test(text);
}

async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const reader = Bun.file(path).stream().getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    hasher.update(chunk.value);
  }
  return hasher.digest("hex");
}

async function flushToDisk(path: string): Promise<void> {
  const fileHandle = await open(path);
  try {
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }
}
