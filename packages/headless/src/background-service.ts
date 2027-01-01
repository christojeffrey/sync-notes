import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { CommandError } from "./command-error";
import { INSTALL_NAME, RELEASE_VERSION } from "./install-name";

const UNIT_FOLDER_PATH = join(homedir(), ".config/systemd/user");

/** One program that systemd keeps running. */
export type BackgroundService = {
  name: string;
  unitFileName: string;
  description: string;
  programArguments: string;
};

export const SERVER_SERVICE: BackgroundService = {
  name: `${INSTALL_NAME}-server`,
  unitFileName: `${INSTALL_NAME}-server.service`,
  description: "Sync Notes server",
  programArguments: "run-server",
};

export const LOGOUT_WARNING = "It stops when you log out. To keep it on, and start it after every restart, run:  sudo loginctl enable-linger $USER";

export type ServiceState = "off" | "running" | "notRunning";

export async function refuseWithoutSystemd(): Promise<void> {
  const { exitCode } = await runProgram("systemctl", ["--user", "show-environment"]);
  if (exitCode !== 0) {
    throw new CommandError("Sync Notes runs in the background with systemd, which does not run for this user.");
  }
}

/** Also starts the service again after each restart of the computer. */
export async function turnOnService(service: BackgroundService): Promise<void> {
  await writeUnit(service);
  await runSystemctl("enable", "--now", service.name);
}

/** A running service keeps the version of the program that it started with. */
export async function restartService(service: BackgroundService): Promise<void> {
  await writeUnit(service);
  await runSystemctl("restart", service.name);
}

export async function turnOffService({ name }: BackgroundService): Promise<void> {
  await runSystemctl("disable", "--now", name);
}

/** The service runs again after a restart of the computer, or with turnOnService. */
export async function stopService({ name }: BackgroundService): Promise<void> {
  await runSystemctl("stop", name);
}

export async function removeServiceFile({ unitFileName }: BackgroundService): Promise<void> {
  rmSync(join(UNIT_FOLDER_PATH, unitFileName), { force: true });
  await runSystemctl("daemon-reload");
}

export async function readServiceState({ name }: BackgroundService): Promise<ServiceState> {
  const output = await runSystemctl("show", name, "--property=ActiveState,UnitFileState");
  if (output.includes("ActiveState=active")) {
    return "running";
  }
  return output.includes("UnitFileState=enabled") ? "notRunning" : "off";
}

/** Without lingering, systemd stops the services of a user who logs out. Returns false when only an administrator can turn it on. */
export async function keepRunningAfterLogout(): Promise<boolean> {
  const { username } = userInfo();
  const { output } = await runProgram("loginctl", ["show-user", username, "--property=Linger"]);
  if (output.includes("Linger=yes")) {
    return true;
  }
  const { exitCode } = await runProgram("loginctl", ["--no-ask-password", "enable-linger", username]);
  return exitCode === 0;
}

export function toFolderService(folderId: string): BackgroundService {
  return {
    name: `${INSTALL_NAME}@${folderId}`,
    unitFileName: `${INSTALL_NAME}@.service`,
    description: "Sync Notes folder sync",
    programArguments: "run-service %i",
  };
}

/** The path of this program changes when the person moves it. */
async function writeUnit(service: BackgroundService): Promise<void> {
  mkdirSync(UNIT_FOLDER_PATH, { recursive: true });
  writeFileSync(join(UNIT_FOLDER_PATH, service.unitFileName), makeUnit(service));
  await runSystemctl("daemon-reload");
}

function makeUnit({ description, programArguments }: BackgroundService): string {
  return `[Unit]
Description=${description}

[Service]
ExecStart=${findProgram().map(quoteForUnit).join(" ")} ${programArguments}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=2

[Install]
WantedBy=default.target
`;
}

/** The program as the unit file starts it: the installed command, or Bun with the source file. */
function findProgram(): string[] {
  if (RELEASE_VERSION === null) {
    return [process.execPath, join(import.meta.dir, "sync-notes.ts")];
  }
  // Homebrew puts each version in its own folder and deletes the old one. The command on the PATH stays.
  const commandPath = Bun.which("sync-notes");
  const isThisProgram = commandPath !== null && realpathSync(commandPath) === realpathSync(process.execPath);
  return [isThisProgram ? commandPath : process.execPath];
}

function quoteForUnit(path: string): string {
  const escapedPath = path.replace(/["\\]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$");
  return `"${escapedPath}"`;
}

async function runSystemctl(...systemctlArguments: string[]): Promise<string> {
  const { exitCode, output, errorOutput } = await runProgram("systemctl", ["--user", ...systemctlArguments]);
  if (exitCode !== 0) {
    throw new CommandError(`systemctl ${systemctlArguments[0]} failed: ${errorOutput.trim()}`);
  }
  return output;
}

async function runProgram(program: string, programArguments: string[]): Promise<{ exitCode: number; output: string; errorOutput: string }> {
  if (Bun.which(program) === null) {
    return { exitCode: 127, output: "", errorOutput: `${program} is not installed` };
  }
  const { exitCode, stdout, stderr } = await Bun.$`${program} ${programArguments}`.nothrow().quiet();
  return { exitCode, output: stdout.toString(), errorOutput: stderr.toString() };
}
