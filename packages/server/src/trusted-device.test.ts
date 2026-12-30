import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceHandshake, type HandshakeResult, RELAY_ANSWER, SYNC_SUBPROTOCOL } from "@obsidian-collab/protocol";
import { startSyncServer } from "./sync-server";

const cleanUps: (() => unknown)[] = [];

afterEach(() => {
  cleanUps.forEach((cleanUp) => cleanUp());
  cleanUps.length = 0;
});

function startRelay(isTrusted: boolean): string {
  const blobFolderPath = mkdtempSync(join(tmpdir(), "collab-trusted-"));
  const database = new Database(":memory:");
  const server = startSyncServer({ port: 0, password: "test-password", database, blobFolderPath, isTrustedDevice: async () => isTrusted });
  cleanUps.push(
    () => server.stop(true),
    () => rmSync(blobFolderPath, { recursive: true }),
  );
  return `localhost:${server.port}`;
}

/** Connects without a password. */
function connect(relayHost: string, headers: Record<string, string> = {}): Promise<HandshakeResult> {
  const socket = new WebSocket(`ws://${relayHost}`, { protocols: [SYNC_SUBPROTOCOL], headers } as unknown as string[]);
  const handshake = new DeviceHandshake({ vaultName: "test", password: "", serverKey: null }, (message) => socket.send(message));
  cleanUps.push(() => socket.close());
  return new Promise((resolve) => {
    socket.onopen = () => handshake.start();
    socket.onmessage = async ({ data }: MessageEvent<string>) => {
      const result = await handshake.readMessage(data);
      if (result !== null) {
        resolve(result);
      }
    };
  });
}

async function connectKind(relayHost: string, headers?: Record<string, string>): Promise<HandshakeResult["kind"]> {
  const { kind } = await connect(relayHost, headers);
  return kind;
}

test("a trusted device syncs without the password, and another device does not", async () => {
  expect(await connectKind(startRelay(true))).toBe("accepted");
  expect(await connectKind(startRelay(false))).toBe("passwordNeeded");
});

test("Obsidian on each platform is trusted, and a website on a trusted device is not", async () => {
  const relayHost = startRelay(true);
  const obsidianOrigins = ["app://obsidian.md", "capacitor://localhost", "http://localhost"];

  const obsidianResults = await Promise.all(obsidianOrigins.map((origin) => connectKind(relayHost, { Origin: origin })));
  const websiteResult = await connectKind(relayHost, { Origin: "https://evil.example" });
  const reboundDomainResult = await connectKind(relayHost, { Host: "evil.example:8787" });

  expect(obsidianResults).toEqual(["accepted", "accepted", "accepted"]);
  expect([websiteResult, reboundDomainResult]).toEqual(["passwordNeeded", "passwordNeeded"]);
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
