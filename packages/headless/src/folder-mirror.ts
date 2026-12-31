import { type DeviceCredentials, renamePathCollisions } from "@sync-notes/protocol";
import type { BlobClient } from "./blob-client";
import { LocalChangeSender } from "./local-change-sender";
import { areSyncedFilesGone } from "./lost-folder";
import { type LocalFolder, isSameStamp, isSyncablePath } from "./local-folder";
import { ProblemLog } from "./problem-log";
import { ServerDocs } from "./server-docs";
import { RemoteChangeApplier } from "./remote-change-applier";
import type { SyncedFileStore } from "./synced-file-store";

export type FolderMirrorOptions = {
  /** In the order in which they are tried. */
  serverUrls: string[];
  credentials: DeviceCredentials;
  localFolder: LocalFolder;
  syncedFileStore: SyncedFileStore;
  blobClient: BlobClient;
  /** True: files on disk follow the server, and no local change is sent. */
  isDownloadOnly: boolean;
  log: (message: string) => void;
};

export type MirrorStatus =
  | { kind: "connecting" | "offline" | "wrongPassword" | "differentServer" }
  | { kind: "syncing"; receivedNoteCount: number; noteCount: number }
  | { kind: "synced"; noteCount: number; problems: string[] };

/**
 * Keeps a folder on disk equal to the folder doc, the note docs and the server's blobs, without Obsidian.
 * It syncs in passes, and only while the server is connected: while it is not, the files on disk hold the local changes.
 */
export class FolderMirror {
  private readonly serverDocs: ServerDocs;
  private readonly localChangeSender: LocalChangeSender;
  private readonly remoteChangeApplier: RemoteChangeApplier;
  private readonly problemLog: ProblemLog;

  constructor(private readonly options: FolderMirrorOptions) {
    const problemLog = new ProblemLog(options.log);
    this.problemLog = problemLog;
    this.serverDocs = new ServerDocs({ ...options, problemLog });
    this.localChangeSender = new LocalChangeSender({ ...options, problemLog, serverDocs: this.serverDocs });
    this.remoteChangeApplier = new RemoteChangeApplier({ ...options, problemLog, serverDocs: this.serverDocs });
  }

  /** `onDocChange` runs when the next pass may have work from the server. */
  start(onDocChange: () => void): void {
    this.remoteChangeApplier.recoverPendingWrites();
    this.serverDocs.onDocChange = onDocChange;
    this.serverDocs.start();
  }

  stop(): void {
    this.serverDocs.stop();
  }

  get hasUnconfirmedChanges(): boolean {
    return this.localChangeSender.hasUnconfirmedChanges || this.remoteChangeApplier.hasUnsentConflictFile;
  }

  get hasReceivedAllNotes(): boolean {
    const { isFolderReceived, receivedNoteCount, noteCount } = this.serverDocs;
    return isFolderReceived && receivedNoteCount === noteCount;
  }

  /** The status after a pass. */
  get status(): MirrorStatus {
    const { connectionStatus, receivedNoteCount, noteCount } = this.serverDocs;
    if (connectionStatus === null || connectionStatus.kind === "stopped" || connectionStatus.kind === "connecting") {
      return { kind: "connecting" };
    }
    if (connectionStatus.kind !== "connected") {
      return { kind: connectionStatus.kind };
    }
    return this.hasReceivedAllNotes
      ? { kind: "synced", noteCount, problems: this.problemLog.listCurrentProblems() }
      : { kind: "syncing", receivedNoteCount, noteCount };
  }

  /** False for a file that this class wrote itself. */
  isChangedOnDisk(path: string): boolean {
    if (path !== "" && !isSyncablePath(path)) {
      return false;
    }
    const syncedFile = this.options.syncedFileStore.listSyncedFiles().find((file) => file.path === path);
    const fileStamp = this.options.localFolder.readStamp(path);
    return syncedFile === undefined || fileStamp === null || !isSameStamp(fileStamp, syncedFile.stamp);
  }

  /**
   * Returns false when the server has not sent the folder doc yet, so the pass did nothing.
   * A note that the server has not sent waits for a later pass and does not hold back the other files.
   */
  async syncOnce(isDiskScanned: boolean): Promise<boolean> {
    const { serverDocs, localChangeSender, remoteChangeApplier } = this;
    if (!serverDocs.isFolderReceived) {
      return false;
    }
    if (isDiskScanned) {
      this.problemLog.forgetCurrentProblems();
      remoteChangeApplier.hasUnsentConflictFile = false;
    }
    serverDocs.updateNoteDocs();
    serverDocs.logUnansweredNotes();
    if (!this.options.isDownloadOnly) {
      if (isDiskScanned || areSyncedFilesGone(this.options.localFolder, this.options.syncedFileStore)) {
        await localChangeSender.sendLocalChanges();
      }
      await localChangeSender.sendMissingBlobs();
      renamePathCollisions(serverDocs.folderDoc);
    }
    serverDocs.saveFolderState();
    await remoteChangeApplier.applyRemoteChanges();
    return true;
  }
}
