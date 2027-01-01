import { homedir } from "node:os";
import { describeConnectionFailure, describeCount } from "@sync-notes/protocol";
import { type ServiceState, readServiceState, toFolderService } from "./background-service";
import { type ServiceStatus, readServiceStatus } from "./service-status";
import { type SyncedFolder, listSyncedFolders, toFolderId } from "./synced-folder";

const LONGEST_PROBLEM_LIST = 5;

type StatusLine = {
  title: string;
  noteText: string;
  /** What is wrong, one entry for each problem. */
  problems: string[];
};

export async function describeAllFolders(): Promise<string> {
  const syncedFolders = listSyncedFolders();
  if (syncedFolders.length === 0) {
    return "No folder syncs yet. To start, go to the folder with your notes and run:  sync-notes setup";
  }
  const statusLines = await Promise.all(syncedFolders.map(readStatusLine));
  const table = alignColumns(
    syncedFolders.map(({ vaultName, folderPath }, index) => [vaultName, statusLines[index]!.title, statusLines[index]!.noteText, shortenPath(folderPath)]),
  );
  const details = syncedFolders.flatMap((syncedFolder, index) => describeDetails(syncedFolder, statusLines[index]!));
  return [table, ...details].join("\n\n");
}

/** The problems of one folder, or none when it syncs. */
export async function listFolderProblems(syncedFolder: SyncedFolder): Promise<string[]> {
  const { problems } = await readStatusLine(syncedFolder);
  return problems;
}

export function shortenPath(path: string): string {
  return path === homedir() || path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path;
}

/** The path as a person can paste it into a shell. */
export function quotePath(path: string): string {
  const shortPath = shortenPath(path);
  return /^[\w./~-]+$/.test(shortPath) ? shortPath : `'${path.replaceAll("'", `'\\''`)}'`;
}

async function readStatusLine(syncedFolder: SyncedFolder): Promise<StatusLine> {
  const folderId = toFolderId(syncedFolder.folderPath);
  const serviceState = await readServiceState(toFolderService(folderId));
  return describeService(serviceState, readServiceStatus(folderId), folderId);
}

function describeService(serviceState: ServiceState, serviceStatus: ServiceStatus | null, folderId: string): StatusLine {
  if (serviceState === "off") {
    return { title: "Off", noteText: "", problems: [] };
  }
  // The service writes its reason just before it stops, so systemd can still call it running.
  if (serviceStatus?.kind === "stopped") {
    return { title: "Not connected", noteText: "", problems: [serviceStatus.reason] };
  }
  if (serviceState === "notRunning") {
    const reason = `The sync stopped. See why:  journalctl --user -u ${toFolderService(folderId).name}`;
    return { title: "Not connected", noteText: "", problems: [reason] };
  }
  switch (serviceStatus?.kind) {
    case undefined:
    case "connecting":
      return { title: "Connecting", noteText: "", problems: [] };
    case "syncing":
      return { title: "Syncing", noteText: `${serviceStatus.receivedNoteCount} of ${serviceStatus.noteCount} notes`, problems: [] };
    case "synced":
      return { title: "Connected", noteText: describeCount(serviceStatus.noteCount, "note"), problems: serviceStatus.problems };
    default:
      return { title: "Not connected", noteText: "", problems: [describeConnectionFailure(serviceStatus!.kind)] };
  }
}

function describeDetails({ vaultName, folderPath }: SyncedFolder, { title, problems }: StatusLine): string[] {
  if (title === "Off") {
    return [`Turn on ${vaultName}:  cd ${quotePath(folderPath)} && sync-notes on`];
  }
  if (problems.length === 0) {
    return [];
  }
  const hiddenProblemCount = problems.length - LONGEST_PROBLEM_LIST;
  const shownProblems = problems.slice(0, LONGEST_PROBLEM_LIST).map((problem) => `  ${problem}`);
  const hiddenProblems = hiddenProblemCount > 0 ? [`  and ${hiddenProblemCount} more`] : [];
  return [[`${vaultName}:`, ...shownProblems, ...hiddenProblems].join("\n")];
}

function alignColumns(rows: string[][]): string {
  const columnWidths = rows[0]!.map((_cell, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(columnWidths[column]!)).join("   ").trimEnd()).join("\n");
}
