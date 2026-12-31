import { describeCount } from "@sync-notes/protocol";
import { describeConnectionFailure } from "./connection-failure";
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

/** Returns null when nothing is missing. */
export function describeMissingSetup(password: string, serverUrls: string[]): StatusText | null {
  const hasAddress = serverUrls.length > 0;
  if (password !== "" && hasAddress) {
    return null;
  }
  const missingAddress = password === "" ? "Enter the password and add an address." : "Add an address.";
  return describeProblem(hasAddress ? "Enter the password." : missingAddress);
}

export function describeSyncStatus(status: SyncStatus, vaultName: string): StatusText {
  switch (status.kind) {
    case "connecting":
      return { title: "Connecting", detail: describeServerAddress(status.serverUrl), connectedServerUrl: null, canRetry: false };
    case "syncing":
      return describeConnection("Syncing", `${status.syncedNoteCount} of ${describeCount(status.noteCount, "note")} synced`, status.serverUrl);
    case "transferringAttachments":
      return describeConnection("Syncing", `${describeCount(status.leftAttachmentCount, "attachment")} left`, status.serverUrl);
    case "filesFailed":
      return describeConnection("Connected", `${describeCount(status.failedFileCount, "file")} did not sync. The next connection tries again.`, status.serverUrl);
    case "synced":
      return describeConnection("Connected", `${describeCount(status.noteCount, "note")} synced`, status.serverUrl);
    case "offline":
      return describeFailure(describeConnectionFailure(status.kind));
    case "wrongPassword":
      return describeProblem(describeConnectionFailure(status.kind));
    case "differentServer":
      return describeFailure(describeConnectionFailure(status.kind));
    case "stopped":
      return describeFailure("The sync stopped.");
    case "joinRefused":
      return describeFailure(`The server already has notes for "${vaultName}", so this vault must be empty first.`);
  }
}

function describeConnection(title: string, detail: string, connectedServerUrl: string): StatusText {
  return { title, detail, connectedServerUrl, canRetry: false };
}

/** For a problem that the person solves in the settings, which starts a new try. */
function describeProblem(detail: string): StatusText {
  return { title: "Not connected", detail, connectedServerUrl: null, canRetry: false };
}

function describeFailure(detail: string): StatusText {
  return { ...describeProblem(detail), canRetry: true };
}
