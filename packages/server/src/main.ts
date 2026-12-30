import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { RELAY_PORT } from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";
import { TailscaleAccount } from "./tailscale";

const password = process.env.SYNC_PASSWORD;
if (password === undefined || password === "") {
  console.error("Set SYNC_PASSWORD to the password that each device enters in the plugin settings.");
  process.exit(1);
}

mkdirSync("data/blobs", { recursive: true });
const database = new Database("data/sync.sqlite", { create: true });
database.run("PRAGMA journal_mode = WAL");

const tailscaleAccount = new TailscaleAccount();
startSyncServer({
  port: RELAY_PORT,
  password,
  database,
  blobFolderPath: "data/blobs",
  isTrustedDevice: (ipAddress) => tailscaleAccount.isOwnDevice(ipAddress),
});
console.log(`Sync server listens on ws://localhost:${RELAY_PORT}`);
try {
  const ownName = await tailscaleAccount.readOwnName();
  console.log(`To set up a phone, open http://${ownName}:${RELAY_PORT} on it.`);
} catch {
  console.log("Tailscale does not run on this computer, so every device needs the password.");
}
