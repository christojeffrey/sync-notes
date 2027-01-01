# Sync Notes

Sync a folder of notes between your devices through your own server. Use the Obsidian plugin, or go headless in the terminal.

## Terminal (Linux)

```bash
brew tap christojeffrey/sync-notes https://github.com/christojeffrey/sync-notes
brew install christojeffrey/sync-notes/sync-notes
```

Start the server on one computer:

```bash
sync-notes server on
```

Sync a folder, on the same computer or another one:

```bash
cd ~/Documents/notes
sync-notes setup
```

## Obsidian plugin

1. Install the community plugin **BRAT**.
2. In BRAT, click "Add beta plugin" and enter `https://github.com/christojeffrey/sync-notes`.
3. In the Sync Notes settings, enter a vault name and the server's password.
4. Click "Add address" and enter the server's LAN or Tailscale address.

Use the same vault name on every device. Connect the device that has your notes first, then use an empty vault on the others.

## More

- [Sync details](docs/sync-details.md): conflicts, limits, and how to recover notes
- [Terminal commands](packages/headless/README.md): update, status, and settings
- [Development](docs/development.md): tests and releases
