import { expect, test } from "bun:test";
import { planDiskChanges } from "./disk-plan";

test("a disk that matches the folder doc needs no change", () => {
  const paths = new Map([["file-a", "Plan.md"]]);

  expect(planDiskChanges(paths, new Map(paths))).toEqual([]);
});

test("a note that is new in the folder doc is created on disk", () => {
  const folderPaths = new Map([["file-a", "Plan.md"]]);

  expect(planDiskChanges(folderPaths, new Map())).toEqual([{ kind: "create", fileId: "file-a", path: "Plan.md" }]);
});

test("a note that is gone from the folder doc is deleted from disk", () => {
  const diskPaths = new Map([["file-a", "Plan.md"]]);

  expect(planDiskChanges(new Map(), diskPaths)).toEqual([{ kind: "delete", fileId: "file-a", path: "Plan.md" }]);
});

test("a note moves out of a path before another note moves into that path", () => {
  const folderPaths = new Map([
    ["file-a", "Roadmap.md"],
    ["file-b", "Archive/Roadmap.md"],
  ]);
  const diskPaths = new Map([
    ["file-a", "Plan.md"],
    ["file-b", "Roadmap.md"],
  ]);

  expect(planDiskChanges(folderPaths, diskPaths)).toEqual([
    { kind: "rename", fileId: "file-b", fromPath: "Roadmap.md", toPath: "Archive/Roadmap.md" },
    { kind: "rename", fileId: "file-a", fromPath: "Plan.md", toPath: "Roadmap.md" },
  ]);
});

test("a remote note at a path that a local note holds waits for the collision rename", () => {
  const folderPaths = new Map([
    ["file-a", "Plan.md"],
    ["file-b", "Plan.md"],
  ]);
  const diskPaths = new Map([["file-a", "Plan.md"]]);

  expect(planDiskChanges(folderPaths, diskPaths)).toEqual([]);
});
