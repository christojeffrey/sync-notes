import type * as Y from "yjs";

export const NOTE_TEXT_NAME = "text";

export function getNoteText(noteDoc: Y.Doc): Y.Text {
  return noteDoc.getText(NOTE_TEXT_NAME);
}

/** Changes the note text into `newText` with one delete and one insert between the common prefix and suffix, so concurrent edits elsewhere in the note survive. */
export function applyTextDiff(noteDoc: Y.Doc, newText: string, origin: unknown): void {
  const noteText = getNoteText(noteDoc);
  const oldText = noteText.toString();
  if (oldText === newText) {
    return;
  }
  let prefixLength = 0;
  const shorterLength = Math.min(oldText.length, newText.length);
  while (prefixLength < shorterLength && oldText[prefixLength] === newText[prefixLength]) {
    prefixLength++;
  }
  // Yjs replaces both halves of a surrogate pair with U+FFFD when an edit cuts between them.
  if (prefixLength > 0 && isHighSurrogate(newText.charCodeAt(prefixLength - 1))) {
    prefixLength--;
  }
  let suffixLength = 0;
  while (
    suffixLength < shorterLength - prefixLength &&
    oldText[oldText.length - 1 - suffixLength] === newText[newText.length - 1 - suffixLength]
  ) {
    suffixLength++;
  }
  if (suffixLength > 0 && isLowSurrogate(newText.charCodeAt(newText.length - suffixLength))) {
    suffixLength--;
  }
  const deletedLength = oldText.length - prefixLength - suffixLength;
  const insertedText = newText.slice(prefixLength, newText.length - suffixLength);
  noteDoc.transact(() => {
    if (deletedLength > 0) {
      noteText.delete(prefixLength, deletedLength);
    }
    if (insertedText.length > 0) {
      noteText.insert(prefixLength, insertedText);
    }
  }, origin);
}

function isHighSurrogate(charCode: number): boolean {
  return charCode >= 0xd800 && charCode <= 0xdbff;
}

function isLowSurrogate(charCode: number): boolean {
  return charCode >= 0xdc00 && charCode <= 0xdfff;
}
