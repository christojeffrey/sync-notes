# Terminal commands

## Update

```bash
brew upgrade sync-notes
sync-notes restart
```

## Sync a folder

Run these in the folder. `status` works from anywhere.

| Command | What it does |
|---|---|
| `sync-notes setup` | Connects the folder. |
| `sync-notes status` | Shows every synced folder and its problems. |
| `sync-notes on` | Starts the sync. |
| `sync-notes off` | Stops the sync. |
| `sync-notes remove` | Forgets the folder. Your notes stay. |

## Change a setting

| Command | What it does |
|---|---|
| `sync-notes set` | Shows the settings. |
| `sync-notes set vault-name Personal` | Syncs the folder with another vault. |
| `sync-notes set addresses 192.168.1.20 raspberrypi` | Tries these addresses, in this order. |
| `sync-notes set password` | Asks for the new password. |
| `sync-notes set download-only on` | Gets changes, but sends none. |

If the server refuses a new value, nothing changes.

## Run the server

| Command | What it does |
|---|---|
| `sync-notes server on` | Starts the server. The first time, it asks you to choose a password. |
| `sync-notes server off` | Stops the server. |
| `sync-notes server status` | Shows the server's addresses. |
| `sync-notes server password` | Changes the password. Enter it on each device too. |

## Where the files are

- `~/.config/sync-notes`: settings and passwords. Only your user can read them.
- `~/.local/share/sync-notes`: the server's copy of your notes. Back up this folder while the server is off.
- `~/.local/state/sync-notes`: what each folder has synced. Don't restore an old copy, because text can then appear twice.
