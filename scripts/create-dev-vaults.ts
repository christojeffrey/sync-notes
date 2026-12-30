import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repositoryPath = resolve(import.meta.dir, "..");
const pluginPath = join(repositoryPath, "packages/plugin");
const devVaults = [
  { folderName: "vault-a", deviceName: "Vault A", welcomeNote: "# Welcome\n\nType here and watch Vault B.\n" },
  { folderName: "vault-b", deviceName: "Vault B", welcomeNote: null },
];

for (const devVault of devVaults) {
  const vaultPath = join(repositoryPath, "dev", devVault.folderName);
  if (existsSync(vaultPath)) {
    console.log(`${vaultPath} exists, so it stays as it is.`);
    continue;
  }
  const installedPluginPath = join(vaultPath, ".obsidian/plugins/sync-notes");
  mkdirSync(installedPluginPath, { recursive: true });
  symlinkSync(join(pluginPath, "main.js"), join(installedPluginPath, "main.js"));
  symlinkSync(join(pluginPath, "manifest.json"), join(installedPluginPath, "manifest.json"));
  writeFileSync(join(vaultPath, ".obsidian/community-plugins.json"), JSON.stringify(["sync-notes"]));
  const pluginSettings = { serverUrls: ["ws://localhost:8787"], deviceName: devVault.deviceName, folderPath: "Shared", hasJoined: false };
  writeFileSync(join(installedPluginPath, "data.json"), JSON.stringify(pluginSettings, null, 2));
  if (devVault.welcomeNote !== null) {
    mkdirSync(join(vaultPath, "Shared"));
    writeFileSync(join(vaultPath, "Shared/Welcome.md"), devVault.welcomeNote);
  }
  console.log(`Created ${vaultPath}`);
}
