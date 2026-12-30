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

/** Applies the plan like a device does, and fails when a change moves a note onto a path that another note holds. */
function applyDiskPlan(folderPaths: Map<string, string>, diskPaths: Map<string, string>): Map<string, string> {
  const paths = new Map(diskPaths);
  for (const diskChange of planDiskChanges(folderPaths, diskPaths)) {
    if (diskChange.kind === "delete") {
      paths.delete(diskChange.fileId);
      continue;
    }
    const newPath = diskChange.kind === "create" ? diskChange.path : diskChange.toPath;
    expect([...paths.values()]).not.toContain(newPath);
    paths.set(diskChange.fileId, newPath);
  }
  return paths;
}

test("two notes that swapped names swap on disk", () => {
  const folderPaths = new Map([["file-a", "b.md"], ["file-b", "a.md"]]);
  const diskPaths = new Map([["file-a", "a.md"], ["file-b", "b.md"]]);

  expect(applyDiskPlan(folderPaths, diskPaths)).toEqual(folderPaths);
});

test("a cycle of three notes completes, also when a fourth note waits for one of their paths", () => {
  const folderPaths = new Map([["file-a", "b.md"], ["file-b", "c.md"], ["file-c", "a.md"], ["file-d", "d.md"], ["file-e", "e.md"]]);
  const diskPaths = new Map([["file-a", "a.md"], ["file-b", "b.md"], ["file-c", "c.md"], ["file-d", "e.md"]]);

  expect(applyDiskPlan(folderPaths, diskPaths)).toEqual(folderPaths);
});
