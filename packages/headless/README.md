# Collab headless

Keeps a folder on a computer without Obsidian in sync with the relay, as the plugin does inside Obsidian. It syncs when a file or a note changes, and scans the whole folder every 5 minutes.

## Run it as a service

Save this as `~/.config/systemd/user/collab-headless.service`. `relay.env` holds `SYNC_SECRET`.

```ini
[Unit]
Description=Collab folder sync without Obsidian
After=collab-relay.service

[Service]
WorkingDirectory=%h/projects/obsidian-collab/packages/headless
EnvironmentFile=%h/.config/collab/relay.env
Environment=SERVER_URL=ws://localhost:8787
Environment=FOLDER_PATH=%h/Documents/obsidian/projects
Environment=STATE_PATH=%h/.local/state/collab-headless/state.sqlite
ExecStart=%h/.bun/bin/bun src/main.ts
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=2

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now collab-headless
```

```bash
journalctl --user -u collab-headless -f
```

## Settings

| Variable | Use |
|---|---|
| `DOWNLOAD_ONLY=1` | Files follow the relay, and no local change is sent. |
| `MAX_LOCAL_DELETES` | The sync stops when more synced files than this are missing at once, and deletes nothing on the other devices. The default is 20. |

## What happens in a conflict

- Two edits of one note merge.
- An attachment that changed on two devices keeps both versions, one as `name (conflict).png`.
- A local file whose path another device uses for a different file becomes `name (conflict).md`.
- An edit wins over a delete of the same file.
- A file that another device deleted goes to `.trash` in the folder.
