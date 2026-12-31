import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_ANSWER } from "@sync-notes/protocol";
import { startSyncServer } from "./sync-server";

test("the setup page has a link at the Tailscale name, and the address to type at any other one", async () => {
  const blobFolderPath = mkdtempSync(join(tmpdir(), "sync-notes-setup-"));
  const server = startSyncServer({ port: 0, password: "test-password", database: new Database(":memory:"), blobFolderPath });
  const readPage = (Host: string) => fetch(`http://localhost:${server.port}/`, { headers: { Host } }).then((response) => response.text());

  const check = await fetch(`http://localhost:${server.port}/relay`).then((response) => response.text());
  const tailscalePage = await readPage("pi.example.ts.net:8787");
  const homePage = await readPage("192.168.1.20:8787");
  await server.stop(true);
  rmSync(blobFolderPath, { recursive: true });

  expect(check).toBe(SERVER_ANSWER);
  expect(tailscalePage).toContain('href="obsidian://sync-notes-setup?relay=ws%3A%2F%2Fpi.example.ts.net%3A8787"');
  expect(homePage).not.toContain("obsidian://");
  expect(homePage).toContain("192.168.1.20:8787");
});
