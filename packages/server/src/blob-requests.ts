import { BLOB_PATH_PREFIX, MISSING_BLOBS_NAME } from "@sync-notes/protocol";
import { type BlobStore, isBlobHash } from "./blob-store";

// An upload can start just before its connection drops, and it must still finish.
const BLOB_TOKEN_REST_MILLIS = 10 * 60_000;

/** Answers the uploads and downloads of attachments, for the tokens of connected devices only. */
export class BlobRequests {
  private readonly blobTokens = new Set<string>();

  constructor(private readonly blobStore: BlobStore) {}

  allowToken(blobToken: string): void {
    this.blobTokens.add(blobToken);
  }

  forgetTokenLater(blobToken: string): void {
    setTimeout(() => this.blobTokens.delete(blobToken), BLOB_TOKEN_REST_MILLIS).unref();
  }

  async answerRequest(request: Request, pathname: string): Promise<Response> {
    const sentToken = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!this.blobTokens.has(sentToken)) {
      return new Response("Unknown token.", { status: 401 });
    }
    const blobName = pathname.slice(BLOB_PATH_PREFIX.length);
    if (blobName === MISSING_BLOBS_NAME) {
      return this.answerMissingBlobsRequest(request);
    }
    if (!isBlobHash(blobName)) {
      return new Response("A blob path is a lowercase SHA-256 hash.", { status: 400 });
    }
    if (request.method === "GET") {
      return this.blobStore.readBlob(blobName);
    }
    if (request.method === "PUT") {
      return this.blobStore.writeBlob(blobName, request);
    }
    return new Response("Use GET or PUT.", { status: 405 });
  }

  private async answerMissingBlobsRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Use POST.", { status: 405 });
    }
    const hashes: unknown = await request.json().catch(() => null);
    if (!Array.isArray(hashes) || !hashes.every(isBlobHash)) {
      return new Response("Send a JSON array of lowercase SHA-256 hashes.", { status: 400 });
    }
    return Response.json(await this.blobStore.findMissingHashes(hashes));
  }
}
