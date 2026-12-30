import { Notice, Platform, Plugin } from "obsidian";
import { SETUP_LINK_ACTION } from "@obsidian-collab/protocol";
import { EditorBindings } from "./editor-binding";
import { FolderSync, type SyncStatus } from "./folder-sync";
import { readSetupLink } from "./relay-finder";
import { DEFAULT_SETTINGS, type CollabSettings, CollabSettingTab, SECRET_ID } from "./settings";

export default class CollabPlugin extends Plugin {
  settings: CollabSettings = { ...DEFAULT_SETTINGS };
  private folderSync: FolderSync | null = null;
  private readonly editorBindings = new EditorBindings(this.app);
  private statusBarItem: HTMLElement | null = null;
  private isUnloaded = false;
  private syncRestart: Promise<void> = Promise.resolve();
  statusText = "";
  /** Set by the settings tab while it is open, because Obsidian has no status bar on a phone. */
  onStatusTextChange: () => void = () => {};

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<CollabSettings> | null) };
    if (this.settings.deviceName === "") {
      this.settings.deviceName = await readDeviceName();
    }
    this.registerObsidianProtocolHandler(SETUP_LINK_ACTION, ({ relay }) => this.showSetupLink(relay));
    this.addSettingTab(new CollabSettingTab(this.app, this));
    this.statusBarItem = this.addStatusBarItem();
    this.registerEditorExtension(this.editorBindings.editorExtension);
    const refreshEditorBindings = () => this.editorBindings.refresh();
    this.registerEvent(this.app.workspace.on("file-open", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("layout-change", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("active-leaf-change", refreshEditorBindings));
    this.app.workspace.onLayoutReady(async () => {
      await window.collabStop;
      this.startSync();
    });
  }

  onunload(): void {
    // Obsidian does not wait for onunload, so an updated plugin that loads right after this one waits for it by itself.
    this.isUnloaded = true;
    window.collabStop = Promise.all([window.collabStop, this.syncRestart, this.stopSync()]);
  }

  async saveSettingsAndRestartSync(): Promise<void> {
    await this.saveData(this.settings);
    // A second click waits for the first restart, so two syncs never run on one folder.
    this.syncRestart = this.syncRestart.then(async () => {
      await this.stopSync();
      this.startSync();
    });
    await this.syncRestart;
  }

  /** Only fills in the address: the person reads it and clicks Connect, because any website can open such a link. */
  private showSetupLink(relayUrl: string | undefined): void {
    const serverUrl = readSetupLink(relayUrl);
    if (serverUrl === null) {
      new Notice("Collab: this setup link does not lead to a relay on Tailscale.");
      return;
    }
    this.settings.serverUrls = [serverUrl];
    this.app.setting.open();
    this.app.setting.openTabById(this.manifest.id);
    new Notice(`Collab: found the relay ${new URL(serverUrl).hostname}. Click Connect to start.`);
  }

  private startSync(): void {
    if (this.isUnloaded) {
      return;
    }
    const secret = this.app.secretStorage.getSecret(SECRET_ID) ?? "";
    const { serverUrls, deviceName } = this.settings;
    if (serverUrls.length === 0 || deviceName === "") {
      new Notice("Collab: open the settings of Collab to connect to your relay.");
      this.showStatus("Collab: not set up");
      return;
    }
    const folderSync = new FolderSync({
      app: this.app,
      settings: this.settings,
      secret,
      onFilesChanged: () => this.editorBindings.refresh(),
      onStatusChange: (status) => this.showStatus(describeSyncStatus(status)),
    });
    this.folderSync = folderSync;
    void this.startFolderSync(folderSync);
  }

  private async startFolderSync(folderSync: FolderSync): Promise<void> {
    try {
      await folderSync.start();
    } catch (error) {
      console.error("Collab: the sync did not start", error);
      this.showStatus("Collab: the sync did not start");
      return;
    }
    if (this.folderSync === folderSync) {
      this.editorBindings.setFolderSync(folderSync);
    }
  }

  private async stopSync(): Promise<void> {
    const folderSync = this.folderSync;
    this.folderSync = null;
    this.editorBindings.setFolderSync(null);
    await folderSync?.stop();
  }

  private showStatus(statusText: string): void {
    this.statusText = statusText;
    this.statusBarItem?.setText(statusText);
    this.onStatusTextChange();
  }
}

async function readDeviceName(): Promise<string> {
  if (Platform.isDesktopApp) {
    const { hostname } = await import("os");
    return hostname();
  }
  return Platform.isTablet ? "Tablet" : "Phone";
}

function describeSyncStatus(status: SyncStatus): string {
  switch (status.kind) {
    case "connecting":
      return `Collab: connecting to ${new URL(status.serverUrl).host}`;
    case "syncing":
      return `Collab: syncing ${status.syncedNoteCount} of ${status.noteCount} notes`;
    case "transferringAttachments":
      return `Collab: syncing attachments, ${status.leftAttachmentCount} left`;
    case "filesFailed":
      return `Collab: not everything is synced, failed files: ${status.failedFileCount}, retrying at the next connection`;
    case "synced":
      return `Collab: synced ${status.noteCount} notes and ${status.attachmentCount} attachments via ${new URL(status.serverUrl).host}`;
    case "offline":
      return "Collab: offline, retrying";
    case "wrongSecret":
      return "Collab: wrong secret";
    case "notAllowed":
      return "Collab: the relay does not know this device. Use the Tailscale account of the relay, or enter the secret";
    case "stopped":
      return "Collab: stopped";
    case "joinRefused":
      return "Collab: stopped, this device already has files";
  }
}
