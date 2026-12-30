import { type FSWatcher, watch } from "node:fs";
import type { FolderMirror } from "./folder-mirror";

const PASS_GAP_MILLIS = 1000;
// The watcher can miss a file in a folder that was made a moment before, so a full scan still runs now and then.
const FULL_SCAN_INTERVAL_MILLIS = 5 * 60 * 1000;

/** Runs a pass when a file or a doc changes, and sleeps in between. */
export class SyncLoop {
  private readonly changedPaths = new Set<string>();
  private watcher: FSWatcher | null = null;
  private wake: (() => void) | null = null;
  private isDocChanged = false;
  private isStopped = false;

  constructor(
    private readonly folderPath: string,
    private readonly folderMirror: FolderMirror,
    private readonly onFirstSync: () => void,
    private readonly onPass: () => void = () => {},
  ) {}

  async run(): Promise<void> {
    this.watcher = watch(this.folderPath, { recursive: true }, (_event, changedPath) => {
      this.changedPaths.add(changedPath ?? "");
      this.wake?.();
    });
    this.folderMirror.start(() => {
      this.isDocChanged = true;
      this.wake?.();
    });
    let hasSynced = false;
    let isScanNeeded = true;
    let lastScanMillis = 0;
    while (!this.isStopped) {
      isScanNeeded ||= [...this.changedPaths].some((path) => this.folderMirror.isChangedOnDisk(path));
      isScanNeeded ||= this.folderMirror.hasUnconfirmedChanges;
      isScanNeeded ||= Date.now() - lastScanMillis >= FULL_SCAN_INTERVAL_MILLIS;
      this.changedPaths.clear();
      this.isDocChanged = false;
      const isSynced = await this.folderMirror.syncOnce(isScanNeeded);
      if (isSynced) {
        if (isScanNeeded) {
          lastScanMillis = Date.now();
        }
        isScanNeeded = false;
        if (!hasSynced && this.folderMirror.hasReceivedAllNotes) {
          hasSynced = true;
          this.onFirstSync();
        }
      }
      this.onPass();
      await Bun.sleep(PASS_GAP_MILLIS);
      if (!isSynced || !this.folderMirror.hasUnconfirmedChanges) {
        await this.waitForChange();
      }
    }
  }

  stop(): void {
    this.isStopped = true;
    this.watcher?.close();
    this.folderMirror.stop();
    this.wake?.();
  }

  private async waitForChange(): Promise<void> {
    if (this.isStopped || this.isDocChanged || this.changedPaths.size > 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FULL_SCAN_INTERVAL_MILLIS);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = null;
  }
}
