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

test("an emoji that replaces another emoji with the same first half stays intact", () => {
  const laptopDoc = new Y.Doc();
  getNoteText(laptopDoc).insert(0, "status 🔴 done");
  const phoneDoc = new Y.Doc();

  applyTextDiff(laptopDoc, "status 🟢 done", "disk");
  Y.applyUpdate(phoneDoc, Y.encodeStateAsUpdate(laptopDoc));

  expect(getNoteText(phoneDoc).toString()).toBe("status 🟢 done");
});

test("an emoji that replaces another emoji with the same second half stays intact", () => {
  const laptopDoc = new Y.Doc();
  // U+1F534 and U+1F934 end with the same surrogate.
  getNoteText(laptopDoc).insert(0, "status \u{1F534} done");
  const phoneDoc = new Y.Doc();

  applyTextDiff(laptopDoc, "status \u{1F934} done", "disk");
  Y.applyUpdate(phoneDoc, Y.encodeStateAsUpdate(laptopDoc));

  expect(getNoteText(phoneDoc).toString()).toBe("status \u{1F934} done");
});

test("a disk text equal to the note text writes no update, so a write echo from disk sends nothing", () => {
  const noteDoc = new Y.Doc();
  getNoteText(noteDoc).insert(0, "same text");
  let updateCount = 0;
  noteDoc.on("update", () => updateCount++);

  applyTextDiff(noteDoc, "same text", "disk");

  expect(updateCount).toBe(0);
});
