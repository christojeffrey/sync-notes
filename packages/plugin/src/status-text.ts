import type { SyncStatus } from "./folder-sync";
import { describeServerAddress } from "./server-address";

export type StatusText = {
  title: string;
  detail: string;
  /** Null while no server is connected. */
  connectedServerUrl: string | null;
  /** True when a new try can help, for example after the person turned Tailscale on. */
  canRetry: boolean;
};

export const NOT_SET_UP: StatusText = { title: "Not connected", detail: "Add an address to start.", connectedServerUrl: null, canRetry: false };

export function describeSyncStatus(status: SyncStatus, vaultName: string): StatusText {
  switch (status.kind) {
    case "connecting":
      return { title: "Connecting", detail: describeServerAddress(status.serverUrl), connectedServerUrl: null, canRetry: false };
    case "syncing":
      return describeConnection("Syncing", `${status.syncedNoteCount} of ${status.noteCount} notes synced`, status.serverUrl);
    case "transferringAttachments":
      return describeConnection("Syncing", `${status.leftAttachmentCount} attachments left`, status.serverUrl);
    case "filesFailed":
      return describeConnection("Connected", `${status.failedFileCount} files did not sync. They are tried again at the next connection.`, status.serverUrl);
    case "synced":
      return describeConnection("Connected", `${status.noteCount} notes synced`, status.serverUrl);
    case "offline":
      return describeFailure("No server answers. Check that the server and Tailscale are on.");
    case "wrongPassword":
      return describeFailure("The password is wrong. Remove the address and add it again.");
    case "passwordNeeded":
      return describeFailure("The server needs a password. Turn Tailscale on, or remove the address and add it again.");
    case "differentServer":
      return describeFailure("The address leads to another server than the one that has your notes.");
    case "stopped":
      return describeFailure("The sync stopped.");
    case "joinRefused":
      return describeFailure(`The server already has notes for "${vaultName}", so this vault must be empty first.`);
  }
}

function describeConnection(title: string, detail: string, connectedServerUrl: string): StatusText {
  return { title, detail, connectedServerUrl, canRetry: false };
}

function describeFailure(detail: string): StatusText {
  return { title: "Not connected", detail, connectedServerUrl: null, canRetry: true };
}
