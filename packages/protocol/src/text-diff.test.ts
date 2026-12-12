import { expect, test } from "bun:test";
import * as Y from "yjs";
import { applyTextDiff, getNoteText } from "./text-diff";

test("a disk edit and a remote edit in other parts of a note both survive", () => {
  const laptopDoc = new Y.Doc();
  getNoteText(laptopDoc).insert(0, "hello world");
  const phoneDoc = new Y.Doc();
  Y.applyUpdate(phoneDoc, Y.encodeStateAsUpdate(laptopDoc));

  getNoteText(phoneDoc).insert(6, "big ");
  applyTextDiff(laptopDoc, "hello there", "disk");
  Y.applyUpdate(laptopDoc, Y.encodeStateAsUpdate(phoneDoc));
  Y.applyUpdate(phoneDoc, Y.encodeStateAsUpdate(laptopDoc));

  expect(getNoteText(laptopDoc).toString()).toBe("hello big there");
  expect(getNoteText(phoneDoc).toString()).toBe("hello big there");
});

test("a disk text equal to the note text writes no update, so a write echo from disk sends nothing", () => {
  const noteDoc = new Y.Doc();
  getNoteText(noteDoc).insert(0, "same text");
  let updateCount = 0;
  noteDoc.on("update", () => updateCount++);

  applyTextDiff(noteDoc, "same text", "disk");

  expect(updateCount).toBe(0);
});
