import { MAX_FRAME_BYTES } from "./frame";

// The frame holds the name of the doc and the message types beside the note.
const MAX_NOTE_STATE_BYTES = MAX_FRAME_BYTES - 1024;

export function refuseTooLargeNote(noteState: Uint8Array): void {
  if (noteState.length > MAX_NOTE_STATE_BYTES) {
    throw new Error("this note is larger than the 16 MB that the server accepts, so it does not sync");
  }
}
