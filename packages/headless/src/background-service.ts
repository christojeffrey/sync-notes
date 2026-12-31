import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { CommandError } from "./command-error";
import { INSTALL_NAME, RELEASE_VERSION } from "./install-name";
import { clearServiceStatus } from "./service-status";

const UNIT_FOLDER_PATH = join(homedir(), ".config/systemd/user");
const UNIT_PATH = join(UNIT_FOLDER_PATH, `${INSTALL_NAME}@.service`);

export type ServiceState = "off" | "running" | "notRunning";

export async function refuseWithoutSystemd(): Promise<void> {
  const { exitCode } = await runProgram("systemctl", ["--user", "show-environment"]);
  if (exitCode !== 0) {
    throw new CommandError("Sync Notes runs in the background with systemd, which does not run for this user.");
  }
}

/** Also starts the service again after each restart of the computer. */
export async function turnOnService(folderId: string): Promise<void> {
  clearServiceStatus(folderId);
  // The path of this program changes when the person moves it.
  if (readUnit() !== makeUnit()) {
    mkdirSync(UNIT_FOLDER_PATH, { recursive: true });
    writeFileSync(UNIT_PATH, makeUnit());
  }
  await runSystemctl("daemon-reload");
  await runSystemctl("enable", "--now", toServiceName(folderId));
}

export async function turnOffService(folderId: string): Promise<void> {
  await runSystemctl("disable", "--now", toServiceName(folderId));
}

/** The service runs again after a restart of the computer, or with turnOnService. */
export async function stopService(folderId: string): Promise<void> {
  await runSystemctl("stop", toServiceName(folderId));
}

export async function removeServiceFile(): Promise<void> {
  rmSync(UNIT_PATH, { force: true });
  await runSystemctl("daemon-reload");
}

export async function readServiceState(folderId: string): Promise<ServiceState> {
  const output = await runSystemctl("show", toServiceName(folderId), "--property=ActiveState,UnitFileState");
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

export function toServiceName(folderId: string): string {
  return `${INSTALL_NAME}@${folderId}`;
}

function readUnit(): string | null {
  try {
    return readFileSync(UNIT_PATH, "utf8");
  } catch {
    return null;
  }
}

function makeUnit(): string {
  return `[Unit]
Description=Sync Notes folder sync

[Service]
ExecStart=${findProgram().map(quoteForUnit).join(" ")} run-service %i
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
