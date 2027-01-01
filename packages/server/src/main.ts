import { SERVER_PORT } from "@sync-notes/protocol";
import { startStoredServer } from "./stored-server";

/** The server for trying a change. People start theirs with `sync-notes server on`. */
const password = process.env.SYNC_PASSWORD?.trim() ?? "";
if (password === "") {
  console.error("Set SYNC_PASSWORD to the password that each device enters.");
  process.exit(1);
}
startStoredServer(SERVER_PORT, password, "data");
console.log(`Sync server listens on ws://localhost:${SERVER_PORT}`);
