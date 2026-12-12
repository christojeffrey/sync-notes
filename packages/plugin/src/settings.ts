import { type App, PluginSettingTab, Setting } from "obsidian";
import type CollabPlugin from "./main";

export type CollabSettings = {
  serverUrl: string;
  deviceName: string;
  folderPath: string;
  /** True after this vault's folder first synced with the server; until then the join rule for an empty folder applies. */
  hasJoined: boolean;
};

export const DEFAULT_SETTINGS: CollabSettings = {
  serverUrl: "ws://localhost:8787",
  deviceName: "",
  folderPath: "",
  hasJoined: false,
};

export const SECRET_ID = "collab-secret";

export class CollabSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: CollabPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const settings = this.plugin.settings;

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("The WebSocket address of your sync server.")
      .addText((text) => text.setValue(settings.serverUrl).onChange((value) => (settings.serverUrl = value.trim())));

    new Setting(containerEl)
      .setName("Secret")
      .setDesc("The SYNC_SECRET of the server. Obsidian keeps it in its secret storage, not in the vault.")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setValue(this.app.secretStorage.getSecret(SECRET_ID) ?? "")
          .onChange((value) => this.app.secretStorage.setSecret(SECRET_ID, value));
      });

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("The label on your cursor in the other devices.")
      .addText((text) => text.setValue(settings.deviceName).onChange((value) => (settings.deviceName = value.trim())));

    new Setting(containerEl)
      .setName("Shared folder")
      .setDesc("The vault folder to sync. On a second device, this folder must be empty or missing.")
      .addText((text) => text.setValue(settings.folderPath).onChange((value) => (settings.folderPath = value.trim())));

    new Setting(containerEl)
      .setName("Connect")
      .setDesc("Saves these settings and starts the sync again.")
      .addButton((button) => button.setButtonText("Connect").setCta().onClick(() => this.plugin.saveSettingsAndRestartSync()));
  }
}
