import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { addFile, getAttachmentHashes, getFilePaths } from "@obsidian-collab/protocol";
import { startSyncServer } from "@obsidian-collab/server/src/sync-server";
import { BlobClient } from "./blob-client";
import { FolderMirror, TooManyDeletesError } from "./folder-mirror";
import { LocalFolder } from "./local-folder";
import { SyncLoop } from "./sync-loop";
import { SyncedFileStore } from "./synced-file-store";

Object.assign(globalThis, { window: globalThis });

const SECRET = "test-secret";
const cleanups: (() => unknown)[] = [];

afterEach(() => {
  cleanups.reverse().forEach((cleanup) => cleanup());
  cleanups.length = 0;
});

type Relay = { serverUrl: string; readDoc: (docName: string) => Y.Doc; writeDoc: (docName: string, change: (doc: Y.Doc) => void) => void };

function startRelay(): Relay {
  const database = new Database(":memory:");
  const server = startSyncServer({ port: 0, secret: SECRET, database, blobFolderPath: makeFolder() });
  cleanups.push(() => server.stop(true));
  const readDoc = (docName: string) => {
    const doc = new Y.Doc();
    const rows = database.query<{ update: Uint8Array }, [string]>('SELECT "update" FROM doc_updates WHERE doc_id = ? ORDER BY seq').all(docName);
    rows.forEach((row) => Y.applyUpdate(doc, row.update));
    return doc;
  };
  return {
    serverUrl: `ws://localhost:${server.port}`,
    readDoc,
    /** Only before a device connects, because an open room does not read the database again. */
    writeDoc: (docName, change) => {
      const doc = readDoc(docName);
      change(doc);
      database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [docName, Y.encodeStateAsUpdate(doc)]);
    },
  };
}

class TestDevice {
  readonly folderPath = makeFolder();
  readonly logs: string[] = [];
  isDownloadOnly = false;
  private readonly database = new Database(":memory:");
  private folderMirror: FolderMirror | null = null;

  constructor(private readonly relay: Relay) {}

  start(): void {
    const folderMirror = this.makeFolderMirror();
    folderMirror.start();
    cleanups.push(() => folderMirror.stop());
  }

  private makeFolderMirror(): FolderMirror {
    this.folderMirror = new FolderMirror({
      serverUrl: this.relay.serverUrl,
      secret: SECRET,
      localFolder: new LocalFolder(this.folderPath),
      syncedFileStore: new SyncedFileStore(this.database),
      blobClient: new BlobClient(this.relay.serverUrl, SECRET),
      isDownloadOnly: this.isDownloadOnly,
      maxLocalDeletes: 3,
      log: (message) => this.logs.push(message),
    });
    return this.folderMirror;
  }

  /** Syncs like the service does: only when the watcher or the relay reports a change. */
  startLoop(): void {
    const syncLoop = new SyncLoop(this.folderPath, this.makeFolderMirror(), () => this.logs.push("Synced"));
    void syncLoop.run();
    cleanups.push(() => syncLoop.stop());
  }

  stop(): void {
    this.folderMirror!.stop();
  }

  /** Runs passes until the docs of the relay arrived and two full passes are done, which a local delete needs. */
  async sync(): Promise<void> {
    let fullPassCount = 0;
    for (let attempt = 0; attempt < 200 && fullPassCount < 3; attempt++) {
      await Bun.sleep(15);
      if (await this.folderMirror!.syncOnce(true)) {
        fullPassCount++;
      }
    }
    expect(fullPassCount).toBe(3);
    await Bun.sleep(15);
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

function makeFolder(): string {
  const folderPath = mkdtempSync(join(tmpdir(), "collab-headless-"));
  cleanups.push(() => rmSync(folderPath, { recursive: true, force: true }));
  return folderPath;
}

async function startPair(files: Record<string, string>): Promise<{ relay: Relay; pi: TestDevice; mac: TestDevice }> {
  const relay = startRelay();
  const pi = new TestDevice(relay);
  const mac = new TestDevice(relay);
  Object.entries(files).forEach(([path, content]) => mac.write(path, content));
  mac.start();
  await mac.sync();
  pi.start();
  await pi.sync();
  return { relay, pi, mac };
}

test("notes and attachments reach the other device with the same bytes", async () => {
  const relay = startRelay();
  const pi = new TestDevice(relay);
  const mac = new TestDevice(relay);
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
  const { relay, pi, mac } = await startPair({ "edit.md": "one", "move.md": "two", "delete.md": "three", "image.png": "old" });
  const movedFileId = [...getFilePaths(relay.readDoc("folder"))].find(([, path]) => path === "move.md")![0];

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
  expect(getFilePaths(relay.readDoc("folder")).get(movedFileId)).toBe("moved.md");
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
  const { relay, pi } = await startPair({ "note.md": "text", "image.png": "bytes" });
  const folderStateBefore = Y.encodeStateAsUpdate(relay.readDoc("folder"));
  pi.stop();
  pi.logs.length = 0;

  pi.start();
  await pi.sync();

  expect(pi.logs.filter((log) => !log.startsWith("Connection"))).toEqual([]);
  expect(Y.encodeStateAsUpdate(relay.readDoc("folder"))).toEqual(folderStateBefore);
});

test("a local file with the path of a different remote file is kept under a conflict name", async () => {
  const relay = startRelay();
  const mac = new TestDevice(relay);
  mac.write("note.md", "mac text");
  mac.write("same.md", "same text");
  mac.start();
  await mac.sync();
  const pi = new TestDevice(relay);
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

test("an emptied folder stops the sync and deletes nothing on the other device", async () => {
  const { pi, mac } = await startPair({ "1.md": "1", "2.md": "2", "3.md": "3", "4.md": "4" });

  pi.list().forEach((path) => pi.remove(path));

  await expect(pi.sync()).rejects.toBeInstanceOf(TooManyDeletesError);
  await mac.sync();
  expect(mac.list()).toEqual(["1.md", "2.md", "3.md", "4.md"]);
});

test("a download-only device receives files and sends nothing", async () => {
  const relay = startRelay();
  const mac = new TestDevice(relay);
  mac.write("note.md", "mac text");
  mac.write("edited.md", "mac text");
  mac.start();
  await mac.sync();
  const pi = new TestDevice(relay);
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
  const relay = startRelay();
  relay.writeDoc("folder", (folderDoc) => {
    addFile(folderDoc, "../escape.md");
    addFile(folderDoc, ".obsidian/app.md");
  });
  const pi = new TestDevice(relay);

  pi.start();
  await pi.sync();

  expect(existsSync(join(pi.folderPath, "../escape.md"))).toBe(false);
  expect(pi.has(".obsidian/app.md")).toBe(false);
  expect(getFilePaths(relay.readDoc("folder")).size).toBe(2);
});

test("dot files and symbolic links stay on the device", async () => {
  const relay = startRelay();
  const pi = new TestDevice(relay);
  const outsideFolder = makeFolder();
  writeFileSync(join(outsideFolder, "private.md"), "private");
  symlinkSync(outsideFolder, join(pi.folderPath, "linked"));
  symlinkSync(join(outsideFolder, "private.md"), join(pi.folderPath, "linked.md"));
  pi.write(".obsidian/workspace.json", "{}");
  pi.write("note.md", "text");

  pi.start();
  await pi.sync();

  expect([...getFilePaths(relay.readDoc("folder")).values()]).toEqual(["note.md"]);
  expect(getAttachmentHashes(relay.readDoc("folder")).size).toBe(0);
});

test("a note that is not UTF-8 is not sent and stays unchanged", async () => {
  const { pi, mac } = await startPair({ "note.md": "text" });

  pi.write("latin1.md", new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
  await pi.sync();
  await mac.sync();

  expect(mac.list()).toEqual(["note.md"]);
  expect(pi.logs.some((log) => log.startsWith("Failed latin1.md"))).toBe(true);
});

test("the loop sends and receives changes that the watcher and the relay report", async () => {
  const relay = startRelay();
  const pi = new TestDevice(relay);
  const mac = new TestDevice(relay);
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

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 150 && !condition(); attempt++) {
    await Bun.sleep(100);
  }
  expect(condition()).toBe(true);
}
