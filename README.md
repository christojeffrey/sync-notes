# Sync Notes

Sync Notes is a plugin that syncs your Obsidian notes between your devices. The notes go through a small server that runs on a computer of yours that is always on.

You can edit on every device, also offline. A deleted note stays in the `.trash` folder of your other devices.

## Start the server

Install [Bun](https://bun.sh) and [Tailscale](https://tailscale.com) on the server's computer, then run:

```bash
bun install
```

```bash
SYNC_PASSWORD=pick-a-long-password bun run server
```

Every device needs this password, and anyone who has it can read and change the notes. Tailscale lets your devices reach the server away from home. You can also [connect without it](docs/sync-details.md#connect-without-tailscale).

## Connect a device

1. In Obsidian, install and enable the community plugin BRAT. It installs Sync Notes from here and keeps it up to date.
2. In the BRAT settings, click "Add beta plugin" and enter `https://github.com/christojeffrey/sync-notes`.
3. Turn on Tailscale, and check that Sync Notes is enabled under Community plugins.
4. In the Sync Notes settings, enter the password, and the same vault name on every device.
5. Click "Add address", choose your server under "From Tailscale", and click Add. On a phone, open the address that the server prints when it starts, and tap "Set up in Obsidian".

Start with the device that has your notes, and use an empty vault on each other device. To sync a second vault, give it another vault name.

## More

- [Sync details](docs/sync-details.md): conflicts, limits, and how to recover notes
- [`sync-notes` command](packages/headless/README.md): sync a folder on a Linux computer without Obsidian
- [Development](docs/development.md): run the tests and try the plugin on one computer
