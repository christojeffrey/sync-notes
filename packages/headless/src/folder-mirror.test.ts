import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { SyncConnection } from "@sync-notes/plugin/src/sync-connection";
import { addFile, deleteFile, findFileId, getAttachmentHashes, getFilePaths, getNoteText, renameFile } from "@sync-notes/protocol";
import { startSyncServer } from "@sync-notes/server/src/sync-server";
import { BlobClient } from "./blob-client";
import { FolderMirror } from "./folder-mirror";
import { LocalFolder } from "./local-folder";
import { SyncLoop } from "./sync-loop";
import { SyncedFileStore } from "./synced-file-store";

Object.assign(globalThis, { window: globalThis });

const VAULT_NAME = "test";
const PASSWORD = "test-password";
const cleanups: (() => unknown)[] = [];
const FOUR_NOTES = { "1.md": "1", "2.md": "2", "3.md": "3", "4.md": "4" };

afterEach(() => {
  cleanups.reverse().forEach((cleanup) => cleanup());
  cleanups.length = 0;
});

type TestServer = {
  serverUrl: string;
  database: Database;
  stop: () => void;
  readDoc: (docName: string) => Y.Doc;
  writeDoc: (docName: string, change: (doc: Y.Doc) => void) => void;
};

function startTestServer(database = new Database(":memory:"), password = PASSWORD): TestServer {
  const server = startSyncServer({ port: 0, password, database, blobFolderPath: makeFolder() });
  cleanups.push(() => server.stop(true));
  const readDoc = (docName: string) => {
    const doc = new Y.Doc();
    const rows = database.query<{ update: Uint8Array }, [string]>('SELECT "update" FROM doc_updates WHERE doc_id = ? ORDER BY seq').all(`${VAULT_NAME}/${docName}`);
    rows.forEach((row) => Y.applyUpdate(doc, row.update));
    return doc;
  };
  return {
    serverUrl: `ws://localhost:${server.port}`,
    database,
    stop: () => server.stop(true),
    readDoc,
    /** Only before a device connects, because an open room does not read the database again. */
    writeDoc: (docName, change) => {
      const doc = readDoc(docName);
      change(doc);
      database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [`${VAULT_NAME}/${docName}`, Y.encodeStateAsUpdate(doc)]);
    },
  };
}

class TestDevice {
  readonly folderPath = makeFolder();
  readonly logs: string[] = [];
  isDownloadOnly = false;
  stateDatabase = new Database(":memory:");
  private folderMirror: FolderMirror | null = null;

  constructor(public server: TestServer) {}

  start(): void {
    const folderMirror = this.makeFolderMirror();
    folderMirror.start(() => {});
    cleanups.push(() => folderMirror.stop());
  }

  private makeFolderMirror(): FolderMirror {
    this.folderMirror = new FolderMirror({
      serverUrls: [this.server.serverUrl],
      credentials: { vaultName: VAULT_NAME, password: PASSWORD, serverKey: null },
      localFolder: new LocalFolder(this.folderPath),
      syncedFileStore: new SyncedFileStore(this.stateDatabase),
      blobClient: new BlobClient(),
      isDownloadOnly: this.isDownloadOnly,
      log: (message) => this.logs.push(message),
    });
    return this.folderMirror;
  }

  /** Syncs like the service does: only when the watcher or the server reports a change. */
  startLoop(): void {
    const syncLoop = new SyncLoop(this.folderPath, this.makeFolderMirror(), () => this.logs.push("Synced"));
    void syncLoop.run();
    cleanups.push(() => syncLoop.stop());
  }

  stop(): void {
    this.folderMirror!.stop();
  }

  /** Runs passes until the docs of the server arrived and two full passes are done, which a local delete needs. */
  async sync(): Promise<void> {
    let fullPassCount = 0;
    for (let attempt = 0; attempt < 200 && fullPassCount < 3; attempt++) {
      await Bun.sleep(15);
      if ((await this.syncOnce()) && this.folderMirror!.hasReceivedAllNotes) {
        fullPassCount++;
      }
    }
    expect(fullPassCount).toBe(3);
    await Bun.sleep(15);
  }

  syncOnce(isDiskScanned = true): Promise<boolean> {
    return this.folderMirror!.syncOnce(isDiskScanned);
  }

  write(path: string, content: string | Uint8Array): void {
    const diskPath = join(this.folderPath, path);
    mkdirSync(dirname(diskPath), { recursive: true });
    writeFileSync(diskPath, content);
    const settledSeconds = Date.now() / 1000 - 5 + Math.random();
    utimesSync(diskPath, settledSeconds, settledSeconds);
  }

  read(path: string): string {
    return readFileSync(join(this.folderPath, path), "utf8");
  }

  remove(path: string): void {
    rmSync(join(this.folderPath, path));
  }

  move(fromPath: string, toPath: string): void {
    renameSync(join(this.folderPath, fromPath), join(this.folderPath, toPath));
  }

  has(path: string): boolean {
    return existsSync(join(this.folderPath, path));
  }

  list(): string[] {
    return readdirSync(this.folderPath, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes("/.trash"))
      .map((entry) => join(entry.parentPath, entry.name).slice(this.folderPath.length + 1))
      .sort();
  }
}

/** A device that holds the docs without a folder, so that a test can make any change to them. */
class RemoteDevice {
  readonly folderDoc = new Y.Doc();
  private readonly noteDocs = new Map<string, Y.Doc>();
  private readonly receivedDocNames = new Set<string>();
  private readonly connection: SyncConnection;

  constructor(server: TestServer) {
    this.connection = new SyncConnection([server.serverUrl], { vaultName: VAULT_NAME, password: PASSWORD, serverKey: null }, {
      onDocSynced: (docName) => this.receivedDocNames.add(docName),
      onStatusChange: () => {},
    });
    this.connection.addDoc("folder", this.folderDoc);
    this.connection.connect();
    cleanups.push(() => this.disconnect());
  }

  async loadNotes(): Promise<void> {
    await waitFor(() => this.receivedDocNames.has("folder"));
    for (const fileId of getFilePaths(this.folderDoc).keys()) {
      const noteDoc = new Y.Doc();
      this.noteDocs.set(fileId, noteDoc);
      this.connection.addDoc(fileId, noteDoc);
    }
    await waitFor(() => [...this.noteDocs.keys()].every((fileId) => this.receivedDocNames.has(fileId)));
  }

  disconnect(): void {
    this.connection.disconnect();
  }

  noteText(path: string): Y.Text {
    return getNoteText(this.noteDocs.get(this.fileId(path))!);
  }

  emptyNote(path: string): void {
    const noteText = this.noteText(path);
    noteText.delete(0, noteText.length);
  }

  delete(path: string): void {
    deleteFile(this.folderDoc, this.fileId(path));
  }

  rename(fromPath: string, toPath: string): void {
    renameFile(this.folderDoc, this.fileId(fromPath), toPath);
  }

  private fileId(path: string): string {
    return findFileId(this.folderDoc, path)!;
  }
}

async function connectRemoteDevice(server: TestServer): Promise<RemoteDevice> {
  const remoteDevice = new RemoteDevice(server);
  await remoteDevice.loadNotes();
  return remoteDevice;
}

/** Gives the server time to forward what a remote device just changed. */
function waitForServer(): Promise<void> {
  return Bun.sleep(100);
}

function makeFolder(): string {
  const folderPath = mkdtempSync(join(tmpdir(), "sync-notes-headless-"));
  cleanups.push(() => rmSync(folderPath, { recursive: true, force: true }));
  return folderPath;
}

async function startPair(files: Record<string, string>): Promise<{ server: TestServer; pi: TestDevice; mac: TestDevice }> {
  const server = startTestServer();
  const pi = new TestDevice(server);
  const mac = new TestDevice(server);
  Object.entries(files).forEach(([path, content]) => mac.write(path, content));
  mac.start();
  await mac.sync();
  pi.start();
  await pi.sync();
  return { server, pi, mac };
}

test("notes and attachments reach the other device with the same bytes", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  const mac = new TestDevice(server);
  const imageBytes = new Uint8Array([0, 255, 10, 13, 128]);
  mac.write("jeff-inbox/Sync frame.md", "﻿line 1\r\nline 2 — é 🎨");
  mac.write("assets/a.png", imageBytes);
  mac.write("empty.md", "");
  mac.start();
  await mac.sync();
  pi.start();
  await pi.sync();

  expect(pi.list()).toEqual(["assets/a.png", "empty.md", "jeff-inbox/Sync frame.md"]);
  expect(pi.read("jeff-inbox/Sync frame.md")).toBe("﻿line 1\r\nline 2 — é 🎨");
  expect(new Uint8Array(readFileSync(join(pi.folderPath, "assets/a.png")))).toEqual(imageBytes);
});

test("an edit, a rename and a delete reach the other device", async () => {
  const { server, pi, mac } = await startPair({ "edit.md": "one", "move.md": "two", "delete.md": "three", "image.png": "old" });
  const movedFileId = [...getFilePaths(server.readDoc("folder"))].find(([, path]) => path === "move.md")![0];

  pi.write("edit.md", "one changed");
  pi.move("move.md", "moved.md");
  pi.remove("delete.md");
  pi.write("image.png", "new");
  await pi.sync();
  await mac.sync();

  expect(mac.list()).toEqual(["edit.md", "image.png", "moved.md"]);
  expect(mac.read("edit.md")).toBe("one changed");
  expect(mac.read("image.png")).toBe("new");
  expect(mac.read(".trash/delete.md")).toBe("three");
  expect(getFilePaths(server.readDoc("folder")).get(movedFileId)).toBe("moved.md");
});

test("edits of one note on two devices merge, also when one device was stopped", async () => {
  const { pi, mac } = await startPair({ "note.md": "top\nmiddle\nbottom" });

  pi.stop();
  mac.write("note.md", "top from mac\nmiddle\nbottom");
  await mac.sync();
  pi.write("note.md", "top\nmiddle\nbottom from pi");
  pi.start();
  await pi.sync();
  await mac.sync();

  expect(pi.read("note.md")).toBe("top from mac\nmiddle\nbottom from pi");
  expect(mac.read("note.md")).toBe("top from mac\nmiddle\nbottom from pi");
});

test("a restart with no changes sends and writes nothing", async () => {
  const { server, pi } = await startPair({ "note.md": "text", "image.png": "bytes" });
  const folderStateBefore = Y.encodeStateAsUpdate(server.readDoc("folder"));
  pi.stop();
  pi.logs.length = 0;

  pi.start();
  await pi.sync();

  expect(pi.logs.filter((log) => !log.startsWith("Connection"))).toEqual([]);
  expect(Y.encodeStateAsUpdate(server.readDoc("folder"))).toEqual(folderStateBefore);
});

test("a local file with the path of a different remote file is kept under a conflict name", async () => {
  const server = startTestServer();
  const mac = new TestDevice(server);
  mac.write("note.md", "mac text");
  mac.write("same.md", "same text");
  mac.start();
  await mac.sync();
  const pi = new TestDevice(server);
  pi.write("note.md", "pi text");
  pi.write("same.md", "same text");

  pi.start();
  await pi.sync();
  await mac.sync();

  for (const device of [pi, mac]) {
    expect(device.list()).toEqual(["note (conflict).md", "note.md", "same.md"]);
    expect(device.read("note.md")).toBe("mac text");
    expect(device.read("note (conflict).md")).toBe("pi text");
    expect(device.read("same.md")).toBe("same text");
  }
});

test("an attachment that changed on both devices keeps both versions", async () => {
  const { pi, mac } = await startPair({ "image.png": "old" });

  pi.stop();
  mac.write("image.png", "from mac");
  await mac.sync();
  pi.write("image.png", "from pi");
  pi.start();
  await pi.sync();
  await mac.sync();

  expect(mac.read("image.png")).toBe("from mac");
  expect(mac.read("image (conflict).png")).toBe("from pi");
});

test("a change wins over a delete of the same note", async () => {
  const { pi, mac } = await startPair({ "a.md": "a", "b.md": "b" });

  pi.stop();
  mac.write("a.md", "a from mac");
  mac.remove("b.md");
  await mac.sync();
  pi.remove("a.md");
  pi.write("b.md", "b from pi");
  pi.start();
  await pi.sync();
  await mac.sync();

  for (const device of [pi, mac]) {
    expect(device.list()).toEqual(["a.md", "b.md"]);
    expect(device.read("a.md")).toBe("a from mac");
    expect(device.read("b.md")).toBe("b from pi");
  }
});

test("a folder that lost all its files gets them back and deletes nothing on the other device", async () => {
  const { pi, mac } = await startPair(FOUR_NOTES);

  pi.list().forEach((path) => pi.remove(path));
  await pi.sync();
  await mac.sync();

  for (const device of [pi, mac]) {
    expect(device.list()).toEqual(["1.md", "2.md", "3.md", "4.md"]);
  }
  expect(pi.read("1.md")).toBe("1");
});

test("a new note that arrives after all files vanished does not turn them into deletes", async () => {
  const { pi, mac } = await startPair(FOUR_NOTES);
  mac.write("New.md", "New");
  await mac.sync();

  pi.list().forEach((path) => pi.remove(path));
  await pi.syncOnce(false);
  await pi.sync();
  await mac.sync();

  for (const device of [pi, mac]) {
    expect(device.list()).toEqual(["1.md", "2.md", "3.md", "4.md", "New.md"]);
  }
});

test("a person can delete many files at once", async () => {
  const importedNotes = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`Import/${index}.md`, `${index}`]));
  const { pi, mac } = await startPair({ ...importedNotes, "Keep.md": "Keep" });

  Object.keys(importedNotes).forEach((path) => pi.remove(path));
  await pi.sync();
  await mac.sync();

  expect(mac.list()).toEqual(["Keep.md"]);
  expect(mac.read(".trash/Import/7.md")).toBe("7");
});

test("files that became empty while the client was stopped get their content back", async () => {
  const { pi, mac } = await startPair({ ...FOUR_NOTES, "image.png": "pixels" });
  pi.stop();
  pi.list().forEach((path) => pi.write(path, ""));

  pi.start();
  await pi.sync();
  await mac.sync();

  for (const device of [pi, mac]) {
    expect(device.list().map((path) => device.read(path))).toEqual(["1", "2", "3", "4", "pixels"]);
  }
});

test("a download-only device does not send a delete that an earlier session left unsent", async () => {
  const { server, pi } = await startPair({ "a.md": "a", "b.md": "b" });
  pi.stop();
  const syncedFileStore = new SyncedFileStore(pi.stateDatabase);
  const folderDoc = new Y.Doc();
  Y.applyUpdate(folderDoc, syncedFileStore.loadFolderState()!);
  deleteFile(folderDoc, findFileId(folderDoc, "a.md")!);
  syncedFileStore.saveFolderState(Y.encodeStateAsUpdate(folderDoc));

  pi.isDownloadOnly = true;
  pi.start();
  await pi.sync();

  expect(findFileId(server.readDoc("folder"), "a.md")).toBeDefined();
});

test("a download-only device receives files and sends nothing", async () => {
  const server = startTestServer();
  const mac = new TestDevice(server);
  mac.write("note.md", "mac text");
  mac.write("edited.md", "mac text");
  mac.start();
  await mac.sync();
  const pi = new TestDevice(server);
  pi.isDownloadOnly = true;
  pi.write("only-pi.md", "pi text");
  pi.write("note.md", "pi text");

  pi.start();
  await pi.sync();
  pi.write("edited.md", "pi text");
  await pi.sync();
  mac.write("new.md", "new");
  mac.write("edited.md", "mac text 2");
  await mac.sync();
  await pi.sync();

  expect(mac.list()).toEqual(["edited.md", "new.md", "note.md"]);
  expect(mac.read("edited.md")).toBe("mac text 2");
  expect(pi.list()).toEqual(["edited.md", "new.md", "note.md", "only-pi.md"]);
  expect(pi.read("edited.md")).toBe("pi text");
  expect(pi.read("note.md")).toBe("pi text");
});

test("a remote path that leaves the folder is not written", async () => {
  const server = startTestServer();
  server.writeDoc("folder", (folderDoc) => {
    addFile(folderDoc, "../escape.md");
    addFile(folderDoc, ".obsidian/app.md");
  });
  const pi = new TestDevice(server);

  pi.start();
  await pi.sync();

  expect(existsSync(join(pi.folderPath, "../escape.md"))).toBe(false);
  expect(pi.has(".obsidian/app.md")).toBe(false);
  expect(getFilePaths(server.readDoc("folder")).size).toBe(2);
});

test("dot files and symbolic links stay on the device", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  const outsideFolder = makeFolder();
  writeFileSync(join(outsideFolder, "private.md"), "private");
  symlinkSync(outsideFolder, join(pi.folderPath, "linked"));
  symlinkSync(join(outsideFolder, "private.md"), join(pi.folderPath, "linked.md"));
  pi.write(".obsidian/workspace.json", "{}");
  pi.write("note.md", "text");

  pi.start();
  await pi.sync();

  expect([...getFilePaths(server.readDoc("folder")).values()]).toEqual(["note.md"]);
  expect(getAttachmentHashes(server.readDoc("folder")).size).toBe(0);
});

test("a note that is not UTF-8 is not sent and stays unchanged", async () => {
  const { pi, mac } = await startPair({ "note.md": "text" });

  pi.write("latin1.md", new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
  await pi.sync();
  await mac.sync();

  expect(mac.list()).toEqual(["note.md"]);
  expect(pi.logs.some((log) => log.startsWith("Failed latin1.md"))).toBe(true);
});

test("a note that another device emptied keeps its old text in .trash", async () => {
  const { server, pi } = await startPair({ "note.md": "old text" });
  const phone = await connectRemoteDevice(server);

  phone.emptyNote("note.md");
  await waitForServer();
  await pi.sync();

  expect(pi.read("note.md")).toBe("");
  expect(pi.read(".trash/note.md")).toBe("old text");
});

test("a received edit that was written right before a crash is not sent back as a second edit", async () => {
  const { pi, mac } = await startPair({ "note.md": "hello world" });
  // Refusing the last save of a write leaves the state that a crash at that moment leaves.
  pi.stateDatabase.run("CREATE TRIGGER crash BEFORE INSERT ON synced_files BEGIN SELECT RAISE(ABORT, 'crash'); END");
  mac.write("note.md", "hello big world");
  await mac.sync();
  await waitForServer();
  await pi.syncOnce();
  pi.stop();
  pi.stateDatabase.run("DROP TRIGGER crash");
  expect(pi.read("note.md")).toBe("hello big world");

  mac.write("note.md", "hello big world!");
  await mac.sync();
  pi.start();
  await pi.sync();
  await mac.sync();

  expect(pi.read("note.md")).toBe("hello big world!");
  expect(mac.read("note.md")).toBe("hello big world!");
});

test("a new note reaches the server with its text before its path", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  pi.write("note.md", "text");

  pi.start();
  await pi.sync();

  const [fileId] = getFilePaths(server.readDoc("folder")).keys();
  const firstRowOfDoc = (docName: string) =>
    server.database.query<{ seq: number }, [string]>("SELECT MIN(seq) AS seq FROM doc_updates WHERE doc_id = ?").get(`${VAULT_NAME}/${docName}`)!.seq;
  expect(firstRowOfDoc(fileId!)).toBeLessThan(firstRowOfDoc("folder"));
});

test("notes whose names were swapped on another device swap here", async () => {
  const { server, pi } = await startPair({ "a.md": "A", "b.md": "B" });
  const phone = await connectRemoteDevice(server);

  phone.folderDoc.transact(() => {
    phone.rename("a.md", "swap.md");
    phone.rename("b.md", "a.md");
    phone.rename("swap.md", "b.md");
  });
  await waitForServer();
  await pi.sync();

  expect(pi.list()).toEqual(["a.md", "b.md"]);
  expect(pi.read("a.md")).toBe("B");
  expect(pi.read("b.md")).toBe("A");
});

test("a remote file whose path is a local folder gets a conflict name, and the folder stays", async () => {
  const { server, pi, mac } = await startPair({ "project/plan.md": "plan", LICENSE: "license" });
  const phone = await connectRemoteDevice(server);

  phone.rename("LICENSE", "project");
  await waitForServer();
  await pi.sync();

  expect(pi.list()).toEqual(["project (conflict)", "project/plan.md"]);
  expect(pi.read("project (conflict)")).toBe("license");
  await mac.sync();
  expect(mac.list()).toEqual(pi.list());
});

test("a folder entry that is not usable does not stop the sync or remove the file", async () => {
  const { server, pi } = await startPair({ "note.md": "text", "kind.md": "kind" });
  const phone = await connectRemoteDevice(server);

  phone.folderDoc.getMap("files").set("faulty-id", 5);
  phone.rename("kind.md", "kind.txt");
  phone.noteText("note.md").insert(0, "new ");
  await waitForServer();
  await pi.sync();
  pi.stop();
  pi.start();
  await pi.sync();
  pi.remove("kind.md");
  await pi.sync();

  expect(pi.read("note.md")).toBe("new text");
  expect(pi.logs).toContain("Skipped 5: this path is not allowed");
});

test("a deleted note goes to .trash with the last edit of another device", async () => {
  const { server, pi } = await startPair({ "note.md": "old" });
  pi.stop();
  const laptop = await connectRemoteDevice(server);
  const phone = await connectRemoteDevice(server);
  laptop.noteText("note.md").insert(0, "new and ");
  await waitForServer();
  phone.delete("note.md");
  await waitForServer();

  pi.start();
  await pi.sync();

  expect(pi.list()).toEqual([]);
  expect(pi.read(".trash/note.md")).toBe("new and old");
});

test("a note that is too large for the server is skipped, and the other notes sync", async () => {
  const { pi, mac } = await startPair({ "note.md": "text" });

  pi.write("large.md", "x".repeat(17 * 1024 * 1024));
  pi.write("other.md", "other");
  await pi.sync();
  await mac.sync();

  expect(mac.list()).toEqual(["note.md", "other.md"]);
  expect(pi.logs.filter((log) => log === "Connection: offline")).toEqual([]);
  expect(pi.logs.some((log) => log.startsWith("Failed large.md"))).toBe(true);
});

test("a note that is damaged on the server does not hold back the other notes", async () => {
  const { server, pi, mac } = await startPair({ "damaged.md": "damaged", "note.md": "text" });
  mac.stop();
  pi.stop();
  await waitForServer();
  const damagedFileId = findFileId(server.readDoc("folder"), "damaged.md")!;
  server.database.run('UPDATE doc_updates SET "update" = ? WHERE doc_id = ?', [new Uint8Array([1, 1, 5]), `${VAULT_NAME}/${damagedFileId}`]);

  pi.write("note.md", "text from pi");
  pi.start();
  mac.start();

  await waitFor(async () => {
    await pi.syncOnce();
    await mac.syncOnce();
    return mac.read("note.md") === "text from pi";
  });
  expect(pi.list()).toEqual(["damaged.md", "note.md"]);
});

test("attachments reach a new device after the server lost its data", async () => {
  const { server, pi, mac } = await startPair({ "note.md": "text", "image.png": "image" });
  mac.stop();
  pi.stop();
  server.stop();

  const emptyServer = startTestServer();
  pi.server = emptyServer;
  pi.start();
  await pi.sync();
  const newDevice = new TestDevice(emptyServer);
  newDevice.start();
  await newDevice.sync();

  expect(newDevice.list()).toEqual(["image.png", "note.md"]);
  expect(newDevice.read("image.png")).toBe("image");
});

test("a remote change keeps the permissions of the file", async () => {
  const { pi, mac } = await startPair({ "script.sh": "one" });
  chmodSync(join(pi.folderPath, "script.sh"), 0o700);

  mac.write("script.sh", "two");
  await mac.sync();
  await pi.sync();

  expect(pi.read("script.sh")).toBe("two");
  expect(statSync(join(pi.folderPath, "script.sh")).mode & 0o777).toBe(0o700);
});

test("files behind a symbolic link are not sent, written or deleted", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  const mac = new TestDevice(server);
  const outsideFolder = makeFolder();
  const outsidePath = join(outsideFolder, "outside.md");
  writeFileSync(outsidePath, "outside");
  utimesSync(outsidePath, 1, 1);
  symlinkSync(outsideFolder, join(pi.folderPath, "linked"));
  symlinkSync(outsidePath, join(pi.folderPath, "linked.md"));
  mac.write("linked/remote.md", "remote");
  mac.write("linked.md", "outside");
  mac.start();
  await mac.sync();

  pi.start();
  await pi.sync();
  await mac.sync();

  expect(readdirSync(outsideFolder)).toEqual(["outside.md"]);
  expect(mac.list()).toEqual(["linked.md", "linked/remote.md"]);
});

test("a symbolic link to a parent folder does not stop the sync", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  pi.write("folder/note.md", "text");
  symlinkSync("..", join(pi.folderPath, "folder/parent"));

  pi.start();
  await pi.sync();

  expect([...getFilePaths(server.readDoc("folder")).values()]).toEqual(["folder/note.md"]);
});

test("a synced folder that is now a symbolic link is not deleted on the other device", async () => {
  const { pi, mac } = await startPair({ "folder/note.md": "text", "folder/image.png": "image" });
  const outsideFolder = join(makeFolder(), "folder");

  renameSync(join(pi.folderPath, "folder"), outsideFolder);
  symlinkSync(outsideFolder, join(pi.folderPath, "folder"));
  await pi.sync();
  mac.write("folder/note.md", "changed");
  await mac.sync();
  await pi.sync();

  expect(mac.list()).toEqual(["folder/image.png", "folder/note.md"]);
  expect(readFileSync(join(outsideFolder, "note.md"), "utf8")).toBe("text");
});

test("a device whose synced files are all behind a symbolic link still gets new files", async () => {
  const { pi, mac } = await startPair({ "folder/a.md": "a", "folder/b.md": "b", "folder/c.md": "c" });
  const outsideFolder = join(makeFolder(), "folder");
  renameSync(join(pi.folderPath, "folder"), outsideFolder);
  symlinkSync(outsideFolder, join(pi.folderPath, "folder"));

  mac.write("new.md", "new");
  await mac.sync();
  await pi.sync();

  expect(readFileSync(join(pi.folderPath, "new.md"), "utf8")).toBe("new");
  expect(mac.list()).toEqual(["folder/a.md", "folder/b.md", "folder/c.md", "new.md"]);
});

test("the state file of the first version opens, and a restart sends and writes nothing", async () => {
  const { server, pi } = await startPair({ "note.md": "text", "image.png": "image" });
  pi.stop();
  pi.stateDatabase.run("DROP TABLE pending_writes");
  const folderStateBefore = Y.encodeStateAsUpdate(server.readDoc("folder"));
  pi.logs.length = 0;

  pi.start();
  await pi.sync();

  expect(pi.logs.filter((log) => !log.startsWith("Connection"))).toEqual([]);
  expect(Y.encodeStateAsUpdate(server.readDoc("folder"))).toEqual(folderStateBefore);
});

test("the loop sends and receives changes that the watcher and the server report", async () => {
  const server = startTestServer();
  const pi = new TestDevice(server);
  const mac = new TestDevice(server);
  pi.write("edit.md", "one");
  pi.write("delete.md", "two");
  pi.write("folder/move.md", "three");
  pi.startLoop();
  mac.startLoop();
  await waitFor(() => mac.list().length === 3);

  writeFileSync(join(pi.folderPath, "edit.md"), "one changed");
  pi.remove("delete.md");
  pi.move("folder", "renamed");
  mkdirSync(join(pi.folderPath, "new/deep"), { recursive: true });
  writeFileSync(join(pi.folderPath, "new/deep/note.md"), "new");

  await waitFor(() => mac.list().join() === "edit.md,new/deep/note.md,renamed/move.md" && mac.read("edit.md") === "one changed");
}, 20000);

test("folders that another device renamed or deleted do not stay behind empty, but a hidden file keeps its folder", async () => {
  const server = startTestServer();
  const [pi, mac] = [new TestDevice(server), new TestDevice(server)];
  pi.write("old/deep/Plan.md", "Plan");
  pi.write("gone/Note.md", "Note");
  pi.write("hidden/Note.md", "Note");
  pi.start();
  await pi.sync();
  mac.start();
  await mac.sync();
  writeFileSync(join(mac.folderPath, "hidden/.keep"), "");

  pi.move("old", "new");
  rmSync(join(pi.folderPath, "gone"), { recursive: true });
  rmSync(join(pi.folderPath, "hidden"), { recursive: true });
  await pi.sync();
  await mac.sync();

  expect(readdirSync(mac.folderPath).sort()).toEqual([".trash", "hidden", "new"]);
});

test("a server with another password gets no notes, and the right server gets them later", async () => {
  const strangerServer = startTestServer(undefined, "another-password");
  const pi = new TestDevice(strangerServer);
  pi.write("Secret.md", "secret");
  pi.start();
  await waitFor(() => pi.logs.includes("Connection: wrongPassword"));
  expect(getFilePaths(strangerServer.readDoc("folder")).size).toBe(0);
  pi.stop();

  pi.server = startTestServer();
  pi.start();
  await pi.sync();

  expect([...getFilePaths(pi.server.readDoc("folder")).values()]).toEqual(["Secret.md"]);
});

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 750; attempt++) {
    if (await condition()) {
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error("The condition did not become true in 15 seconds.");
}
