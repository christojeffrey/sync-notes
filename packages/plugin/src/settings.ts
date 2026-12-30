import { type App, PluginSettingTab, Setting } from "obsidian";
import type CollabPlugin from "./main";

export type CollabSettings = {
  serverUrls: string[];
  deviceName: string;
  folderPath: string;
  /** Set by the versions that did not keep file records yet. It lets a device that synced with them go on without a new join. */
  hasJoined: boolean;
  isReceiveOnly: boolean;
};

export const DEFAULT_SETTINGS: CollabSettings = {
  serverUrls: ["ws://localhost:8787"],
  deviceName: "",
  folderPath: "",
  hasJoined: false,
  isReceiveOnly: false,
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

    const statusSetting = new Setting(containerEl).setName("Status").setDesc(this.plugin.statusText);
    this.plugin.onStatusTextChange = () => statusSetting.setDesc(this.plugin.statusText);

    new Setting(containerEl)
      .setName("Server URLs")
      .setDesc("The WebSocket addresses of your sync server, separated by commas. After a lost or failed connection, the plugin tries the next address.")
      .addText((text) =>
        text.setValue(settings.serverUrls.join(", ")).onChange((value) => (settings.serverUrls = parseServerUrls(value))),
      );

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
      .setDesc("The vault folder to sync. Leave it empty to sync the whole vault. On a second device, this folder or vault must have no notes.")
      .addText((text) => text.setValue(settings.folderPath).onChange((value) => (settings.folderPath = value.trim())));

    new Setting(containerEl)
      .setName("Receive only")
      .setDesc(
        "For a device that you only read on. It gets every change of the other devices and never sends a change, a rename, a delete or a file. A file that you change here stays as it is on this device.",
      )
      .addToggle((toggle) => toggle.setValue(settings.isReceiveOnly).onChange((value) => (settings.isReceiveOnly = value)));

    new Setting(containerEl)
      .setName("Connect")
      .setDesc("Saves these settings and starts the sync again.")
      .addButton((button) => button.setButtonText("Connect").setCta().onClick(() => this.plugin.saveSettingsAndRestartSync()));
  }

  hide(): void {
    this.plugin.onStatusTextChange = () => {};
  }
}

function parseServerUrls(value: string): string[] {
  return value
    .split(",")
    .map((serverUrl) => serverUrl.trim())
    .filter((serverUrl) => serverUrl !== "");
}
