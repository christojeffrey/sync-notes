import { Setting } from "obsidian";
import { describeServerAddress } from "@sync-notes/protocol";
import type SyncNotesPlugin from "./main";

/** The server addresses as rows that a person drags into order. */
export class AddressList {
  private isDragging = false;

  constructor(
    private readonly listEl: HTMLElement,
    private readonly plugin: SyncNotesPlugin,
  ) {}

  show(connectedServerUrl: string | null): void {
    if (this.isDragging) {
      return;
    }
    const focusedRowEl = this.listEl.ownerDocument.activeElement?.closest<HTMLElement>("[data-server-url]");
    this.listEl.empty();
    this.plugin.settings.serverUrls.forEach((serverUrl) => this.addRow(serverUrl, serverUrl === connectedServerUrl));
    // The rows are new elements, and the arrow keys must go on to move the same address.
    const movedRowEl = Array.from(this.listEl.children).find((rowEl) => (rowEl as HTMLElement).dataset.serverUrl === focusedRowEl?.dataset.serverUrl);
    movedRowEl?.querySelector<HTMLElement>("[tabindex]")?.focus();
  }

  private addRow(serverUrl: string, isConnected: boolean): void {
    const address = describeServerAddress(serverUrl);
    const row = new Setting(this.listEl).setName(address);
    row.settingEl.dataset.serverUrl = serverUrl;
    row.addExtraButton((handle) => {
      handle.setIcon("grip-vertical").setTooltip("Drag to reorder, or use the arrow keys");
      // A touch on the handle must drag the row and not scroll the settings.
      handle.extraSettingsEl.setCssStyles({ cursor: "grab", touchAction: "none" });
      row.settingEl.prepend(handle.extraSettingsEl);
      this.makeDraggable(row.settingEl, handle.extraSettingsEl);
    });
    if (isConnected) {
      row.controlEl.createSpan({ text: "Connected" }).setCssStyles({ color: "var(--text-success)" });
    }
    row.addExtraButton((button) => button.setIcon("x").setTooltip(`Remove ${address}`).onClick(() => this.removeAddress(serverUrl)));
  }

  private makeDraggable(rowEl: HTMLElement, handleEl: HTMLElement): void {
    handleEl.tabIndex = 0;
    handleEl.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      this.isDragging = true;
      handleEl.setPointerCapture(event.pointerId);
    });
    handleEl.addEventListener("pointermove", ({ clientY }) => {
      if (this.isDragging) {
        moveRowTo(rowEl, clientY);
      }
    });
    const endDrag = () => {
      this.isDragging = false;
      void this.saveOrder();
    };
    handleEl.addEventListener("pointerup", endDrag);
    handleEl.addEventListener("pointercancel", endDrag);
    handleEl.addEventListener("keydown", (event) => {
      if (event.key === "ArrowUp") {
        rowEl.previousElementSibling?.before(rowEl);
      } else if (event.key === "ArrowDown") {
        rowEl.nextElementSibling?.after(rowEl);
      } else {
        return;
      }
      event.preventDefault();
      // A moved element loses the focus.
      handleEl.focus();
      void this.saveOrder();
    });
  }

  private async saveOrder(): Promise<void> {
    const { settings } = this.plugin;
    const rowEls = Array.from(this.listEl.children) as HTMLElement[];
    const serverUrls = rowEls.map((rowEl) => rowEl.dataset.serverUrl!);
    if (serverUrls.join() !== settings.serverUrls.join()) {
      settings.serverUrls = serverUrls;
      await this.plugin.saveSettingsAndRestartSync();
    }
  }

  private async removeAddress(serverUrl: string): Promise<void> {
    const { settings } = this.plugin;
    settings.serverUrls = settings.serverUrls.filter((otherUrl) => otherUrl !== serverUrl);
    if (settings.serverUrls.length === 0) {
      // Without an address the person can move to another server.
      settings.serverKey = null;
    }
    await this.plugin.saveSettingsAndRestartSync();
  }
}

function moveRowTo(rowEl: HTMLElement, clientY: number): void {
  const { previousElementSibling: rowAbove, nextElementSibling: rowBelow } = rowEl;
  if (rowAbove !== null && clientY < findMiddle(rowAbove)) {
    rowAbove.before(rowEl);
  } else if (rowBelow !== null && clientY > findMiddle(rowBelow)) {
    rowBelow.after(rowEl);
  }
}

function findMiddle(element: Element): number {
  const { top, height } = element.getBoundingClientRect();
  return top + height / 2;
}
