import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";

export const FOLDER_DOC_NAME = "folder";

/**
 * The WebSocket subprotocol that each client asks for. Change its number when an older client could damage the files of a newer one:
 * the server refuses a client that asks for another name.
 */
export const SYNC_SUBPROTOCOL = "sync-notes-1";

/** The server closes the connection of a client that sends a larger frame. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export const WRONG_PASSWORD_CLOSE_CODE = 4401;

const SYNC_MESSAGE = 0;
const AWARENESS_MESSAGE = 1;

export type ReceivedFrame =
  | { kind: "sync"; docName: string; decoder: decoding.Decoder }
  | { kind: "awareness"; docName: string; awarenessUpdate: Uint8Array };

export function encodeSyncStep1Frame(docName: string, doc: Y.Doc): Uint8Array {
  const encoder = startFrame(docName, SYNC_MESSAGE);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

export function encodeDocUpdateFrame(docName: string, update: Uint8Array): Uint8Array {
  const encoder = startFrame(docName, SYNC_MESSAGE);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function encodeAwarenessFrame(docName: string, awareness: awarenessProtocol.Awareness, clientIds: number[]): Uint8Array {
  const encoder = startFrame(docName, AWARENESS_MESSAGE);
  const awarenessUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, clientIds);
  encoding.writeVarUint8Array(encoder, awarenessUpdate);
  return encoding.toUint8Array(encoder);
}

export function decodeFrame(data: Uint8Array): ReceivedFrame {
  const decoder = decoding.createDecoder(data);
  const docName = decoding.readVarString(decoder);
  const messageType = decoding.readVarUint(decoder);
  if (messageType === AWARENESS_MESSAGE) {
    return { kind: "awareness", docName, awarenessUpdate: decoding.readVarUint8Array(decoder) };
  }
  return { kind: "sync", docName, decoder };
}

export type SyncMessageResult = {
  reply: Uint8Array | null;
  isSyncStep2: boolean;
  /** Set when the update in the message is damaged and was not applied. */
  error: Error | null;
};

/** Applies the sync message to `doc` with `origin` as the transaction origin, and returns the reply frame that y-protocols asks for, if any. */
export function applySyncFrame(
  frame: Extract<ReceivedFrame, { kind: "sync" }>,
  doc: Y.Doc,
  origin: unknown,
): SyncMessageResult {
  const replyEncoder = startFrame(frame.docName, SYNC_MESSAGE);
  const headerLength = encoding.length(replyEncoder);
  let error: Error | null = null;
  const syncMessageType = syncProtocol.readSyncMessage(frame.decoder, replyEncoder, doc, origin, (updateError) => (error = updateError));
  const reply = encoding.length(replyEncoder) > headerLength ? encoding.toUint8Array(replyEncoder) : null;
  return { reply, isSyncStep2: syncMessageType === syncProtocol.messageYjsSyncStep2, error };
}

function startFrame(docName: string, messageType: number): encoding.Encoder {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, docName);
  encoding.writeVarUint(encoder, messageType);
  return encoder;
}
