# Headless client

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

The service exits with code 2 and does not start again by itself when the relay refuses the secret, a setting is missing, or the shared folder does not exist. The journal shows the reason.

## What happens in a conflict

- Two edits of one note merge.
- An attachment that changed on two devices keeps both versions, one as `name (conflict).png`.
- A local file whose path another device uses for a different file becomes `name (conflict).md`.
- An edit wins over a delete of the same file.
- A file that another device deleted goes to `.trash` in the folder, with the last text that the relay has.
- A file that another device emptied keeps a copy of its old content in `.trash`.
- When all files of the folder are gone (3 or more), they are restored, and nothing is deleted on the other devices.
- When 2 or more files became empty while the client was stopped, their content is restored.
- A file from another device whose path is a folder here becomes `name (conflict)` on every device.

## What does not sync

- Symbolic links, and everything behind them.
- A note larger than 16 MB with its edit history, or an attachment larger than 128 MB. The journal shows it.
- A note that is damaged on the relay. The journal shows it after some time, and the other notes sync.

## Undo a mass delete

Stop the service first: `systemctl --user stop collab-headless`. Also stop the device that sent the deletes, or it can send them again.

Then move the files from `.trash` back to their old places and start the service. It sends them as new files to every device.

Do not restore an older copy of the state file. A note that changed since then can get the same text twice. Move the state file away instead.
