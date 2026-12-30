import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { RELAY_PORT } from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";
import { readTailscaleName } from "./tailscale";

// The plugin settings also remove outer spaces, because a phone keyboard adds them.
const password = process.env.SYNC_PASSWORD?.trim() ?? "";
if (password === "") {
  console.error("Set SYNC_PASSWORD to the password that each device enters in the plugin settings.");
  process.exit(1);
}

mkdirSync("data/blobs", { recursive: true });
const database = new Database("data/sync.sqlite", { create: true });
database.run("PRAGMA journal_mode = WAL");

startSyncServer({
  port: RELAY_PORT,
  password,
  database,
  blobFolderPath: "data/blobs",
});
console.log(`Sync server listens on ws://localhost:${RELAY_PORT}`);
try {
  console.log(`To set up a phone, open http://${await readTailscaleName()}:${RELAY_PORT} on it.`);
} catch {
  console.log("Tailscale does not run on this computer, so a phone reaches it only at its home network address.");
}
