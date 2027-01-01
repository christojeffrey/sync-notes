import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { describeServerAddress } from "@sync-notes/protocol";
import {
  LOGOUT_WARNING,
  keepRunningAfterLogout,
  readServiceState,
  refuseWithoutSystemd,
  removeServiceFile,
  restartService,
  stopService,
  toFolderService,
  turnOffService,
  turnOnService,
} from "./background-service";
import { CommandError } from "./command-error";
import { type FoundServers, type ServerChoice, checkServerUrls, chooseSyncStart, findServers, readServerAddresses } from "./server-choice";
import { clearServiceStatus, readServiceStatus } from "./service-status";
import { listFolderProblems, quotePath, shortenPath } from "./status-command";
import { type SyncedFolder, forgetSyncState, isInside, listSyncedFolders, removeSyncedFolder, saveSyncedFolder, toFolderId } from "./synced-folder";
import { LABEL_WIDTH, type Terminal } from "./terminal";

const CONNECT_TIMEOUT_MILLIS = 15_000;
const CONNECT_CHECK_GAP_MILLIS = 100;

type Connection = { serverUrls: string[]; password: string; serverKey: string; connectedUrl: string };

export async function setUpFolder(path: string, terminal: Terminal): Promise<void> {
  const folderPath = realpathSync(path);
  refuseUnsuitableFolder(folderPath);
  await refuseWithoutSystemd();
  const serverSearch = findServers();
  const folderName = basename(folderPath);
  const vaultName = (await terminal.ask(`Vault name (${folderName})`)) || folderName;
  const connection = await askConnection(vaultName, serverSearch, terminal);
  const { serverUrls, password, serverKey, connectedUrl } = connection;
  const syncedFolder: SyncedFolder = { folderPath, vaultName, password, serverUrls, serverKey, isDownloadOnly: false };
  if ((await chooseSyncStart(syncedFolder, null, terminal)) === null) {
    throw new CommandError("Nothing changed. To use another vault name, run sync-notes setup again.");
  }
  forgetSyncState(folderPath);
  saveSyncedFolder(syncedFolder);
  terminal.print();
  terminal.print(`✓ Connected through ${describeServerAddress(connectedUrl)}`);
  await startSync(syncedFolder, terminal);
  terminal.print();
  terminal.print("See how it is doing:  sync-notes status");
}

export async function turnOnFolder(path: string, terminal: Terminal): Promise<void> {
  await startSync(findSyncedFolder(path), terminal);
}

export async function turnOffFolder(path: string, terminal: Terminal): Promise<void> {
  const { folderPath, vaultName } = findSyncedFolder(path);
  await turnOffService(toFolderService(toFolderId(folderPath)));
  terminal.print(`✓ ${vaultName} is off. Your notes and settings stay.`);
  terminal.print();
  terminal.print("Turn it on again:  sync-notes on");
}

export async function forgetFolder(path: string, terminal: Terminal): Promise<void> {
  const { folderPath, vaultName } = findSyncedFolder(path);
  await turnOffService(toFolderService(toFolderId(folderPath)));
  removeSyncedFolder(folderPath);
  if (listSyncedFolders().length === 0) {
    await removeServiceFile(toFolderService(toFolderId(folderPath)));
  }
  terminal.print(`✓ ${shortenPath(folderPath)} does not sync with ${vaultName} any more. Your notes stay here and on the server.`);
}

export function describeSettings(path: string): string {
  const { folderPath, vaultName, serverUrls, isDownloadOnly } = findSyncedFolder(path);
  return `Settings of ${shortenPath(folderPath)}

  vault-name      ${vaultName}
  addresses       ${serverUrls.map(describeServerAddress).join(" ")}
  password        ••••••••
  download-only   ${isDownloadOnly ? "on" : "off"}

Change one:  sync-notes set vault-name Personal`;
}

export async function changeSetting(path: string, setting: string, values: string[], terminal: Terminal): Promise<void> {
  const syncedFolder = findSyncedFolder(path);
  const value = values.join(" ").trim();
  switch (setting) {
    case "vault-name":
      requireValue(value, "sync-notes set vault-name Personal");
      await saveChange(syncedFolder, { ...syncedFolder, vaultName: value }, terminal);
      terminal.print(`✓ The vault name is now ${value}`);
      break;
    case "addresses": {
      requireValue(value, "sync-notes set addresses 192.168.1.20 raspberrypi");
      const { tailscaleUrls } = await findServers();
      const serverUrls = readServerAddresses(value, [...syncedFolder.serverUrls, ...tailscaleUrls]);
      await saveChange(syncedFolder, { ...syncedFolder, serverUrls }, terminal);
      terminal.print(`✓ The addresses are now ${serverUrls.map(describeServerAddress).join(", then ")}`);
      break;
    }
    case "password":
      if (value !== "") {
        throw new CommandError("Run sync-notes set password without the password, and enter it when it asks. Your shell remembers what you type in a command.");
      }
      await saveChange(syncedFolder, { ...syncedFolder, password: await terminal.askPassword("Password") }, terminal);
      terminal.print("✓ The password is changed");
      break;
    case "download-only":
      if (value !== "on" && value !== "off") {
        throw new CommandError("Run sync-notes set download-only on, or off.");
      }
      await saveChange(syncedFolder, { ...syncedFolder, isDownloadOnly: value === "on" }, terminal);
      terminal.print(value === "on" ? "✓ This folder now gets changes and sends none" : "✓ This folder now gets and sends changes");
      break;
    default:
      throw new CommandError(`There is no setting "${setting}". The settings are vault-name, addresses, password and download-only.`);
  }
  await reportProblems(syncedFolder.folderPath, terminal);
}

/** Checks the change with the server first, so a wrong value leaves the sync as it is. */
async function saveChange(previousFolder: SyncedFolder, changedFolder: SyncedFolder, terminal: Terminal): Promise<void> {
  const { folderPath } = previousFolder;
  const checkedFolder = await checkChange(previousFolder, changedFolder);
  const syncStart = await chooseSyncStart(checkedFolder, previousFolder, terminal);
  if (syncStart === null) {
    throw new CommandError("Nothing changed.");
  }
  const folderId = toFolderId(folderPath);
  const isOn = (await readServiceState(toFolderService(folderId))) !== "off";
  if (isOn) {
    await stopService(toFolderService(folderId));
  }
  if (syncStart === "startAgain") {
    forgetSyncState(folderPath);
  }
  saveSyncedFolder(checkedFolder);
  if (isOn) {
    await startService(folderId);
  }
}

async function checkChange(previousFolder: SyncedFolder, changedFolder: SyncedFolder): Promise<SyncedFolder> {
  if (changedFolder.isDownloadOnly !== previousFolder.isDownloadOnly) {
    return changedFolder;
  }
  const { serverUrls, vaultName, password } = changedFolder;
  const serverChoice = await checkServerUrls(serverUrls, previousFolder.serverUrls, vaultName, password);
  if (serverChoice.kind === "accepted") {
    return { ...changedFolder, serverKey: serverChoice.serverKey };
  }
  const isOnlyAddressChange = vaultName === previousFolder.vaultName && password === previousFolder.password;
  if (serverChoice.kind === "noAnswer" && isOnlyAddressChange) {
    return changedFolder;
  }
  throw new CommandError(`${describeRefusal(serverChoice)} Nothing changed.`);
}

async function askConnection(vaultName: string, serverSearch: Promise<FoundServers>, terminal: Terminal): Promise<Connection> {
  let password = await terminal.askPassword("Password");
  const { localUrls, tailscaleUrls } = await serverSearch;
  printFoundServers("Found on this computer:", localUrls, terminal);
  printFoundServers("Found on Tailscale:", tailscaleUrls, terminal);
  let serverUrls = await askServerUrls(tailscaleUrls, terminal);
  for (;;) {
    const serverChoice = await checkServerUrls(serverUrls, [], vaultName, password);
    if (serverChoice.kind === "accepted") {
      const { serverKey, connectedUrl } = serverChoice;
      return { serverUrls, password, serverKey, connectedUrl };
    }
    terminal.print(describeRefusal(serverChoice));
    if (serverChoice.kind === "wrongPassword") {
      password = await terminal.askPassword("Password");
    } else {
      serverUrls = await askServerUrls(tailscaleUrls, terminal);
    }
  }
}

function printFoundServers(label: string, serverUrls: string[], terminal: Terminal): void {
  if (serverUrls.length > 0) {
    terminal.print(`${label.padEnd(LABEL_WIDTH)}${serverUrls.map(describeServerAddress).join(" ")}`);
  }
}

async function askServerUrls(foundServerUrls: string[], terminal: Terminal): Promise<string[]> {
  for (;;) {
    const addressText = await terminal.ask("Server addresses, first choice first");
    try {
      return readServerAddresses(addressText, foundServerUrls);
    } catch (error) {
      if (!(error instanceof CommandError)) {
        throw error;
      }
      terminal.print(error.message);
    }
  }
}

function describeRefusal(serverChoice: Exclude<ServerChoice, { kind: "accepted" }>): string {
  switch (serverChoice.kind) {
    case "wrongPassword":
      return "The password is wrong.";
    case "noAnswer":
      return "No server answers.";
    case "badAddress":
      return serverChoice.problem;
  }
}

/** Restarts each folder that syncs now. Returns how many that are. */
export async function restartFolders(terminal: Terminal): Promise<number> {
  let restartedCount = 0;
  for (const { folderPath } of listSyncedFolders()) {
    const folderId = toFolderId(folderPath);
    if ((await readServiceState(toFolderService(folderId))) !== "off") {
      clearServiceStatus(folderId);
      await restartService(toFolderService(folderId));
      await reportProblems(folderPath, terminal);
      restartedCount += 1;
    }
  }
  return restartedCount;
}

async function startService(folderId: string): Promise<void> {
  clearServiceStatus(folderId);
  await turnOnService(toFolderService(folderId));
}

async function startSync(syncedFolder: SyncedFolder, terminal: Terminal): Promise<void> {
  const { folderPath, vaultName } = syncedFolder;
  await startService(toFolderId(folderPath));
  const isKeptAfterLogout = await keepRunningAfterLogout();
  const hasProblems = await reportProblems(folderPath, terminal);
  if (!hasProblems) {
    terminal.print(`✓ ${vaultName} syncs now${isKeptAfterLogout ? ", and after every restart" : ""}`);
  }
  if (!isKeptAfterLogout) {
    terminal.print();
    terminal.print(LOGOUT_WARNING);
  }
}

/** Waits for the first result of the service. Returns true when it is a problem. */
async function reportProblems(folderPath: string, terminal: Terminal): Promise<boolean> {
  const syncedFolder = findSyncedFolder(folderPath);
  const folderId = toFolderId(folderPath);
  const deadline = Date.now() + CONNECT_TIMEOUT_MILLIS;
  while (Date.now() < deadline && (await readServiceState(toFolderService(folderId))) === "running" && ["connecting", undefined].includes(readServiceStatus(folderId)?.kind)) {
    await Bun.sleep(CONNECT_CHECK_GAP_MILLIS);
  }
  const problems = await listFolderProblems(syncedFolder);
  problems.forEach((problem) => terminal.print(problem));
  return problems.length > 0;
}

function refuseUnsuitableFolder(folderPath: string): void {
  if (isInside(homedir(), folderPath)) {
    throw new CommandError("Go to the folder with your notes first, for example:  cd ~/Documents/notes");
  }
  for (const syncedFolder of listSyncedFolders()) {
    if (syncedFolder.folderPath === folderPath) {
      throw new CommandError(`This folder already syncs as ${syncedFolder.vaultName}. See its settings:  sync-notes set`);
    }
    if (isInside(folderPath, syncedFolder.folderPath) || isInside(syncedFolder.folderPath, folderPath)) {
      throw new CommandError(`${shortenPath(syncedFolder.folderPath)} already syncs, and one of the two folders is inside the other.`);
    }
  }
}

/** Also finds the folder from one of its subfolders, and after the folder itself is gone. */
function findSyncedFolder(path: string): SyncedFolder {
  const syncedFolders = listSyncedFolders();
  const absolutePath = resolve(path);
  const realPath = findRealPath(absolutePath);
  const syncedFolder = syncedFolders.find(({ folderPath }) => isInside(realPath, folderPath) || absolutePath === folderPath);
  if (syncedFolder !== undefined) {
    return syncedFolder;
  }
  const [firstFolder] = syncedFolders;
  if (firstFolder === undefined) {
    throw new CommandError("This folder does not sync yet. Set it up:  sync-notes setup");
  }
  throw new CommandError(`This folder does not sync. Go to one that does, for example:  cd ${quotePath(firstFolder.folderPath)}`);
}

function findRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function requireValue(value: string, example: string): void {
  if (value === "") {
    throw new CommandError(`Give the new value, for example:  ${example}`);
  }
}
