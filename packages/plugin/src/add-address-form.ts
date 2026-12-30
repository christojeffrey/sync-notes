import { Platform, Setting, type TextComponent } from "obsidian";
import type SyncNotesPlugin from "./main";
import { findRelayUrls } from "./relay-finder";
import { type ServerCheckResult, checkServer, describeServerAddress, readServerAddress } from "./server-address";
import { PASSWORD_ID } from "./settings";

/** Asks for an address, and for the password only when the server at that address needs it. */
export class AddAddressForm {
  private password = "";
  private isPasswordAsked = false;
  private isChecking = false;
  private problem = "";
  private formEl: HTMLElement | null = null;
  /** The servers on Tailscale, or null while the search runs. */
  private foundServerUrls: string[] | null = null;

  constructor(
    private readonly plugin: SyncNotesPlugin,
    public address: string,
    private readonly close: () => void,
  ) {}

  show(formEl: HTMLElement): void {
    this.formEl = formEl;
    formEl.empty();
    const addressSetting = new Setting(formEl).setName("Address");
    let addressText: TextComponent;
    addressSetting.addText((text) => {
      addressText = text;
      text.setPlaceholder("192.168.1.20…").setValue(this.address).onChange((address) => (this.address = address));
    });
    this.showSuggestions(formEl.createDiv(), (address) => {
      this.address = address;
      addressText.setValue(address);
    });
    if (this.isPasswordAsked) {
      new Setting(formEl)
        .setName("Password")
        .setDesc("The SYNC_PASSWORD of your server.")
        .addText((text) => {
          text.inputEl.type = "password";
          text.setValue(this.password).onChange((password) => (this.password = password));
        });
    }
    new Setting(formEl)
      .setDesc(this.problem)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) =>
        button.setButtonText(this.isChecking ? "Checking…" : "Add").setCta().setDisabled(this.isChecking).onClick(() => this.addAddress()),
      );
  }

  /** Obsidian on a phone cannot ask Tailscale for the devices. */
  private showSuggestions(suggestionsEl: HTMLElement, fillIn: (address: string) => void): void {
    if (!Platform.isDesktopApp) {
      return;
    }
    if (this.foundServerUrls === null) {
      void this.findServers().then(() => {
        if (suggestionsEl.isConnected) {
          this.showSuggestions(suggestionsEl, fillIn);
        }
      });
      return;
    }
    const newServerUrls = this.foundServerUrls.filter((serverUrl) => !this.plugin.settings.serverUrls.includes(serverUrl));
    if (newServerUrls.length === 0) {
      return;
    }
    const suggestionsSetting = new Setting(suggestionsEl).setDesc("From Tailscale");
    newServerUrls.forEach((serverUrl) => {
      const address = describeServerAddress(serverUrl);
      suggestionsSetting.addButton((button) => button.setButtonText(address).onClick(() => fillIn(new URL(serverUrl).hostname)));
    });
  }

  private async findServers(): Promise<void> {
    this.foundServerUrls = await findRelayUrls().catch(() => []);
  }

  private async addAddress(): Promise<void> {
    const { settings } = this.plugin;
    const serverUrl = readServerAddress(this.address);
    if (serverUrl === null) {
      this.showProblem("Enter an address, such as 192.168.1.20.");
      return;
    }
    if (settings.serverUrls.includes(serverUrl)) {
      this.showProblem("This address is already in the list.");
      return;
    }
    this.isChecking = true;
    this.showProblem("");
    const { secretStorage } = this.plugin.app;
    const password = this.password === "" ? (secretStorage.getSecret(PASSWORD_ID) ?? "") : this.password;
    const result = await checkServer(serverUrl, { vaultName: settings.vaultName, password, serverKey: settings.serverKey });
    this.isChecking = false;
    if (this.plugin.settingTab.addAddressForm !== this) {
      // The person clicked Cancel, opened another form, or closed the settings.
      return;
    }
    if (result.kind !== "accepted") {
      this.isPasswordAsked ||= result.kind === "passwordNeeded" || result.kind === "wrongPassword";
      this.showProblem(describeProblem(result.kind));
      return;
    }
    if (this.password !== "") {
      secretStorage.setSecret(PASSWORD_ID, this.password);
    }
    settings.serverUrls = [...settings.serverUrls, serverUrl];
    settings.serverKey = result.serverKey;
    this.close();
    await this.plugin.saveSettingsAndRestartSync();
  }

  private showProblem(problem: string): void {
    this.problem = problem;
    this.show(this.formEl!);
  }
}

function describeProblem(kind: Exclude<ServerCheckResult["kind"], "accepted">): string {
  switch (kind) {
    case "passwordNeeded":
      return "This server needs a password.";
    case "wrongPassword":
      return "The password is wrong.";
    case "differentServer":
      return "This is not the server that has your notes.";
    case "noAnswer":
      return "No server answers at this address.";
  }
}
