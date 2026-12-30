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
| `MAX_LOCAL_DELETES` | The sync stops when more synced files than this disappear from the folder or become empty in 10 minutes, and sends the rest of these changes to no device. The default is 20. |
| `MAX_REMOTE_DELETES` | The sync stops when other devices delete or empty more files than this in 10 minutes, and leaves the rest of these files as they are. The default is 20. |

After such a stop the service exits with code 2 and does not start again by itself. The journal shows the reason. If the changes are correct, start the service once with a higher limit, then set the limit back.

## What happens in a conflict

- Two edits of one note merge.
- An attachment that changed on two devices keeps both versions, one as `name (conflict).png`.
- A local file whose path another device uses for a different file becomes `name (conflict).md`.
- An edit wins over a delete of the same file.
- A file that another device deleted goes to `.trash` in the folder, with the last text that the relay has.
- A file that another device emptied keeps a copy of its old content in `.trash`.
- A file from another device whose path is a folder here becomes `name (conflict)` on every device.

## What does not sync

- Symbolic links, and everything behind them.
- A note larger than 16 MB with its edit history, or an attachment larger than 128 MB. The journal shows it.
- A note that is damaged on the relay. The journal shows it after some time, and the other notes sync.

## Undo a mass delete

Stop the service first: `systemctl --user stop collab-headless`. Also stop the device that sent the deletes, or it can send them again.

- **The files are in `.trash`:** move them back to their old places and start the service. It sends them as new files to every device.
- **The service stopped because of `MAX_REMOTE_DELETES`:** the files are still in the folder. Move the state file (`STATE_PATH`, with its `-wal` and `-shm` files) away and start the service. It sends each file that the relay does not have. A note that another device emptied stays empty, and its text comes back as `name (conflict).md`.

Do not restore an older copy of the state file. A note that changed since then can get the same text twice. Move the state file away instead.
