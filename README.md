# Obsidian Collab

An Obsidian plugin that syncs a vault, or one folder of it, live between your devices, through a small relay server that you run.

Each device keeps a full copy of the folder in IndexedDB, so you can edit offline. When a device reconnects, its edits merge with the edits of the other devices through Yjs. Typing shows up in the other device's open editor with a cursor that carries the device name.

## What syncs

- Every `.md` note in the shared folder and its subfolders: create, edit, rename, move and delete. Leave the folder setting empty to share the whole vault.
- Notes in a folder whose name starts with a dot, such as `.obsidian` or `.trash`, do not sync.
- Every other file, such as an image or a PDF, syncs as an attachment: the relay keeps its bytes in `packages/server/data/blobs`, named by their SHA-256 hash. When two devices change one attachment at the same time, both versions stay, one as `name (conflict).png`.
- A deleted file goes to the vault's `.trash` folder on the other devices.
- Empty folders do not sync.

## What happens to your files in special cases

- **Two edits of one note** merge. When a program changes the file at the place where another device types at that moment, your file stays as `name (conflict).md`.
- **A new local file at the path of another synced file** becomes `name (conflict)`, and both stay.
- **A note that another device emptied** keeps its old text in `.trash` on this device.
- **Files that disappeared while Obsidian was closed** are deleted on the other devices, unless another device changed them. When more than 20 files, or all notes of a folder with 3 or more notes, are missing, Collab restores them and deletes nothing.
- **A file that cannot be written**, for example because Android refuses `?` in a name, does not stop the others. The status shows how many files failed, and Collab tries them again at the next connection.

## Start the server

You need [Bun](https://bun.sh) 1.3 or later.

```bash
bun install
```

```bash
SYNC_SECRET=pick-a-long-secret bun run server
```

The server listens on port 8787 (set `PORT` to change it) and keeps the notes in `packages/server/data/sync.sqlite`. On a VPS, put Caddy or nginx in front of it for TLS and use a `wss://` URL in the plugin.

Anyone who has the secret can read and change all notes, and the plugin sends the secret as soon as it connects. Use a `wss://` URL or a Tailscale address when a device leaves your home network. With `ws://pi.local:8787`, any computer on a foreign network can answer to that name and receive the secret.

### Recover notes

- **Restoring `sync.sqlite` alone does not undo deletes.** Every device remembers them and sends them to the relay again. Move the files back from a `.trash` folder instead, as the [README of the headless client](packages/headless/README.md#undo-a-mass-delete) shows. The device sends them as new files.
- **When the relay loses its data**, each device sends its notes again when it connects. The headless client also sends the attachments again.
- **When the log says that a doc cannot be loaded**, stop the relay, make a copy of `data/sync.sqlite` with its `-wal` file, and delete the rows of that doc from the table `doc_updates`. Then start the relay. Each device that still has the note sends it again.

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
2. On the first device, set the server URLs, the secret, a device name and the folder to share, or leave the folder empty to share the whole vault. Then click Connect. The plugin uploads the notes.
3. On each other device, use the same server URLs and secret and a new device name. Pick a folder that is empty or does not exist yet, or, for the whole vault, start from a new vault with no notes. The plugin refuses a folder or vault that already has files, because each of them would become a second copy.

On a phone or tablet that you only read on, turn on **Receive only** before you connect. The device then gets every change and sends none. A file that you change on it stays as it is there, and gets no more changes from the other devices.

When a device loses its sync state, for example because its browser storage was cleared or the vault was copied to another device, the plugin refuses to connect while the folder has files, because it would duplicate every note. Move the files to another place, connect, and copy back what is missing.

The server URLs setting takes several addresses of one relay, separated by commas, such as `ws://100.104.9.30:8787, ws://pi.local:8787`. The plugin connects to the first one. When a connection fails, does not open within 5 seconds, or drops, it tries the next one.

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

## Sync a computer without Obsidian

`packages/headless` keeps a plain folder in sync, for example on a Raspberry Pi that has no Obsidian. Its [README](packages/headless/README.md) has the service file and the settings.
