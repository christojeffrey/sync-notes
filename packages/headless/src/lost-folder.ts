import { isWholeFolderLost } from "@obsidian-collab/protocol";
import type { LocalFolder } from "./local-folder";
import type { SyncedFileStore } from "./synced-file-store";

/** True when no synced file is on disk any more, because the folder was moved or its disk is missing. */
export function areSyncedFilesGone(localFolder: LocalFolder, syncedFileStore: SyncedFileStore): boolean {
  const syncedPaths = syncedFileStore.listSyncedFiles().map(({ path }) => path);
  return isWholeFolderLost(syncedPaths.length, syncedPaths.length) && !localFolder.hasAnyFile(syncedPaths);
}
