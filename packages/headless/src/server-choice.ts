import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { type DeviceCredentials, RELAY_ANSWER, RELAY_CHECK_PATH, RELAY_PORT, toVaultId } from "@obsidian-collab/protocol";
import { checkServer, describeServerAddress, readServerAddress } from "@obsidian-collab/plugin/src/server-address";
import { ServerFileIds } from "@obsidian-collab/plugin/src/server-file-ids";
import { listOwnDeviceHosts } from "@obsidian-collab/plugin/src/tailscale-devices";
import { CommandError } from "./command-error";
import { LocalFolder } from "./local-folder";
import { SyncedFileStore } from "./synced-file-store";
import { type SyncedFolder, toDatabasePath, toFolderId } from "./synced-folder";
import type { Terminal } from "./terminal";

const SEARCH_TIMEOUT_MILLIS = 3000;
const READ_TIMEOUT_MILLIS = 15_000;

export type ServerChoice =
  /** `connectedUrl` is the first address that answers. */
  | { kind: "accepted"; serverKey: string; connectedUrl: string }
  | { kind: "wrongPassword" }
  /** Only addresses that were in use before, and none of them answers now. */
  | { kind: "noAnswer" }
  | { kind: "badAddress"; problem: string };

/** What the sync does with the folder when it meets the server the next time. */
export type SyncStart = "continue" | "startAgain";

export type FoundServers = { localUrls: string[]; tailscaleUrls: string[] };

/** Looks on this computer and on the other Tailscale devices of the same account. */
export async function findServers(): Promise<FoundServers> {
  const tailscaleHosts = await listOwnDeviceHosts(() => Bun.$`tailscale status --json`.quiet().json()).catch(() => []);
  const [localUrls, tailscaleUrls] = await Promise.all([findRelayUrls([`localhost:${RELAY_PORT}`]), findRelayUrls(tailscaleHosts)]);
  return { localUrls, tailscaleUrls };
}

/** Reads "192.168.1.20 raspberrypi". A short name of a found server becomes its full Tailscale name. */
export function readServerAddresses(addressText: string, foundServerUrls: string[]): string[] {
  const addresses = addressText.split(/[\s,]+/).filter((address) => address !== "");
  if (addresses.length === 0) {
    throw new CommandError("Enter at least one address, such as 192.168.1.20.");
  }
  const serverUrls = addresses.map((address) => {
    const foundServerUrl = foundServerUrls.find((serverUrl) => describeServerAddress(serverUrl) === address);
    const serverUrl = foundServerUrl ?? readServerAddress(address);
    if (serverUrl === null) {
      throw new CommandError(`${address} is not an address. Enter one such as 192.168.1.20.`);
    }
    return serverUrl;
  });
  return [...new Set(serverUrls)];
}

/** An address that was in use before may be out of reach now, for example away from home. A new one must answer. */
export async function checkServerUrls(serverUrls: string[], knownServerUrls: string[], vaultName: string, password: string): Promise<ServerChoice> {
  const credentials: DeviceCredentials = { vaultName, password, serverKey: null };
  const checks = await Promise.all(serverUrls.map(async (serverUrl) => ({ serverUrl, result: await checkServer(serverUrl, credentials) })));
  const unansweredCheck = checks.find(({ serverUrl, result }) => result.kind === "noAnswer" && !knownServerUrls.includes(serverUrl));
  if (unansweredCheck !== undefined) {
    return { kind: "badAddress", problem: `No server answers at ${describeServerAddress(unansweredCheck.serverUrl)}.` };
  }
  const answeredChecks = checks.filter(({ result }) => result.kind !== "noAnswer");
  const [firstCheck] = answeredChecks;
  if (firstCheck === undefined) {
    return { kind: "noAnswer" };
  }
  if (answeredChecks.every(({ result }) => result.kind === "wrongPassword")) {
    return { kind: "wrongPassword" };
  }
  const { serverUrl: connectedUrl, result: firstResult } = firstCheck;
  const otherServerCheck = answeredChecks.find(
    ({ result }) => firstResult.kind !== "accepted" || result.kind !== "accepted" || result.serverKey !== firstResult.serverKey,
  );
  if (firstResult.kind !== "accepted" || otherServerCheck !== undefined) {
    const addresses = answeredChecks.map(({ serverUrl }) => describeServerAddress(serverUrl)).join(" and ");
    return { kind: "badAddress", problem: `${addresses} lead to different servers. Use only addresses of one server.` };
  }
  return { kind: "accepted", serverKey: firstResult.serverKey, connectedUrl };
}

/**
 * Compares the notes of the server with those of the folder. Asks before it mixes two sets of notes,
 * because a wrong vault name would send all notes into another vault. Returns null when the person says no.
 */
export async function chooseSyncStart(syncedFolder: SyncedFolder, previousFolder: SyncedFolder | null, terminal: Terminal): Promise<SyncStart | null> {
  const isSameVault = previousFolder !== null && toVaultId(previousFolder.vaultName) === toVaultId(syncedFolder.vaultName);
  if (isSameVault && previousFolder.serverKey === syncedFolder.serverKey) {
    return "continue";
  }
  const serverFileIds = await readServerFileIds(syncedFolder);
  const syncedFileIds = isSameVault ? listSyncedFileIds(syncedFolder.folderPath) : [];
  const isServerKnown = serverFileIds.size === 0 || syncedFileIds.some((fileId) => serverFileIds.has(fileId));
  if (isSameVault && isServerKnown) {
    return "continue";
  }
  const localFileCount = new LocalFolder(syncedFolder.folderPath).listFiles().size;
  if (serverFileIds.size === 0 || localFileCount === 0) {
    return "startAgain";
  }
  terminal.print();
  terminal.print(`The server already has ${countFiles(serverFileIds.size)} for "${syncedFolder.vaultName}", and this folder has ${countFiles(localFileCount)}.`);
  terminal.print("When you combine them, a file that differs is kept twice.");
  return (await terminal.confirm("Combine them?")) ? "startAgain" : null;
}

async function readServerFileIds({ serverUrls, vaultName, password, serverKey }: SyncedFolder): Promise<Set<string>> {
  const serverFileIds = new ServerFileIds(serverUrls, { vaultName, password, serverKey }, () => {});
  const timeout = Bun.sleep(READ_TIMEOUT_MILLIS).then(() => null);
  const fileIds = await Promise.race([serverFileIds.read(), timeout]);
  if (fileIds === null) {
    serverFileIds.stop();
    throw new CommandError("The server stopped answering. Nothing changed. Try again.");
  }
  return fileIds;
}

function listSyncedFileIds(folderPath: string): string[] {
  const databasePath = toDatabasePath(toFolderId(folderPath));
  if (!existsSync(databasePath)) {
    return [];
  }
  const database = new Database(databasePath);
  const fileIds = new SyncedFileStore(database).listSyncedFiles().map(({ fileId }) => fileId);
  database.close();
  return fileIds;
}

async function findRelayUrls(hosts: string[]): Promise<string[]> {
  const areRelays = await Promise.all(hosts.map(isRelay));
  return hosts.filter((_host, index) => areRelays[index]).map((host) => `ws://${host}`);
}

async function isRelay(host: string): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}${RELAY_CHECK_PATH}`, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MILLIS) });
    return (await response.text()) === RELAY_ANSWER;
  } catch {
    return false;
  }
}

function countFiles(fileCount: number): string {
  return fileCount === 1 ? "1 file" : `${fileCount} files`;
}
