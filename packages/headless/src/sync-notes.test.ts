import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startSyncServer } from "@sync-notes/server/src/sync-server";

const PASSWORD = "test-password";
const COMMAND_TIMEOUT_MILLIS = 25_000;

/** Starts the ExecStart line of the real unit file, and restarts nothing. */
const FAKE_SYSTEMCTL = `#!/bin/sh
shift
units="$HOME/fake-units"
mkdir -p "$units"
command="$1"
shift
[ "$1" = "--now" ] && shift
case "$1" in
  *@*) id="\${1#*@}"; unit="\${1%%@*}@.service" ;;
  *) id="$1"; unit="$1.service" ;;
esac
is_running() { [ -f "$units/$id.pid" ] && kill -0 "$(cat "$units/$id.pid")" 2>/dev/null; }
start() {
  is_running && return
  line="$(sed -n 's/^ExecStart=//p' "$HOME/.config/systemd/user/$unit" | sed "s/%i/$id/")"
  (eval "exec $line") > "$units/$id.log" 2>&1 < /dev/null &
  echo $! > "$units/$id.pid"
}
stop() {
  is_running && kill "$(cat "$units/$id.pid")"
  while is_running; do sleep 0.05; done
  rm -f "$units/$id.pid"
}
case "$command" in
  enable) touch "$units/$id.enabled"; start ;;
  disable) rm -f "$units/$id.enabled"; stop ;;
  stop) stop ;;
  restart) stop; start ;;
  show)
    is_running && echo ActiveState=active || echo ActiveState=inactive
    [ -f "$units/$id.enabled" ] && echo UnitFileState=enabled || echo UnitFileState=disabled ;;
esac
exit 0
`;

let homePath: string;
let serverPort: number;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  homePath = realpathSync(mkdtempSync(join(tmpdir(), "sync-notes-command-")));
  serverPort = findFreePort();
  writeProgram("systemctl", FAKE_SYSTEMCTL);
  writeProgram("loginctl", "#!/bin/sh\necho Linger=yes\n");
  writeProgram("tailscale", "#!/bin/sh\nexit 1\n");
});

afterEach(() => {
  const unitsPath = join(homePath, "fake-units");
  const pidFiles = existsSync(unitsPath) ? readdirSync(unitsPath).filter((fileName) => fileName.endsWith(".pid")) : [];
  pidFiles.forEach((pidFile) => killProcess(Number(readFileSync(join(unitsPath, pidFile), "utf8"))));
  cleanups.forEach((cleanup) => cleanup());
  cleanups.length = 0;
  rmSync(homePath, { recursive: true });
});

test("setup connects the folder, and status, off, on and remove follow it", async () => {
  const address = startServer();
  const folderPath = makeFolder("work notes", { "Plan.md": "First" });
  const otherFolderPath = makeFolder("other", {});

  const setup = await run(folderPath, ["setup"], ["Work", PASSWORD, address]);
  await setUp(otherFolderPath, "Work", address);

  expect(setup.output).toContain(`✓ Connected through ${address}`);
  expect(setup.output).toContain("✓ Work syncs now, and after every restart");
  await waitForFile(join(otherFolderPath, "Plan.md"), "First");
  const status = await run(homePath, ["status"]);
  expect(status.output).toBe("Work   Connected   1 note   ~/other\nWork   Connected   1 note   ~/work notes\n");

  const off = await run(otherFolderPath, ["off"]);
  expect(off.output).toStartWith("✓ Work is off.");
  expect((await run(homePath, ["status"])).output).toContain("Turn on Work:  cd ~/other && sync-notes on");
  writeFileSync(join(folderPath, "Plan.md"), "Second");
  expect((await run(otherFolderPath, ["on"])).exitCode).toBe(0);
  await waitForFile(join(otherFolderPath, "Plan.md"), "Second");

  await run(folderPath, ["remove"]);
  await run(otherFolderPath, ["remove"]);
  expect((await run(homePath, ["status"])).output).toContain("No folder syncs yet.");
  expect(readFileSync(join(folderPath, "Plan.md"), "utf8")).toBe("Second");
  expect(readdirSync(join(homePath, ".config/sync-notes-dev"))).toEqual([]);
  expect(existsSync(join(homePath, ".config/systemd/user/sync-notes-dev@.service"))).toBe(false);
}, COMMAND_TIMEOUT_MILLIS);

test("setup asks again after a wrong password or address, and only this user can read the saved password", async () => {
  const address = startServer();
  const folderPath = makeFolder("projects", {});

  const setup = await run(folderPath, ["setup"], ["", "guess", "localhost:1", address, PASSWORD]);

  expect(setup.output).toContain("No server answers at localhost:1.");
  expect(setup.output).toContain("The password is wrong.");
  expect(setup.output).toContain("✓ projects syncs now");
  expect(setup.output).not.toContain(PASSWORD);
  const [settingsFile] = readdirSync(join(homePath, ".config/sync-notes-dev"));
  expect(statSync(join(homePath, ".config/sync-notes-dev", settingsFile!)).mode & 0o777).toBe(0o600);
}, COMMAND_TIMEOUT_MILLIS);

test("setup mixes two sets of notes only after a yes, and then loses none", async () => {
  const address = startServer();
  const firstPath = makeFolder("first", { "Same.md": "same", "Plan.md": "first plan" });
  await setUp(firstPath, "Work", address);
  const secondPath = makeFolder("second", { "Same.md": "same", "Plan.md": "second plan", "Own.md": "own" });

  const refused = await run(secondPath, ["setup"], ["Work", PASSWORD, address, ""]);
  expect(refused.exitCode).toBe(1);
  expect(refused.output).toContain(`The server already has 2 files for "Work", and this folder has 3 files.`);
  expect(readdirSync(secondPath).sort()).toEqual(["Own.md", "Plan.md", "Same.md"]);

  const accepted = await run(secondPath, ["setup"], ["Work", PASSWORD, address, "y"]);
  expect(accepted.exitCode).toBe(0);
  await waitForFile(join(firstPath, "Own.md"), "own");
  const listPlans = () => readdirSync(firstPath).filter((name) => name.startsWith("Plan"));
  await waitFor(() => listPlans().length === 2);
  const plans = listPlans().map((name) => readFileSync(join(firstPath, name), "utf8"));
  expect(plans.sort()).toEqual(["first plan", "second plan"]);
}, COMMAND_TIMEOUT_MILLIS);

test("a new vault name sends the notes to that vault, and the old vault keeps its notes", async () => {
  const address = startServer();
  const folderPath = makeFolder("projects", { "Plan.md": "First" });
  await setUp(folderPath, "Wrk", address);

  const change = await run(folderPath, ["set", "vault-name", "Work"]);

  expect(change.output).toBe("✓ The vault name is now Work\n");
  const workPath = makeFolder("from-work", {});
  const oldPath = makeFolder("from-old", {});
  await setUp(workPath, "Work", address);
  await setUp(oldPath, "Wrk", address);
  await waitForFile(join(workPath, "Plan.md"), "First");
  await waitForFile(join(oldPath, "Plan.md"), "First");
  expect(readFileSync(join(folderPath, "Plan.md"), "utf8")).toBe("First");
}, COMMAND_TIMEOUT_MILLIS);

test("a refused change leaves the settings and the sync as they are", async () => {
  const address = startServer();
  const strangerAddress = startServer();
  const folderPath = makeFolder("projects", { "Plan.md": "First" });
  await setUp(folderPath, "Work", address);

  const wrongPassword = await run(folderPath, ["set", "password"], ["guess"]);
  const missingServer = await run(folderPath, ["set", "addresses", address, "localhost:1"]);
  const twoServers = await run(folderPath, ["set", "addresses", address, strangerAddress]);
  const typedPassword = await run(folderPath, ["set", "password", "secret"]);

  expect(wrongPassword).toMatchObject({ exitCode: 1, errorOutput: "The password is wrong. Nothing changed.\n" });
  expect(missingServer).toMatchObject({ exitCode: 1, errorOutput: "No server answers at localhost:1. Nothing changed.\n" });
  expect(twoServers.errorOutput).toContain("lead to different servers");
  expect(typedPassword.exitCode).toBe(1);
  expect((await run(folderPath, ["set"])).output).toContain(`addresses       ${address}\n`);
  expect((await run(folderPath, ["status"])).output).toContain("Connected   1 note");
}, COMMAND_TIMEOUT_MILLIS);

test("the second address is used when the first stops, and the order can change while an address is out of reach", async () => {
  const database = new Database(":memory:");
  const firstServer = makeServer(database);
  await waitFor(() => database.query("SELECT 1 FROM server_identity").get() !== null);
  const secondServer = makeServer(database);
  const [firstAddress, secondAddress] = [firstServer, secondServer].map(({ port }) => `localhost:${port}`);
  const folderPath = makeFolder("projects", {});
  await setUp(folderPath, "Work", `${firstAddress} ${secondAddress}`);
  firstServer.stop(true);

  writeFileSync(join(folderPath, "Plan.md"), "First");

  await waitFor(() => database.query("SELECT 1 FROM doc_updates WHERE doc_id LIKE 'work/%' AND doc_id != 'work/folder'").get() !== null);
  const reordered = await run(folderPath, ["set", "addresses", secondAddress!, firstAddress!]);
  expect(reordered.output).toBe(`✓ The addresses are now ${secondAddress}, then ${firstAddress}\n`);
}, COMMAND_TIMEOUT_MILLIS);

test("after a move to a new empty server, the folder sends its notes again and deletes none", async () => {
  const folderPath = makeFolder("projects", { "Plan.md": "First" });
  await setUp(folderPath, "Work", startServer());
  const newAddress = startServer();

  const move = await run(folderPath, ["set", "addresses", newAddress]);

  expect(move.exitCode).toBe(0);
  const otherPath = makeFolder("other", {});
  await setUp(otherPath, "Work", newAddress);
  await waitForFile(join(otherPath, "Plan.md"), "First");
  expect(readFileSync(join(folderPath, "Plan.md"), "utf8")).toBe("First");
}, COMMAND_TIMEOUT_MILLIS);

test("status says why a folder does not sync, and a folder that is gone can be forgotten", async () => {
  const server = makeServer(new Database(":memory:"));
  const folderPath = makeFolder("projects", {});
  await setUp(folderPath, "Work", `localhost:${server.port}`);
  server.stop(true);
  await waitForStatus("No server answers. Check that the server and Tailscale are on.");
  await run(folderPath, ["off"]);
  renameSync(folderPath, `${folderPath}-moved`);

  const turnedOn = await run(homePath, ["on", "--folder", folderPath]);
  const removed = await run(homePath, ["remove", "--folder", folderPath]);

  expect(turnedOn.output).toContain(`The folder ${folderPath} does not exist.`);
  expect(turnedOn.output).not.toContain("✓");
  expect(removed.exitCode).toBe(0);
}, COMMAND_TIMEOUT_MILLIS);

test("status gives the reason of a sync that is about to stop", async () => {
  const folderPath = makeFolder("projects", {});
  await setUp(folderPath, "Work", startServer());
  const statePath = join(homePath, ".local/state/sync-notes-dev");
  const [folderId] = readdirSync(statePath);
  writeFileSync(join(statePath, folderId!, "status.json"), JSON.stringify({ kind: "stopped", reason: "The folder is gone." }));

  const status = await run(homePath, ["status"]);

  expect(status.output).toContain("Not connected");
  expect(status.output).toContain("The folder is gone.");
}, COMMAND_TIMEOUT_MILLIS);

test("setup refuses the home folder and a folder inside a synced one", async () => {
  const address = startServer();
  const folderPath = makeFolder("projects", { "deep/Plan.md": "First" });
  await setUp(folderPath, "Work", address);

  const home = await run(homePath, ["setup"]);
  const inner = await run(join(folderPath, "deep"), ["setup"]);
  const again = await run(folderPath, ["setup"]);

  expect([home, inner, again].map(({ exitCode }) => exitCode)).toEqual([1, 1, 1]);
  expect(home.errorOutput).toContain("Go to the folder with your notes first");
  expect(inner.errorOutput).toContain("one of the two folders is inside the other");
  expect(again.errorOutput).toContain("already syncs as Work");
}, COMMAND_TIMEOUT_MILLIS);

test("the server keeps its notes and its password when it goes off, on and restarts", async () => {
  const address = `localhost:${serverPort}`;
  const turnedOn = await run(homePath, ["server", "on"], [PASSWORD]);
  expect({ exitCode: turnedOn.exitCode, errorOutput: turnedOn.errorOutput }).toEqual({ exitCode: 0, errorOutput: "" });
  expect(turnedOn.output).toContain("✓ The server is on");
  expect(statSync(join(homePath, ".config/sync-notes-dev/server-password")).mode & 0o777).toBe(0o600);
  const firstPath = makeFolder("first", { "Plan.md": "First" });
  await setUp(firstPath, "Work", address);

  expect((await run(homePath, ["server", "off"])).output).toContain("✓ The server is off");
  expect((await run(homePath, ["server"])).output).toContain("The server is off");
  const turnedOnAgain = await run(homePath, ["server", "on"]);
  expect(turnedOnAgain.exitCode).toBe(0);
  const restarted = await run(homePath, ["restart"]);

  expect(restarted.output).toContain("✓ Restarted the server and 1 folder");
  const secondPath = makeFolder("second", {});
  await setUp(secondPath, "Work", address);
  await waitForFile(join(secondPath, "Plan.md"), "First");
}, COMMAND_TIMEOUT_MILLIS);

test("after a new server password, a folder syncs again once it has that password", async () => {
  await run(homePath, ["server", "on"], [PASSWORD]);
  const folderPath = makeFolder("projects", { "Plan.md": "First" });
  await setUp(folderPath, "Work", `localhost:${serverPort}`);

  const changed = await run(homePath, ["server", "password"], ["new-password"]);
  expect(changed.output).toContain("✓ The password is changed");
  await waitForStatus("Not connected");
  expect((await run(folderPath, ["set", "password"], ["new-password"])).output).toContain("✓ The password is changed");
  await waitForStatus("Connected   1 note");
}, COMMAND_TIMEOUT_MILLIS);

test("server on refuses while another server uses this computer", async () => {
  const otherServer = Bun.serve({ port: serverPort, fetch: () => new Response("sync-notes relay") });
  cleanups.push(() => otherServer.stop(true));

  const refused = await run(homePath, ["server", "on"], [PASSWORD]);

  expect(refused.exitCode).toBe(1);
  expect(refused.errorOutput).toContain("Another Sync Notes server already runs on this computer.");
}, COMMAND_TIMEOUT_MILLIS);

type CommandResult = { exitCode: number; output: string; errorOutput: string };

async function run(currentPath: string, commandArguments: string[], answers: string[] = []): Promise<CommandResult> {
  const command = Bun.spawn([process.execPath, join(import.meta.dir, "sync-notes.ts"), ...commandArguments], {
    cwd: currentPath,
    env: { HOME: homePath, SYNC_NOTES_TEST_PORT: String(serverPort), PATH: `${join(homePath, "programs")}:/usr/bin:/bin` },
    stdin: new Blob([answers.map((answer) => `${answer}\n`).join("")]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, errorOutput, exitCode] = await Promise.all([new Response(command.stdout).text(), new Response(command.stderr).text(), command.exited]);
  return { exitCode, output, errorOutput };
}

async function setUp(folderPath: string, vaultName: string, address: string): Promise<void> {
  const { exitCode, output, errorOutput } = await run(folderPath, ["setup"], [vaultName, PASSWORD, address]);
  expect({ exitCode, errorOutput }).toEqual({ exitCode: 0, errorOutput: "" });
  expect(output).toContain(`✓ ${vaultName} syncs now`);
}

function startServer(): string {
  return `localhost:${makeServer(new Database(":memory:")).port}`;
}

function makeServer(database: Database): ReturnType<typeof startSyncServer> {
  const server = startSyncServer({ port: 0, password: PASSWORD, database, blobFolderPath: makeFolder(`blobs-${crypto.randomUUID()}`, {}) });
  cleanups.push(() => server.stop(true));
  return server;
}

function findFreePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

function makeFolder(name: string, files: Record<string, string>): string {
  const folderPath = join(homePath, name);
  mkdirSync(folderPath);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folderPath, path)), { recursive: true });
    writeFileSync(join(folderPath, path), text);
  }
  return folderPath;
}

function writeProgram(name: string, script: string): void {
  const programPath = join(homePath, "programs", name);
  mkdirSync(dirname(programPath), { recursive: true });
  writeFileSync(programPath, script);
  chmodSync(programPath, 0o755);
}

function killProcess(processId: number): void {
  try {
    process.kill(processId, "SIGKILL");
  } catch {
    // It stopped by itself.
  }
}

async function waitForStatus(text: string): Promise<void> {
  await waitFor(async () => (await run(homePath, ["status"])).output.includes(text));
}

async function waitForFile(path: string, text: string): Promise<void> {
  await waitFor(() => existsSync(path) && readFileSync(path, "utf8") === text);
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error("The condition did not become true in 15 seconds.");
    }
    await Bun.sleep(50);
  }
}
