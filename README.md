# Obsidian Collab

Obsidian Collab is an Obsidian plugin that syncs your notes live between your devices. You run the relay, a small server that every device connects to.

You can share the whole vault or one folder of it. When you type on your laptop, the text and your cursor appear in the open note on your phone. You can also edit offline, and the plugin merges your edits when the device reconnects.

Keep a separate backup, because Collab keeps no history of text that you overwrite.

## Start the relay

You need [Bun](https://bun.sh) 1.3 or later.

```bash
bun install
```

```bash
SYNC_SECRET=pick-a-long-secret bun run server
```

The relay listens on port 8787 and keeps the notes in `packages/server/data`. Set `PORT` to use another port.

Anyone who has the secret can read and change all notes. Outside your home network, connect through Tailscale or a `wss://` address, because the plugin sends the secret as soon as it connects.

With [Tailscale](https://tailscale.com) on the relay's computer, your other devices connect without the secret. **Every device that is signed in to your Tailscale account can then read and change all notes**, also a work computer.

## Connect your devices

1. Run `bun run build:plugin`.
2. In each vault, create the folder `.obsidian/plugins/collab/`. Copy `main.js` and `manifest.json` into it. Both files are in `packages/plugin`. Then enable Collab under Community plugins.
3. Open Settings, then Collab, and fill in the relay:
   - On a computer with Tailscale, the plugin finds the relay by itself on port 8787.
   - On a phone with Tailscale, open `http://<name of the relay's computer>:8787` in the browser and tap "Set up in Obsidian".
   - Without Tailscale, enter the relay address and the secret.
4. On the first device, pick the folder to share, or leave it empty to share the whole vault. Click Connect.
5. On each other device, pick an empty folder or use a new vault, and click Connect. The plugin refuses a folder that already has files, because it would duplicate them.

To sync a computer without Obsidian, such as a Raspberry Pi, use the [headless client](packages/headless/README.md).

## What happens to your files

| You do this | Collab does this |
|---|---|
| Edit one note on two devices | Merges both edits |
| Change one image on two devices | Keeps both, one as `name (conflict).png` |
| Delete a file, in Obsidian or in another program | Deletes it everywhere, and the other devices keep a copy in `.trash` |
| Edit a note on one device and delete it on another | Keeps the edited note |
| Move or lose the whole shared folder | Deletes nothing, and restores the files |

Folders that start with a dot, empty folders, and notes larger than 16 MB do not sync.

[Sync details](docs/sync-details.md) has the rarer cases, the Tailscale limits, and the steps to recover notes.

## Develop

```bash
bun test
```

```bash
bun run lint && bun run typecheck
```

To try the plugin with two vaults on one computer:

1. Run `bun run build:plugin`, then `bun run dev:vaults`.
2. Start the relay with `SYNC_SECRET=dev-secret bun run server`.
3. Open `dev/vault-a` and `dev/vault-b` in Obsidian.
4. In each vault, enter `dev-secret` in the Collab settings and click Connect.

| Package | Contents |
|---|---|
| `packages/protocol` | The messages and the sync rules that the other packages share |
| `packages/server` | The relay |
| `packages/plugin` | The Obsidian plugin |
| `packages/headless` | The client for a computer without Obsidian |
