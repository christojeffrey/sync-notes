import { test } from "bun:test";
import type { App, PluginManifest } from "obsidian";
import { SyncNotesPlugin, type Device, makeDevice, PASSWORD, shareFiles, useTestRelay, waitForAll, waitUntil } from "./devices";

useTestRelay();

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
  const oldPlugin = await loadPlugin(phone, app);
  await waitUntil(() => phone.vault.contents.size === 1);

  oldPlugin.onunload();
  const newPlugin = await loadPlugin(phone, app);

  await waitForAll([laptop, phone], notes);
  newPlugin.onunload();
  await window.syncNotesStop;
});
