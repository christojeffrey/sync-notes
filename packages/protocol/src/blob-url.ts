/** The server serves each attachment at this path and its SHA-256 hash, on the host and port of its WebSocket. */
export const BLOB_PATH_PREFIX = "/blobs/";
/** A POST of hashes to this name answers which of them the server does not have. */
export const MISSING_BLOBS_NAME = "missing";

export function toBlobUrl(serverUrl: string, blobName: string): string {
  const blobUrl = new URL(serverUrl);
  blobUrl.protocol = blobUrl.protocol === "wss:" ? "https:" : "http:";
  blobUrl.pathname = `${BLOB_PATH_PREFIX}${blobName}`;
  return blobUrl.toString();
}
