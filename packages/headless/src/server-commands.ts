import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { SERVER_PORT, describeCount, findServerUrlsAmong } from "@sync-notes/protocol";
import { startStoredServer } from "@sync-notes/server/src/stored-server";
import { readTailscaleName } from "@sync-notes/server/src/tailscale";
import { LOGOUT_WARNING, SERVER_SERVICE, keepRunningAfterLogout, readServiceState, refuseWithoutSystemd, restartService, turnOffService, turnOnService } from "./background-service";
import { CommandError } from "./command-error";
import { restartFolders } from "./folder-commands";
import { INSTALL_NAME } from "./install-name";
import { readPage } from "./server-choice";
import type { Terminal } from "./terminal";

const PASSWORD_PATH = join(homedir(), ".config", INSTALL_NAME, "server-password");
const DATA_PATH = join(homedir(), ".local/share", INSTALL_NAME);
// The tests need a free port, because the real server can run on the same computer.
const PORT = Number(process.env.SYNC_NOTES_TEST_PORT ?? SERVER_PORT);
const START_TIMEOUT_MILLIS = 10_000;
const START_CHECK_GAP_MILLIS = 100;
/** Networks that only programs on this computer use. */
const INTERNAL_NETWORK_NAME = /^(docker|br-|veth|virbr|tailscale)/;

export async function runServerCommand(command: string, terminal: Terminal): Promise<void> {
  switch (command) {
    case "on":
      return turnOnServer(terminal);
    case "off":
      return turnOffServer(terminal);
    case "status":
      return showServer(terminal);
    case "password":
      return changeServerPassword(terminal);
    default:
      throw new CommandError(`There is no command "server ${command}". Use server on, off, status or password.`);
  }
}

/** Runs until systemd stops it. */
export function runServer(): Promise<never> {
  const password = readServerPassword();
  if (password === null || password === "") {
    throw new CommandError("The server has no password. Choose one:  sync-notes server password");
  }
  startStoredServer(PORT, password, DATA_PATH);
  return new Promise(() => {});
}

/** A running program keeps its old version after an update. */
export async function restartEverything(terminal: Terminal): Promise<void> {
  await refuseWithoutSystemd();
  const isServerOn = (await readServiceState(SERVER_SERVICE)) !== "off";
  if (isServerOn) {
    await restartService(SERVER_SERVICE);
    await waitForServer();
  }
  const folderCount = await restartFolders(terminal);
  const restartedParts = [...(isServerOn ? ["the server"] : []), ...(folderCount > 0 ? [describeCount(folderCount, "folder")] : [])];
  terminal.print(restartedParts.length === 0 ? "Nothing is on, so nothing restarted." : `✓ Restarted ${restartedParts.join(" and ")}`);
}

async function turnOnServer(terminal: Terminal): Promise<void> {
  await refuseWithoutSystemd();
  if ((await readServiceState(SERVER_SERVICE)) !== "running" && (await isServerAnswering())) {
    throw new CommandError("Another Sync Notes server already runs on this computer.");
  }
  if (readServerPassword() === null) {
    saveServerPassword(await terminal.askPassword("Choose a password"));
  }
  await turnOnService(SERVER_SERVICE);
  const isKeptAfterLogout = await keepRunningAfterLogout();
  await waitForServer();
  await showServer(terminal);
  if (!isKeptAfterLogout) {
    terminal.print();
    terminal.print(LOGOUT_WARNING);
  }
}

async function turnOffServer(terminal: Terminal): Promise<void> {
  await turnOffService(SERVER_SERVICE);
  terminal.print("✓ The server is off. Its notes and password stay.");
}

async function showServer(terminal: Terminal): Promise<void> {
  const serviceState = await readServiceState(SERVER_SERVICE);
  if (serviceState === "off") {
    terminal.print("The server is off. Turn it on:  sync-notes server on");
    return;
  }
  if (serviceState === "notRunning" || !(await isServerAnswering())) {
    throw makeNotRunningError();
  }
  const tailscaleName = await readTailscaleName().catch(() => null);
  terminal.print("✓ The server is on");
  terminal.print();
  terminal.print("Add one of these addresses on your devices:");
  [...listNetworkAddresses(), ...(tailscaleName === null ? [] : [tailscaleName])].forEach((address) => terminal.print(`  ${address}`));
  if (tailscaleName !== null) {
    terminal.print();
    terminal.print(`On a phone with Tailscale, open:  http://${tailscaleName}:${PORT}`);
  }
}

async function changeServerPassword(terminal: Terminal): Promise<void> {
  await refuseWithoutSystemd();
  saveServerPassword(await terminal.askPassword("New password"));
  if ((await readServiceState(SERVER_SERVICE)) !== "off") {
    await restartService(SERVER_SERVICE);
    await waitForServer();
  }
  terminal.print("✓ The password is changed. Enter it on each of your devices.");
}

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MILLIS;
  while (!(await isServerAnswering())) {
    if (Date.now() > deadline) {
      throw makeNotRunningError();
    }
    await Bun.sleep(START_CHECK_GAP_MILLIS);
  }
}

async function isServerAnswering(): Promise<boolean> {
  const serverUrls = await findServerUrlsAmong([`localhost:${PORT}`], readPage);
  return serverUrls.length > 0;
}

function makeNotRunningError(): CommandError {
  return new CommandError(`The server does not run. See why:  journalctl --user -u ${SERVER_SERVICE.name}`);
}

function listNetworkAddresses(): string[] {
  return Object.entries(networkInterfaces())
    .filter(([networkName]) => !INTERNAL_NETWORK_NAME.test(networkName))
    .flatMap(([, addresses]) => addresses ?? [])
    .filter(({ family, internal }) => family === "IPv4" && !internal)
    .map(({ address }) => address);
}

function readServerPassword(): string | null {
  try {
    return readFileSync(PASSWORD_PATH, "utf8");
  } catch {
    return null;
  }
}

/** Only this user can read the file. */
function saveServerPassword(password: string): void {
  mkdirSync(join(PASSWORD_PATH, ".."), { recursive: true });
  writeFileSync(PASSWORD_PATH, password, { mode: 0o600 });
  chmodSync(PASSWORD_PATH, 0o600);
}
