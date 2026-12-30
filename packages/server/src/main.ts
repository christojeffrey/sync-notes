import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { DEFAULT_RELAY_PORT } from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";
import { TailscaleAccount } from "./tailscale";

const secret = process.env.SYNC_SECRET;
if (secret === undefined || secret === "") {
  console.error("Set SYNC_SECRET to the secret that each device enters in the plugin settings.");
  process.exit(1);
}
const port = Number(process.env.PORT ?? DEFAULT_RELAY_PORT);

mkdirSync("data/blobs", { recursive: true });
const database = new Database("data/sync.sqlite", { create: true });
database.run("PRAGMA journal_mode = WAL");

const tailscaleAccount = new TailscaleAccount();
const server = startSyncServer({
  port,
  secret,
  database,
  blobFolderPath: "data/blobs",
  isTrustedDevice: (ipAddress) => tailscaleAccount.isOwnDevice(ipAddress),
});
console.log(`Sync server listens on ws://localhost:${server.port}`);
try {
  const ownName = await tailscaleAccount.readOwnName();
  console.log(`To set up a phone, open http://${ownName}:${server.port} on it.`);
} catch {
  console.log("Tailscale does not run on this computer, so every device needs the secret.");
}
