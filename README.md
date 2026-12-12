# Obsidian Collab

An Obsidian plugin that syncs one vault folder live between your devices, through a small relay server that you run.

Each device keeps a full copy of the folder in IndexedDB, so you can edit offline. When a device reconnects, its edits merge with the edits of the other devices through Yjs. Typing shows up in the other device's open editor with a cursor that carries the device name.

## What syncs

- Every `.md` note in the shared folder and its subfolders: create, edit, rename, move and delete.
- A deleted note goes to the vault's `.trash` folder on the other devices.
- Attachments, other file types and empty folders do not sync.

## Start the server

You need [Bun](https://bun.sh) 1.3 or later.

```bash
bun install
```

```bash
SYNC_SECRET=pick-a-long-secret bun run server
```

The server listens on port 8787 (set `PORT` to change it) and keeps the notes in `packages/server/data/sync.sqlite`. On a VPS, put Caddy or nginx in front of it for TLS and use a `wss://` URL in the plugin.

## Try it with two vaults on one computer

1. Build the plugin and create two test vaults. Vault A has the note `Shared/Welcome.md`, and Vault B is empty.

```bash
bun run build:plugin
```

```bash
bun run dev:vaults
```

2. Start the server with the secret `dev-secret`.

```bash
SYNC_SECRET=dev-secret bun run server
```

3. In Obsidian, choose "Open folder as vault" and open `dev/vault-a`. Trust the author of the plugin when Obsidian asks.
4. Open Settings, then Collab. Enter `dev-secret` as the secret and click Connect. The other fields are already filled in.
5. Do steps 3 and 4 for `dev/vault-b`. `Shared/Welcome.md` appears in Vault B.
6. Open `Shared/Welcome.md` in both windows and type in one. The text and a cursor labeled "Vault A" or "Vault B" appear in the other window.

## Use it on your own devices

1. In each vault, create the folder `.obsidian/plugins/collab/`. Copy `main.js` and `manifest.json` from the plugin package into it, and enable Collab under Community plugins.
2. On the first device, set the server URL, the secret, a device name and the folder to share, then click Connect. The plugin uploads the notes of that folder.
3. On each other device, use the same server URL and secret and a new device name. Pick a folder that is empty or does not exist yet. The plugin refuses a folder that already has notes, because two copies of one note would merge into doubled text.

Obsidian keeps the secret in its secret storage, not in the vault, so a vault sync tool does not copy it.

## Develop

```bash
bun test
```

```bash
bun run lint
```

```bash
bun run typecheck
```

`bun run --cwd packages/plugin dev` rebuilds `main.js` on each change. Reload the plugin in Obsidian after a rebuild.

| Package | Contents |
|---|---|
| `packages/protocol` | The message frames, the folder doc (file id to path), the disk plan and the text diff |
| `packages/server` | The relay: secret check, one Yjs doc per room, updates stored in SQLite |
| `packages/plugin` | The Obsidian plugin: WebSocket connection, folder sync, editor binding |
