import { renamePathCollisions } from "@obsidian-collab/protocol";
import type { BlobClient } from "./blob-client";
import { LocalChangeSender } from "./local-change-sender";
import { areSyncedFilesGone } from "./lost-folder";
import { type LocalFolder, isSameStamp, isSyncablePath } from "./local-folder";
import { ProblemLog } from "./problem-log";
import { RelayDocs } from "./relay-docs";
import { RemoteChangeApplier } from "./remote-change-applier";
import type { SyncedFileStore } from "./synced-file-store";

export type FolderMirrorOptions = {
  serverUrl: string;
  vaultName: string;
  password: string;
  localFolder: LocalFolder;
  syncedFileStore: SyncedFileStore;
  blobClient: BlobClient;
  /** True: files on disk follow the relay, and no local change is sent. */
  isDownloadOnly: boolean;
  log: (message: string) => void;
};

export class WrongPasswordError extends Error {}

/**
 * Keeps a folder on disk equal to the folder doc, the note docs and the relay's blobs, without Obsidian.
 * It syncs in passes, and only while the relay is connected: while it is not, the files on disk hold the local changes.
 */
export class FolderMirror {
  private readonly relayDocs: RelayDocs;
  private readonly localChangeSender: LocalChangeSender;
  private readonly remoteChangeApplier: RemoteChangeApplier;

  constructor(private readonly options: FolderMirrorOptions) {
    const problemLog = new ProblemLog(options.log);
    this.relayDocs = new RelayDocs({ ...options, problemLog });
    this.localChangeSender = new LocalChangeSender({ ...options, problemLog, relayDocs: this.relayDocs });
    this.remoteChangeApplier = new RemoteChangeApplier({ ...options, problemLog, relayDocs: this.relayDocs });
  }

  /** `onDocChange` runs when the next pass may have work from the relay. */
  start(onDocChange: () => void): void {
    this.remoteChangeApplier.recoverPendingWrites();
    this.relayDocs.onDocChange = onDocChange;
    this.relayDocs.start();
  }

  stop(): void {
    this.relayDocs.stop();
  }

  get hasUnconfirmedChanges(): boolean {
    return this.localChangeSender.hasUnconfirmedChanges;
  }

  get hasReceivedAllNotes(): boolean {
    return this.relayDocs.isFolderReceived && this.relayDocs.hasReceivedAllNotes;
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
   * Returns false when the relay has not sent the folder doc yet, so the pass did nothing.
   * A note that the relay has not sent waits for a later pass and does not hold back the other files.
   */
  async syncOnce(isDiskScanned: boolean): Promise<boolean> {
    const { relayDocs, localChangeSender, remoteChangeApplier } = this;
    if (relayDocs.isPasswordWrong) {
      throw new WrongPasswordError("The server refused the password.");
    }
    if (!relayDocs.isFolderReceived) {
      return false;
    }
    relayDocs.updateNoteDocs();
    relayDocs.logUnansweredNotes();
    if (!this.options.isDownloadOnly) {
      if (isDiskScanned || areSyncedFilesGone(this.options.localFolder, this.options.syncedFileStore)) {
        await localChangeSender.sendLocalChanges();
      }
      await localChangeSender.sendMissingBlobs();
      renamePathCollisions(relayDocs.folderDoc);
    }
    relayDocs.saveFolderState();
    await remoteChangeApplier.applyRemoteChanges();
    return true;
  }
}
