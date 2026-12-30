import { type App, Platform, PluginSettingTab, Setting, type TextComponent } from "obsidian";
import type SyncNotesPlugin from "./main";
import { findRelayUrls } from "./relay-finder";

export type SyncNotesSettings = {
  serverUrls: string[];
  deviceName: string;
  folderPath: string;
  /** Set by the versions that did not keep file records yet. It lets a device that synced with them go on without a new join. */
  hasJoined: boolean;
  isReceiveOnly: boolean;
};

export const DEFAULT_SETTINGS: SyncNotesSettings = {
  serverUrls: [],
  deviceName: "",
  folderPath: "",
  hasJoined: false,
  isReceiveOnly: false,
};

export const SECRET_ID = "sync-notes-secret";

export class SyncNotesSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: SyncNotesPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const settings = this.plugin.settings;

    const statusSetting = new Setting(containerEl).setName("Status").setDesc(this.plugin.statusText);
    this.plugin.onStatusTextChange = () => statusSetting.setDesc(this.plugin.statusText);

    this.showRelaySetting(containerEl);

    new Setting(containerEl)
      .setName("Secret")
      .setDesc("Leave it empty when you use Tailscale. Otherwise enter the SYNC_SECRET of the relay.")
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

  private showRelaySetting(containerEl: HTMLElement): void {
    const { settings } = this.plugin;
    const relaySetting = new Setting(containerEl).setName("Relay address").setDesc("The address of your relay, or several, separated by commas.");
    relaySetting.addText((text) => {
      text.setValue(settings.serverUrls.join(", ")).onChange((value) => (settings.serverUrls = parseServerUrls(value)));
      if (Platform.isDesktopApp) {
        relaySetting.addButton((button) => button.setButtonText("Find").onClick(() => this.findRelay(relaySetting, text)));
      }
      if (settings.serverUrls.length > 0) {
        return;
      }
      if (Platform.isDesktopApp) {
        void this.findRelay(relaySetting, text);
      } else {
        relaySetting.setDesc("With Tailscale on, open the setup page of your relay in this device's browser. It fills in the address.");
      }
    });
  }

  private async findRelay(relaySetting: Setting, addressText: TextComponent): Promise<void> {
    const { settings } = this.plugin;
    const serverUrlsBefore = settings.serverUrls;
    relaySetting.setDesc("Looking for your relay on Tailscale…");
    const relayUrls = await findRelayUrls().catch(() => null);
    if (relayUrls === null) {
      relaySetting.setDesc("Tailscale does not run on this computer. Turn it on and click Find, or enter the address.");
      return;
    }
    const [relayUrl] = relayUrls;
    if (relayUrl === undefined) {
      relaySetting.setDesc("No relay found on your Tailscale devices. Check that it runs and click Find, or enter the address.");
      return;
    }
    const relayNames = relayUrls.map((foundUrl) => new URL(foundUrl).hostname).join(", ");
    if (relayUrls.length > 1) {
      relaySetting.setDesc(`Found relays on ${relayNames}. Enter the address of one, such as ${relayUrl}.`);
      return;
    }
    relaySetting.setDesc(`Found your relay on ${relayNames}. Click Connect to start.`);
    const isAddressTyped = settings.serverUrls !== serverUrlsBefore;
    if (!isAddressTyped) {
      settings.serverUrls = [relayUrl];
      addressText.setValue(relayUrl);
    }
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
