import { expect, test } from "bun:test";
import * as Y from "yjs";
import { addFile, deleteFile, getFilePaths, renameFile, renamePathCollisions } from "./folder-doc";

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
