#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { CommandError } from "./command-error";
import { changeSetting, describeSettings, forgetFolder, setUpFolder, turnOffFolder, turnOnFolder } from "./folder-commands";
import { RELEASE_VERSION } from "./install-name";
import { runService } from "./service";
import { restartEverything, runServer, runServerCommand } from "./server-commands";
import { describeAllFolders } from "./status-command";
import { Terminal } from "./terminal";

const HELP = `Sync a folder with your other devices.

  setup     Connect this folder
  status    Show every synced folder
  set       Change one setting
  on, off   Start or stop syncing this folder
  remove    Forget this folder. Your notes stay.

  server on, off    Start or stop the server on this computer
  server status     Show the addresses of the server
  server password   Change the password of the server

  restart   Use the new version after an update
  version   Show the installed version

Examples:
  cd ~/Documents/notes && sync-notes setup
  sync-notes set vault-name Personal
  sync-notes set addresses 192.168.1.20 raspberrypi
  sync-notes set password

A command is about the folder you are in. For another one, add --folder ~/Documents/notes`;

const terminal = new Terminal();
try {
  await runCommand();
  process.exit(0);
} catch (error) {
  if (!(error instanceof CommandError)) {
    throw error;
  }
  console.error(error.message);
  process.exit(1);
}

async function runCommand(): Promise<void> {
  const { command, values, folder, isHelpWanted } = readArguments();
  if (command === undefined || command === "help" || isHelpWanted) {
    terminal.print(HELP);
    return;
  }
  if (command === "run-service" && values.length === 1) {
    return runService(values[0]!);
  }
  if (command === "run-server" && values.length === 0) {
    return runServer();
  }
  if (command === "server" && values.length <= 1) {
    return runServerCommand(values[0] ?? "status", terminal);
  }
  if (command !== "set" && values.length > 0) {
    throw new CommandError(`sync-notes ${command} takes no "${values[0]}". See all commands:  sync-notes`);
  }
  switch (command) {
    case "setup":
      return setUpFolder(folder, terminal);
    case "status":
      return terminal.print(await describeAllFolders());
    case "set": {
      const [setting, ...settingValues] = values;
      return setting === undefined ? terminal.print(describeSettings(folder)) : changeSetting(folder, setting, settingValues, terminal);
    }
    case "on":
      return turnOnFolder(folder, terminal);
    case "off":
      return turnOffFolder(folder, terminal);
    case "remove":
      return forgetFolder(folder, terminal);
    case "restart":
      return restartEverything(terminal);
    case "version":
      return terminal.print(RELEASE_VERSION ?? "Runs from the source code");
    default:
      throw new CommandError(`There is no command "${command}". See all commands:  sync-notes`);
  }
}

function readArguments(): { command: string | undefined; values: string[]; folder: string; isHelpWanted: boolean } {
  try {
    const options = { folder: { type: "string" }, help: { type: "boolean", short: "h" } } as const;
    const { positionals, values: given } = parseArgs({ args: process.argv.slice(2), options, allowPositionals: true });
    const [command, ...values] = positionals;
    return { command, values, folder: given.folder ?? process.cwd(), isHelpWanted: given.help === true };
  } catch (error) {
    throw new CommandError(`${error instanceof Error ? error.message : String(error)}. See all commands:  sync-notes`);
  }
}
