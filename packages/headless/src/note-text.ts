import * as Y from "yjs";
import { getNoteText } from "@obsidian-collab/protocol";
import { hashBytes } from "./blob-client";

/** The hash of a file with no content. */
export const EMPTY_HASH = hashBytes(new Uint8Array());

export function encodeNoteText(noteDoc: Y.Doc): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(getNoteText(noteDoc).toString());
}

/** Throws on bytes that are not UTF-8, because the note would lose them on every device. */
export function decodeNoteText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function loadNoteState(noteState: Uint8Array): Y.Doc {
  const noteDoc = new Y.Doc();
  Y.applyUpdate(noteDoc, noteState);
  return noteDoc;
}
