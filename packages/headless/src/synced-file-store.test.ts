import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SyncedFileStore } from "./synced-file-store";

test("a state file works only for the vault and the folder that it started with", () => {
  const database = new Database(":memory:");
  expect(new SyncedFileStore(database).joinPlace("work", "/notes")).toBe(true);

  const syncedFileStore = new SyncedFileStore(database);

  expect(syncedFileStore.joinPlace("work", "/notes")).toBe(true);
  expect(syncedFileStore.joinPlace("personal", "/notes")).toBe(false);
  expect(syncedFileStore.joinPlace("work", "/other")).toBe(false);
});

test("a state file from a version without vault names is refused", () => {
  const syncedFileStore = new SyncedFileStore(new Database(":memory:"));
  syncedFileStore.saveFolderState(new Uint8Array([0, 0]));

  expect(syncedFileStore.joinPlace("work", "/notes")).toBe(false);
});
