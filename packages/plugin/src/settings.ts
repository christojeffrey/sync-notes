import { type App, Platform, PluginSettingTab, Setting } from "obsidian";
import { AddAddressForm } from "./add-address-form";
import { AddressList } from "./address-list";
import type SyncNotesPlugin from "./main";

export type SyncNotesSettings = {
  /** Tried in this order. */
  serverUrls: string[];
  /** The public key of the server that has the notes, or null before the first address. */
  serverKey: string | null;
  /** Devices with the same vault name sync the same notes. */
  vaultName: string;
  deviceName: string;
  folderPath: string;
  isDownloadOnly: boolean;
};

export const DEFAULT_SETTINGS: SyncNotesSettings = {
  serverUrls: [],
  serverKey: null,
  vaultName: "",
  deviceName: "",
  folderPath: "",
  isDownloadOnly: false,
};

type SavedSettings = Partial<SyncNotesSettings> & {
  /** The name of isDownloadOnly up to version 0.1.1. */
  isReceiveOnly?: boolean;
};

export function readSavedSettings(savedData: SavedSettings | null): SyncNotesSettings {
  const { isReceiveOnly = false, ...savedSettings } = savedData ?? {};
  return { ...DEFAULT_SETTINGS, isDownloadOnly: isReceiveOnly, ...savedSettings };
}

export class SyncNotesSettingTab extends PluginSettingTab {
  private statusSetting: Setting | null = null;
  private addressList: AddressList | null = null;
  private addressEl: HTMLElement | null = null;
  /** Null while the person adds no address. */
  addAddressForm: AddAddressForm | null = null;

  constructor(
    app: App,
    private readonly plugin: SyncNotesPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl, plugin } = this;
    const { settings } = plugin;
    containerEl.empty();

    this.statusSetting = new Setting(containerEl).setHeading();

    this.addTextSetting(containerEl, "Vault name", "Use the same name on every device.", settings.vaultName, async (vaultName) => {
      settings.vaultName = vaultName === "" ? this.app.vault.getName() : vaultName;
      return settings.vaultName;
    });

    const passwordEl = this.addTextSetting(containerEl, "Password", "The password that you chose for the server.", plugin.password, async (password) => {
      plugin.savePassword(password);
      return password;
    });
    passwordEl.type = "password";

    new Setting(containerEl).setName("Server addresses").setDesc("Uses the first one that works.").setHeading();
    this.addressList = new AddressList(containerEl.createDiv(), plugin);
    this.addressEl = containerEl.createDiv();
    this.showAddAddress();

    this.showMoreOptions(containerEl);
    this.showStatus();
    plugin.onStatusChange = () => this.showStatus();
  }

  hide(): void {
    this.plugin.onStatusChange = () => {};
    this.addAddressForm = null;
    this.addressEl = null;
  }

  /** Only fills in the address: the person reads it and clicks Add, because any website can open a setup link. */
  openAddAddressForm(address: string): void {
    this.addAddressForm = new AddAddressForm(this.plugin, address, () => this.closeAddAddressForm());
    if (this.addressEl !== null) {
      this.showAddAddress();
    }
  }

  private closeAddAddressForm(): void {
    this.addAddressForm = null;
    this.showAddAddress();
    this.showStatus();
  }

  private showAddAddress(): void {
    const addressEl = this.addressEl!;
    addressEl.empty();
    if (this.addAddressForm !== null) {
      this.addAddressForm.show(addressEl);
      return;
    }
    new Setting(addressEl).addButton((button) =>
      button.setButtonText("Add address").onClick(() => this.openAddAddressForm("")),
    );
  }

  private showMoreOptions(containerEl: HTMLElement): void {
    const { settings } = this.plugin;
    const optionsEl = containerEl.createEl("details");
    optionsEl.createEl("summary", { text: "More options" });

    this.addTextSetting(optionsEl, "Device name", "The label on your cursor on other devices.", settings.deviceName, async (deviceName) => {
      settings.deviceName = deviceName === "" ? await readDeviceName() : deviceName;
      return settings.deviceName;
    });
    this.addTextSetting(optionsEl, "Folder to sync", "Leave it empty to sync the whole vault.", settings.folderPath, async (folderPath) => {
      settings.folderPath = folderPath;
      return settings.folderPath;
    });
    new Setting(optionsEl)
      .setName("Download only")
      .setDesc("Gets every change from the other devices and sends none.")
      .addToggle((toggle) =>
        toggle.setValue(settings.isDownloadOnly).onChange(async (value) => {
          settings.isDownloadOnly = value;
          await this.plugin.saveSettingsAndRestartSync();
        }),
      );
  }

  /** Saves when the person leaves the field, because half a vault name is the name of another vault. `changeSetting` returns the saved text. */
  private addTextSetting(
    parentEl: HTMLElement,
    name: string,
    description: string,
    value: string,
    changeSetting: (text: string) => Promise<string>,
  ): HTMLInputElement {
    let inputEl: HTMLInputElement;
    new Setting(parentEl)
      .setName(name)
      .setDesc(description)
      .addText((text) => {
        inputEl = text.inputEl;
        text.setValue(value);
        inputEl.addEventListener("change", async () => {
          text.setValue(await changeSetting(text.getValue().trim()));
          await this.plugin.saveSettingsAndRestartSync();
        });
      });
    return inputEl!;
  }

  private showStatus(): void {
    const { title, detail, connectedServerUrl, canRetry } = this.plugin.statusText;
    const statusSetting = this.statusSetting!;
    statusSetting.clear();
    statusSetting.setName(title).setDesc(detail);
    if (canRetry) {
      statusSetting.addButton((button) => button.setButtonText("Try again").onClick(() => this.plugin.saveSettingsAndRestartSync()));
    }
    this.addressList!.show(connectedServerUrl);
  }
}

export async function readDeviceName(): Promise<string> {
  if (Platform.isDesktopApp) {
    const { hostname } = await import("os");
    return hostname();
  }
  return Platform.isTablet ? "Tablet" : "Phone";
}
