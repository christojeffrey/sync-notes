import { expect, spyOn, test } from "bun:test";
import type { App, PluginManifest } from "obsidian";
import { SyncNotesPlugin, findRelayUrls, makeDevice, relayTrust, shareFiles, startSync, useTestRelay, waitForDevice, waitUntil } from "./devices";
import { Notice } from "./fake-obsidian";

useTestRelay();

const OWN_USER = 1;
const files = { "Plan.md": "The plan", "photo.png": "pixels" };

function makePlugin(): { plugin: InstanceType<typeof SyncNotesPlugin>; openedTabs: string[] } {
  const openedTabs: string[] = [];
  const app = {
    setting: { open: () => {}, openTabById: (tabId: string) => openedTabs.push(tabId) },
    vault: { getName: () => "Work" },
    workspace: { on: () => ({}), onLayoutReady: () => {} },
  } as unknown as App;
  const plugin = new SyncNotesPlugin(app, { id: "sync-notes" } as PluginManifest);
  plugin.loadData = async () => null;
  return { plugin, openedTabs };
}

function openSetupLink(plugin: InstanceType<typeof SyncNotesPlugin>, relay: string): void {
  const { protocolHandlers } = plugin as unknown as { protocolHandlers: Map<string, (parameters: { relay: string }) => void> };
  protocolHandlers.get("sync-notes-setup")!({ relay });
}

test("a device that the relay trusts gets notes and attachments without a password", async () => {
  await shareFiles(files);
  relayTrust.isDeviceTrusted = true;
  const phone = makeDevice();
  phone.password = "";

  startSync(phone);

  await waitForDevice(phone, files);
});

test("a device without a password connects by itself when the relay starts to trust it", async () => {
  await shareFiles(files);
  const phone = makeDevice();
  phone.password = "";
  startSync(phone);
  await waitUntil(() => phone.statuses.some(({ kind }) => kind === "passwordNeeded"));
  expect(phone.vault.contents.size).toBe(0);

  relayTrust.isDeviceTrusted = true;

  await waitForDevice(phone, files);
});

test("only an online device of the same account that answers as a relay is found", async () => {
  const askedHosts: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    const { hostname } = new URL(url);
    askedHosts.push(hostname);
    return hostname.startsWith("printer") ? new Response("hello") : new Response("sync-notes relay");
  }) as unknown as typeof fetch);
  const makeTailscaleDevice = (name: string, UserID = OWN_USER, Online = true) => ({ DNSName: `${name}.example.ts.net.`, UserID, Online });

  const relayUrls = await findRelayUrls(async () => ({
    Self: makeTailscaleDevice("mac"),
    Peer: {
      a: makeTailscaleDevice("pi"),
      b: makeTailscaleDevice("printer"),
      c: makeTailscaleDevice("friend", 2),
      d: makeTailscaleDevice("old-pi", OWN_USER, false),
    },
  }));
  fetchSpy.mockRestore();

  expect(relayUrls).toEqual(["ws://pi.example.ts.net:8787"]);
  expect(askedHosts.sort()).toEqual(["pi.example.ts.net", "printer.example.ts.net"]);
});

test("a setup link fills in the address and opens the settings, but adds nothing", async () => {
  const { plugin, openedTabs } = makePlugin();
  let isSaved = false;
  plugin.saveData = async () => void (isSaved = true);
  await plugin.onload();

  openSetupLink(plugin, "ws://pi.example.ts.net:8787");

  expect(plugin.settingTab.addAddressForm!.address).toBe("pi.example.ts.net");
  expect(plugin.settings.serverUrls).toEqual([]);
  expect(openedTabs).toEqual(["sync-notes"]);
  expect(isSaved).toBe(false);
});

test("a setup link to a computer outside Tailscale changes nothing", async () => {
  const { plugin, openedTabs } = makePlugin();
  await plugin.onload();
  const refusedUrls = [
    "ws://evil.example:8787",
    "wss://funnel.example.ts.net",
    "ws://pi.example.ts.net@evil.example",
    "ws://100.64.0.1:8787",
    "nonsense",
  ];

  refusedUrls.forEach((refusedUrl) => openSetupLink(plugin, refusedUrl));

  expect(plugin.settings.serverUrls).toEqual([]);
  expect(openedTabs).toEqual([]);
  expect(Notice.messages.length).toBe(refusedUrls.length);
});

test("a new device has a device name and a vault name before the person enters one", async () => {
  const { plugin } = makePlugin();

  await plugin.onload();

  expect(plugin.settings.deviceName).toBe("Phone");
  expect(plugin.settings.vaultName).toBe("Work");
});
