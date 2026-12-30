import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { startSyncServer } from "./sync-server";

const secret = process.env.SYNC_SECRET;
if (secret === undefined || secret === "") {
  console.error("Set SYNC_SECRET to the secret that each device enters in the plugin settings.");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8787);

mkdirSync("data/blobs", { recursive: true });
const database = new Database("data/sync.sqlite", { create: true });
database.run("PRAGMA journal_mode = WAL");

const server = startSyncServer({ port, secret, database, blobFolderPath: "data/blobs" });
console.log(`Sync server listens on ws://localhost:${server.port}`);
