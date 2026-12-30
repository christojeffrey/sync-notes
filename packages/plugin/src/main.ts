import { Notice, Plugin } from "obsidian";
import { SETUP_LINK_ACTION } from "@obsidian-collab/protocol";
import { EditorBindings } from "./editor-binding";
import { FolderSync } from "./folder-sync";
import { readSetupLink } from "./relay-finder";
import { DEFAULT_SETTINGS, SyncNotesSettingTab, type SyncNotesSettings, readDeviceName } from "./settings";
import { type StatusText, describeMissingSetup, describeSyncStatus } from "./status-text";

const PASSWORD_ID = "sync-notes-password";

export default class SyncNotesPlugin extends Plugin {
  settings: SyncNotesSettings = { ...DEFAULT_SETTINGS };
  private folderSync: FolderSync | null = null;
  private readonly editorBindings = new EditorBindings(this.app);
  private statusBarItem: HTMLElement | null = null;
  private isUnloaded = false;
  private syncRestart: Promise<void> = Promise.resolve();
  readonly settingTab = new SyncNotesSettingTab(this.app, this);
  statusText: StatusText = describeMissingSetup("", [])!;
  /** Set by the settings tab while it is open, because Obsidian has no status bar on a phone. */
  onStatusChange: () => void = () => {};

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<SyncNotesSettings> | null) };
    if (this.settings.serverKey === null) {
      // Only the form for a new address saves the key. An address from an older version has none, and any server could answer there.
      this.settings.serverUrls = [];
    }
    if (this.settings.deviceName === "") {
      this.settings.deviceName = await readDeviceName();
    }
    if (this.settings.vaultName === "") {
      this.settings.vaultName = this.app.vault.getName();
    }
    this.registerObsidianProtocolHandler(SETUP_LINK_ACTION, ({ relay }) => this.showSetupLink(relay));
    this.addSettingTab(this.settingTab);
    this.statusBarItem = this.addStatusBarItem();
    this.registerEditorExtension(this.editorBindings.editorExtension);
    const refreshEditorBindings = () => this.editorBindings.refresh();
    this.registerEvent(this.app.workspace.on("file-open", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("layout-change", refreshEditorBindings));
    this.registerEvent(this.app.workspace.on("active-leaf-change", refreshEditorBindings));
    this.app.workspace.onLayoutReady(async () => {
      await window.syncNotesStop;
      this.startSync();
      if (this.settings.serverUrls.length === 0) {
        new Notice("Sync Notes: enter the password and the address of your server in the settings.");
      }
    });
  }

  onunload(): void {
    // Obsidian does not wait for onunload, so an updated plugin that loads right after this one waits for it by itself.
    this.isUnloaded = true;
    window.syncNotesStop = Promise.all([window.syncNotesStop, this.syncRestart, this.stopSync()]);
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

  /** Obsidian keeps it outside the vault, so another sync tool does not copy it. */
  get password(): string {
    return this.app.secretStorage.getSecret(PASSWORD_ID) ?? "";
  }

  savePassword(password: string): void {
    this.app.secretStorage.setSecret(PASSWORD_ID, password);
  }

  private showSetupLink(relayUrl: string | undefined): void {
    const serverUrl = readSetupLink(relayUrl);
    if (serverUrl === null) {
      new Notice("Sync Notes: this setup link does not lead to a server on Tailscale.");
      return;
    }
    this.app.setting.open();
    this.app.setting.openTabById(this.manifest.id);
    this.settingTab.openAddAddressForm(new URL(serverUrl).hostname);
  }

  private startSync(): void {
    if (this.isUnloaded) {
      return;
    }
    const { password } = this;
    const missingSetup = describeMissingSetup(password, this.settings.serverUrls);
    if (missingSetup !== null) {
      this.showStatus(missingSetup);
      return;
    }
    const folderSync = new FolderSync({
      app: this.app,
      settings: this.settings,
      password,
      onFilesChanged: () => this.editorBindings.refresh(),
      onStatusChange: (status) => this.showStatus(describeSyncStatus(status, this.settings.vaultName)),
    });
    this.folderSync = folderSync;
    void this.startFolderSync(folderSync);
  }

  private async startFolderSync(folderSync: FolderSync): Promise<void> {
    try {
      await folderSync.start();
    } catch (error) {
      console.error("Sync Notes: the sync did not start", error);
      this.showStatus({ title: "Not connected", detail: "The sync did not start.", connectedServerUrl: null, canRetry: true });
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

  private showStatus(statusText: StatusText): void {
    this.statusText = statusText;
    this.statusBarItem?.setText(`Sync Notes: ${statusText.title}. ${statusText.detail}`);
    this.onStatusChange();
  }
}
