# Sync a folder without Obsidian

`sync-notes` keeps a folder on a Linux computer in sync with your other devices, in the background. It needs [Bun](https://bun.sh) and systemd, which most Linux computers have.

## Install

Get this repository on that computer, then run in it:

```bash
bun install
```

```bash
cd packages/headless && bun link
```

Keep the repository where it is, because the command runs from there. After you move it, run `bun link`, `sync-notes off` and `sync-notes on`. After an update, run `sync-notes off` and `sync-notes on`, because `on` does not restart a sync that already runs.

## Connect a folder

```bash
cd ~/Documents/notes && sync-notes setup
```

It asks for the vault name, the password and the server addresses, as the plugin does. It suggests the servers that it finds on Tailscale. Enter several addresses in the order in which it should try them.

When both the server and the folder have notes, it asks before it combines them.

## Use it

Run these in the folder. `status` works from anywhere.

| Command | What it does |
|---|---|
| `sync-notes status` | Shows every synced folder, and what is wrong with it. |
| `sync-notes set` | Shows the settings of the folder. |
| `sync-notes set vault-name Personal` | Syncs the folder with another vault. |
| `sync-notes set addresses 192.168.1.20 raspberrypi` | Replaces the addresses, first choice first. |
| `sync-notes set password` | Asks for the new password. |
| `sync-notes set download-only on` | The folder gets every change and sends none. |
| `sync-notes off` | Stops the sync, also after a restart. |
| `sync-notes on` | Starts it again. |
| `sync-notes remove` | Forgets the folder. Your notes stay. |

A change of the vault name, the addresses or the password is checked with the server first. When the server refuses it, nothing changes.

A script can give the answers of `setup`, one on each line of the input.

## What happens in a conflict

- Two edits of one note merge.
- An attachment that changed on two devices keeps both versions, one as `name (conflict).png`.
- A local file whose path another device uses for a different file becomes `name (conflict).md`.
- An edit wins over a delete of the same file.
- A file that another device deleted goes to `.trash` in the folder, with the last text that the server has.
- A file that another device emptied keeps a copy of its old content in `.trash`.
- When all files of the folder are gone (3 or more), they are restored, and nothing is deleted on the other devices.
- When 2 or more files became empty while the client was stopped, their content is restored.
- A file from another device whose path is a folder here becomes `name (conflict)` on every device.

## What does not sync

- Symbolic links, and everything behind them.
- A note larger than 16 MB with its edit history, or an attachment larger than 128 MB. `sync-notes status` shows it.
- A note that is damaged on the server. `sync-notes status` shows it after some time, and the other notes sync.

## Undo a mass delete

Run `sync-notes off` in the folder first. Also stop the device that sent the deletes, or it can send them again.

Then move the files from `.trash` back to their old places and run `sync-notes on`. It sends them as new files to every device.

## Where it keeps its data

- `~/.config/sync-notes`: the settings with the password. Only your user can read them.
- `~/.local/state/sync-notes`: what was synced. Do not restore an older copy of it, because a note that changed since then can get the same text twice.
