import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { RELAY_ANSWER, SYNC_SUBPROTOCOL, WRONG_SECRET_CLOSE_CODE, encodeSyncStep1Frame } from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";

const cleanUps: (() => unknown)[] = [];

afterEach(() => {
  cleanUps.forEach((cleanUp) => cleanUp());
  cleanUps.length = 0;
});

function startRelay(isTrusted: boolean): string {
  const blobFolderPath = mkdtempSync(join(tmpdir(), "collab-trusted-"));
  const database = new Database(":memory:");
  const server = startSyncServer({ port: 0, secret: "test-secret", database, blobFolderPath, isTrustedDevice: async () => isTrusted });
  cleanUps.push(
    () => server.stop(true),
    () => rmSync(blobFolderPath, { recursive: true }),
  );
  return `localhost:${server.port}`;
}

/** Connects without a secret. Resolves with "synced" at the first answer, or with the close code. */
function connect(relayHost: string, headers: Record<string, string> = {}): Promise<"synced" | number> {
  const socket = new WebSocket(`ws://${relayHost}`, { protocols: [SYNC_SUBPROTOCOL], headers } as unknown as string[]);
  cleanUps.push(() => socket.close());
  return new Promise((resolve) => {
    socket.onopen = () => {
      socket.send("");
      socket.send(encodeSyncStep1Frame("folder", new Y.Doc()));
    };
    socket.onmessage = () => resolve("synced");
    socket.onclose = ({ code }) => resolve(code);
  });
}

test("a trusted device syncs without the secret, and another device does not", async () => {
  expect(await connect(startRelay(true))).toBe("synced");
  expect(await connect(startRelay(false))).toBe(WRONG_SECRET_CLOSE_CODE);
});

test("Obsidian on each platform is trusted, and a website on a trusted device is not", async () => {
  const relayHost = startRelay(true);
  const obsidianOrigins = ["app://obsidian.md", "capacitor://localhost", "http://localhost"];

  const obsidianResults = await Promise.all(obsidianOrigins.map((origin) => connect(relayHost, { Origin: origin })));
  const websiteResult = await connect(relayHost, { Origin: "https://evil.example" });
  const reboundDomainResult = await connect(relayHost, { Host: "evil.example:8787" });

  expect(obsidianResults).toEqual(["synced", "synced", "synced"]);
  expect([websiteResult, reboundDomainResult]).toEqual([WRONG_SECRET_CLOSE_CODE, WRONG_SECRET_CLOSE_CODE]);
});

test("a trusted device stores and reads attachments without the secret, and another device does not", async () => {
  const bytes = new TextEncoder().encode("image");
  const blobPath = `/blobs/${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  const trustingRelay = `http://${startRelay(true)}`;
  const otherRelay = `http://${startRelay(false)}`;

  const stored = await fetch(trustingRelay + blobPath, { method: "PUT", body: bytes });
  const read = await fetch(trustingRelay + blobPath);
  const refusedStore = await fetch(otherRelay + blobPath, { method: "PUT", body: bytes });
  const refusedRead = await fetch(trustingRelay + blobPath, { headers: { Host: "evil.example" } });

  expect(stored.ok).toBe(true);
  expect(await read.text()).toBe("image");
  expect([refusedStore.status, refusedRead.status]).toEqual([401, 401]);
});

test("only a trusted device finds the relay and gets the setup link", async () => {
  const relayHost = startRelay(true);

  const relayCheck = await fetch(`http://${relayHost}/relay`);
  const setupPage = await fetch(`http://${relayHost}/`, { headers: { Host: "pi.example.ts.net:8787" } });
  const refusedCheck = await fetch(`http://${startRelay(false)}/relay`);

  expect(await relayCheck.text()).toBe(RELAY_ANSWER);
  expect(await setupPage.text()).toContain('href="obsidian://sync-notes-setup?relay=ws%3A%2F%2Fpi.example.ts.net%3A8787"');
  expect(refusedCheck.status).toBe(403);
});
