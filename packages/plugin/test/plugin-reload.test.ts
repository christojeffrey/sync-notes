import { expect, test } from "bun:test";
import type { App, PluginManifest } from "obsidian";
import { SyncNotesPlugin, type Device, makeDevice, PASSWORD, readServer, readServerKey, shareFiles, useTestServer, waitForAll, waitUntil } from "./devices";

useTestServer();

const manifest: PluginManifest = { id: "sync-notes", name: "Sync Notes", version: "0", minAppVersion: "0", author: "", description: "" };

function makeApp({ vault }: Device): App {
  return {
    ...vault.app,
    vault,
    secretStorage: { getSecret: () => PASSWORD },
    workspace: { on: () => ({}), onLayoutReady: (startSync: () => void) => startSync(), getLeavesOfType: () => [] },
  } as unknown as App;
}

async function loadPlugin(device: Device, app: App): Promise<InstanceType<typeof SyncNotesPlugin>> {
  const plugin = new SyncNotesPlugin(app, manifest);
  plugin.loadData = async () => device.settings;
  await plugin.onload();
  return plugin;
}

test("a plugin that is updated while it writes a note finishes the write before the new version reads the folder", async () => {
  const notes = { "Plan.md": "The whole plan" };
  const laptop = await shareFiles(notes);
  const phone = makeDevice();
  const createNote = phone.vault.create.bind(phone.vault);
  phone.vault.create = async (path, text) => {
    phone.vault.putFile(path, text.slice(0, 3));
    await Bun.sleep(300);
    phone.vault.removeFile(path);
    await createNote(path, text);
  };
  const app = makeApp(phone);
  phone.settings.serverKey = await readServerKey(phone.settings.serverUrls[0]!);
  const oldPlugin = await loadPlugin(phone, app);
  await waitUntil(() => phone.vault.contents.size === 1);

  oldPlugin.onunload();
  const newPlugin = await loadPlugin(phone, app);

  await waitForAll([laptop, phone], notes);
  newPlugin.onunload();
  await window.syncNotesStop;
});

test("an address from an older version, which has no server key, is not used", async () => {
  const laptop = makeDevice({ "Plan.md": "The plan" });

  const plugin = await loadPlugin(laptop, makeApp(laptop));
  await Bun.sleep(300);

  expect(plugin.settings.serverUrls).toEqual([]);
  expect(readServer()).toEqual({});
  plugin.onunload();
  await window.syncNotesStop;
});

test("a device that was set to download only before the setting had its present name stays download-only", async () => {
  const phone = makeDevice({ "Phone.md": "Only on the phone" });
  const oldSettings: Record<string, unknown> = { ...phone.settings, isReceiveOnly: true };
  delete oldSettings.isDownloadOnly;
  const plugin = new SyncNotesPlugin(makeApp(phone), manifest);
  plugin.loadData = async () => oldSettings;

  await plugin.onload();

  expect(plugin.settings.isDownloadOnly).toBe(true);
  plugin.onunload();
  await window.syncNotesStop;
});
