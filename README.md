# Sync Notes

Sync Notes keeps your Obsidian notes the same on all your devices. The notes go through a small server on a computer of yours that is always on.

You can edit on every device, also offline. A deleted note stays in the `.trash` folder of your other devices.

To set it up, start the server once. Then install the plugin on each device that has Obsidian.

## 1. Start the server

Install [Bun](https://bun.sh) and [Tailscale](https://tailscale.com) on the computer that is always on. Tailscale lets your devices reach the server away from home. You can also [connect without it](docs/sync-details.md#connect-without-tailscale).

Download Sync Notes:

```bash
git clone https://github.com/christojeffrey/sync-notes
cd sync-notes
bun install
```

Choose a long password, and start the server with it:

```bash
SYNC_PASSWORD=pick-a-long-password bun run server
```

Anyone who has this password and can reach the server can read and change your notes.

## 2. Install the Obsidian plugin

Start with the device that has your notes. On each other device, use an empty vault.

1. In Obsidian, install and enable the community plugin BRAT. It installs Sync Notes and keeps it up to date.
2. In the BRAT settings, click "Add beta plugin" and enter `https://github.com/christojeffrey/sync-notes`.
3. Turn on Tailscale on the device.
4. In the Sync Notes settings, enter a vault name and the password of the server. Use the same vault name on every device.
5. Click "Add address", choose your server under "From Tailscale", and click "Add".

On a phone, you can skip step 5. Open the address that the server prints when it starts, and tap "Set up in Obsidian".

To sync a second vault, give it another vault name.

## Sync a folder without Obsidian

The `sync-notes` command syncs a folder on a Linux computer, such as a Raspberry Pi. Install [Homebrew](https://brew.sh), then run:

```bash
brew tap christojeffrey/sync-notes https://github.com/christojeffrey/sync-notes
brew install christojeffrey/sync-notes/sync-notes
```

Go to the folder with your notes and connect it:

```bash
cd ~/Documents/notes
sync-notes setup
```

The [`sync-notes` guide](packages/headless/README.md) shows how to update it, check it, and change its settings.

## More

- [Sync details](docs/sync-details.md): conflicts, limits, and how to recover notes
- [Development](docs/development.md): run the tests, try a change, and publish a version
