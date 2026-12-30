import { Notice, Plugin } from "obsidian";
import { EditorBindings } from "./editor-binding";
import { FolderSync, type SyncStatus } from "./folder-sync";
import { DEFAULT_SETTINGS, type CollabSettings, CollabSettingTab, SECRET_ID } from "./settings";

export default class CollabPlugin extends Plugin {
  settings: CollabSettings = { ...DEFAULT_SETTINGS };
  private folderSync: FolderSync | null = null;
  private readonly editorBindings = new EditorBindings(this.app);
  private syncedFolderPath = "";
  private statusBarItem: HTMLElement | null = null;

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<CollabSettings> | null) };
    this.addSettingTab(new CollabSettingTab(this.app, this));
    this.statusBarItem = this.addStatusBarItem();
    this.registerEditorExtension(this.editorBindings.editorExtension);
    const refreshEditorBindings = () => this.editorBindings.refresh();
    this.registerEvent(this.app.workspace.on("file-open", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("layout-change", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("active-leaf-change", refreshEditorBindings));
    this.app.workspace.onLayoutReady(() => void this.startSync());
  }

  onunload(): void {
    this.stopSync();
  }

  async saveSettingsAndRestartSync(): Promise<void> {
    // Another folder starts empty again, so the first-join rule applies again.
    if (this.settings.folderPath !== this.syncedFolderPath) {
      this.settings.hasJoined = false;
    }
    await this.saveData(this.settings);
    this.stopSync();
    await this.startSync();
  }

  private async startSync(): Promise<void> {
    const secret = this.app.secretStorage.getSecret(SECRET_ID);
    const { serverUrls, deviceName, folderPath } = this.settings;
    if (secret === null || secret === "" || serverUrls.length === 0 || deviceName === "") {
      new Notice("Collab: fill in the server URLs, secret and device name in the settings.");
      this.statusBarItem?.setText("Collab: fill in the settings");
      return;
    }
    this.syncedFolderPath = folderPath;
    this.folderSync = new FolderSync({
      app: this.app,
      settings: this.settings,
      secret,
      onJoined: () => this.saveData(this.settings),
      onFilesChanged: () => this.editorBindings.refresh(),
      onStatusChange: (status) => this.statusBarItem?.setText(describeSyncStatus(status)),
    });
    await this.folderSync.start();
    this.editorBindings.setFolderSync(this.folderSync);
  }

  private stopSync(): void {
    this.editorBindings.setFolderSync(null);
    this.folderSync?.stop();
    this.folderSync = null;
  }
}

function describeSyncStatus(status: SyncStatus): string {
  switch (status.kind) {
    case "connecting":
      return `Collab: connecting to ${new URL(status.serverUrl).host}`;
    case "syncing":
      return `Collab: syncing ${status.syncedNoteCount} of ${status.noteCount} notes`;
    case "transferringAttachments":
      return `Collab: syncing attachments, ${status.leftAttachmentCount} left`;
    case "synced":
      return `Collab: synced ${status.noteCount} notes and ${status.attachmentCount} attachments via ${new URL(status.serverUrl).host}`;
    case "offline":
      return "Collab: offline, retrying";
    case "wrongSecret":
      return "Collab: wrong secret";
    case "stopped":
      return "Collab: stopped";
    case "joinRefused":
      return "Collab: stopped, this vault already has notes";
  }
}
