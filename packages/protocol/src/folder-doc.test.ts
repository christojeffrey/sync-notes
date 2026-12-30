import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  addAttachment,
  addFile,
  changeAttachmentHash,
  deleteFile,
  getAttachmentHashes,
  getFilePaths,
  renameFile,
  renamePathCollisions,
} from "./folder-doc";

function exchangeUpdates(firstDoc: Y.Doc, secondDoc: Y.Doc): void {
  Y.applyUpdate(secondDoc, Y.encodeStateAsUpdate(firstDoc));
  Y.applyUpdate(firstDoc, Y.encodeStateAsUpdate(secondDoc));
}

test("two devices that create one path offline agree that the smaller file id keeps the path", () => {
  const laptopDoc = new Y.Doc();
  const phoneDoc = new Y.Doc();
  const laptopFileId = addFile(laptopDoc, "Plan.md");
  const phoneFileId = addFile(phoneDoc, "Plan.md");

  exchangeUpdates(laptopDoc, phoneDoc);
  renamePathCollisions(laptopDoc);
  renamePathCollisions(phoneDoc);
  exchangeUpdates(laptopDoc, phoneDoc);

  const [keptFileId, movedFileId] = [laptopFileId, phoneFileId].sort();
  const expectedPaths = { [keptFileId!]: "Plan.md", [movedFileId!]: "Plan (conflict).md" };
  expect(getFilePaths(laptopDoc).toJSON()).toEqual(expectedPaths);
  expect(getFilePaths(phoneDoc).toJSON()).toEqual(expectedPaths);
});

test("a third copy of one path gets the next free conflict path", () => {
  const folderDoc = new Y.Doc();
  const fileIds = [addFile(folderDoc, "a/Plan.md"), addFile(folderDoc, "a/Plan.md"), addFile(folderDoc, "a/Plan.md")].sort();

  renamePathCollisions(folderDoc);

  expect(getFilePaths(folderDoc).toJSON()).toEqual({
    [fileIds[0]!]: "a/Plan.md",
    [fileIds[1]!]: "a/Plan (conflict).md",
    [fileIds[2]!]: "a/Plan (conflict 2).md",
  });
});

test("entries of a faulty client whose path is not text do not stop the collision rename", () => {
  const folderDoc = new Y.Doc();
  folderDoc.getMap("files").set("faulty-1", 1);
  folderDoc.getMap("files").set("faulty-2", 1);
  const [keptFileId, movedFileId] = [addFile(folderDoc, "Plan.md"), addFile(folderDoc, "Plan.md")].sort();

  renamePathCollisions(folderDoc);

  expect(getFilePaths(folderDoc).toJSON()).toEqual({
    "faulty-1": 1,
    "faulty-2": 1,
    [keptFileId!]: "Plan.md",
    [movedFileId!]: "Plan (conflict).md",
  });
});

test("a rename on one device keeps the file id, so the other device moves the same note", () => {
  const laptopDoc = new Y.Doc();
  const phoneDoc = new Y.Doc();
  const fileId = addFile(laptopDoc, "Plan.md");
  exchangeUpdates(laptopDoc, phoneDoc);

  renameFile(laptopDoc, fileId, "Roadmap.md");
  exchangeUpdates(laptopDoc, phoneDoc);

  expect(getFilePaths(phoneDoc).toJSON()).toEqual({ [fileId]: "Roadmap.md" });
});

test("a rename to the current path writes no update, so a vault event for a synced rename sends nothing", () => {
  const folderDoc = new Y.Doc();
  const fileId = addFile(folderDoc, "Plan.md");
  let updateCount = 0;
  folderDoc.on("update", () => updateCount++);

  renameFile(folderDoc, fileId, "Plan.md");
  deleteFile(folderDoc, "missing-file-id");

  expect(updateCount).toBe(0);
});

test("an attachment added on one device reaches the other device with its path and hash", () => {
  const laptopDoc = new Y.Doc();
  const phoneDoc = new Y.Doc();

  const fileId = addAttachment(laptopDoc, "attachments/diagram.png", "hash-1");
  exchangeUpdates(laptopDoc, phoneDoc);

  expect(getFilePaths(phoneDoc).toJSON()).toEqual({ [fileId]: "attachments/diagram.png" });
  expect(getAttachmentHashes(phoneDoc).toJSON()).toEqual({ [fileId]: "hash-1" });
});

test("a changed attachment keeps its file id and gets the new hash on the other device", () => {
  const laptopDoc = new Y.Doc();
  const phoneDoc = new Y.Doc();
  const fileId = addAttachment(laptopDoc, "diagram.png", "hash-1");
  exchangeUpdates(laptopDoc, phoneDoc);

  changeAttachmentHash(laptopDoc, fileId, "hash-2");
  exchangeUpdates(laptopDoc, phoneDoc);

  expect(getFilePaths(phoneDoc).toJSON()).toEqual({ [fileId]: "diagram.png" });
  expect(getAttachmentHashes(phoneDoc).toJSON()).toEqual({ [fileId]: "hash-2" });
});

test("a deleted attachment loses its path and its hash", () => {
  const folderDoc = new Y.Doc();
  const fileId = addAttachment(folderDoc, "diagram.png", "hash-1");

  deleteFile(folderDoc, fileId);

  expect(getFilePaths(folderDoc).toJSON()).toEqual({});
  expect(getAttachmentHashes(folderDoc).toJSON()).toEqual({});
});
