import { Notice, Plugin } from "obsidian";
import { EditorBindings } from "./editor-binding";
import { FolderSync } from "./folder-sync";
import { DEFAULT_SETTINGS, type CollabSettings, CollabSettingTab, SECRET_ID } from "./settings";

export default class CollabPlugin extends Plugin {
  settings: CollabSettings = { ...DEFAULT_SETTINGS };
  private folderSync: FolderSync | null = null;
  private readonly editorBindings = new EditorBindings(this.app);
  private syncedServerUrl = "";
  private syncedFolderPath = "";

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<CollabSettings> | null) };
    this.addSettingTab(new CollabSettingTab(this.app, this));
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
    // Another server or another folder starts empty again, so the first-join rule applies again.
    if (this.settings.serverUrl !== this.syncedServerUrl || this.settings.folderPath !== this.syncedFolderPath) {
      this.settings.hasJoined = false;
    }
    await this.saveData(this.settings);
    this.stopSync();
    await this.startSync();
  }

  private async startSync(): Promise<void> {
    const secret = this.app.secretStorage.getSecret(SECRET_ID);
    const { serverUrl, deviceName, folderPath } = this.settings;
    if (secret === null || secret === "" || serverUrl === "" || deviceName === "" || folderPath === "") {
      new Notice("Collab: fill in the server URL, secret, device name and shared folder in the settings.");
      return;
    }
    this.syncedServerUrl = serverUrl;
    this.syncedFolderPath = folderPath;
    this.folderSync = new FolderSync({
      app: this.app,
      settings: this.settings,
      secret,
      onJoined: () => this.saveData(this.settings),
      onFilesChanged: () => this.editorBindings.refresh(),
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
