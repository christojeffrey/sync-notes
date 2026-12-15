import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Keeps each attachment's bytes once, in a file named by the SHA-256 hash of the bytes. */
export class BlobStore {
  constructor(private readonly folderPath: string) {}

  async readBlob(hash: string): Promise<Response> {
    const blobFile = Bun.file(join(this.folderPath, hash));
    if (!(await blobFile.exists())) {
      return new Response("No blob with this hash.", { status: 404 });
    }
    return new Response(blobFile);
  }

  /** Writes to a temp file first, so a reader never sees half a blob or bytes whose hash differs from the name. */
  async writeBlob(hash: string, request: Request): Promise<Response> {
    const blobPath = join(this.folderPath, hash);
    if (await Bun.file(blobPath).exists()) {
      return new Response(null, { status: 204 });
    }
    const tempPath = `${blobPath}.${crypto.randomUUID()}.tmp`;
    await Bun.write(tempPath, request);
    const writtenHash = await hashFile(tempPath);
    if (writtenHash !== hash) {
      await rm(tempPath);
      return new Response("The bytes do not match the hash.", { status: 400 });
    }
    await rename(tempPath, blobPath);
    return new Response(null, { status: 204 });
  }
}

export function isBlobHash(text: string): boolean {
  return HASH_PATTERN.test(text);
}

async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const reader = Bun.file(path).stream().getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    hasher.update(chunk.value);
  }
  return hasher.digest("hex");
}
