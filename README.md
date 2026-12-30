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
- **A file that you delete**, in Obsidian or in another program, is deleted on every device, also when Obsidian was closed. The other devices keep it in `.trash`. A file that never fully arrived on a device does not count as deleted.
- **When the whole shared folder is gone**, or all of its files (3 or more), Collab sends no deletes and restores the files.
- **An edit wins over a delete**, also when one of the two was made offline.
- **When 2 or more files became empty while Obsidian was closed**, Collab restores their content, because a power loss is more likely than a person. One empty note counts as an edit.
- **A note larger than 16 MB**, with its edit history, does not sync. The other notes do.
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

### Tailscale

When the relay's computer runs [Tailscale](https://tailscale.com), the other devices of the same Tailscale account sync without a secret. The relay asks Tailscale which account a connecting device belongs to. MagicDNS must be on in Tailscale, which is the default.

- **Every device that is signed in to that account can read and change all notes**, also a work computer. Remove a lost device in the Tailscale admin console.
- A tagged device, a device that another person shares with you, and the relay's own computer still need the secret. The headless client on the relay's computer is such a case.
- A website that is open on one of your devices cannot use the relay, because the relay accepts only Obsidian and programs that are not browsers.
- Turn Tailscale on before you connect. The plugin does not check that the computer that answers is your relay, so on a hostile network without Tailscale another computer could answer to its name.

### The secret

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
2. Open Settings, then Collab, and fill in the relay:
   - **On a computer with Tailscale**, the plugin finds the relay by itself when it listens on port 8787.
   - **On a phone or tablet with Tailscale**, open `http://<name of the relay's computer>:8787` in the browser and tap "Set up in Obsidian". The relay prints this address when it starts.
   - **Without Tailscale**, enter the relay address and the secret.
3. On the first device, pick the folder to share, or leave it empty to share the whole vault. Then click Connect. The plugin uploads the notes.
4. On each other device, fill in the relay and click Connect. Pick a folder that is empty or does not exist yet, or, for the whole vault, start from a new vault with no notes. The plugin refuses a folder or vault that already has files, because each of them would become a second copy.

On a phone or tablet that you only read on, turn on **Receive only** before you connect. The device then gets every change and sends none. A file that you change on it stays as it is there, and gets no more changes from the other devices.

When a device loses its sync state, for example because its browser storage was cleared or the vault was copied to another device, the plugin refuses to connect while the folder has files, because it would duplicate every note. Move the files to another place, connect, and copy back what is missing.

The Relay address setting takes several addresses of one relay, separated by commas, such as `ws://100.104.9.30:8787, ws://pi.local:8787`. The plugin connects to the first one. When a connection fails, does not open within 5 seconds, or drops, it tries the next one.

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
