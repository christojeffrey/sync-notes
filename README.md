# Sync Notes

Sync Notes is a plugin that syncs your Obsidian notes between your devices. The notes go through a relay, a small server that runs on a computer of yours that is always on.

You can edit on every device, also offline. A deleted note stays in the `.trash` folder of your other devices.

## Start the relay

Install [Bun](https://bun.sh) and [Tailscale](https://tailscale.com) on the relay's computer, then run:

```bash
bun install
```

```bash
SYNC_SECRET=pick-a-long-secret bun run server
```

Every device in your Tailscale account can read and change the notes. The secret is for [devices without Tailscale](docs/sync-details.md#connect-without-tailscale).

## Connect a device

1. Run `bun run build:plugin`. It builds the plugin in `packages/plugin`.
2. Create the folder `.obsidian/plugins/sync-notes/` in your vault. Copy `main.js` and `manifest.json` from the plugin package into it.
3. Turn on Tailscale, and enable Sync Notes in Obsidian under Community plugins.
4. On a computer, open the Sync Notes settings. The plugin finds the relay by itself. On a phone, open the address that the relay prints when it starts, and tap "Set up in Obsidian".
5. Click Connect. Start with the device that has your notes, and use an empty vault on each other device.

## More

- [Sync details](docs/sync-details.md): conflicts, limits, and how to recover notes
- [Headless client](packages/headless/README.md): sync a computer without Obsidian
- [Development](docs/development.md): run the tests and try the plugin on one computer
