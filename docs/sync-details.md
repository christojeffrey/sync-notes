# Sync details

This page has the rarer cases of Sync Notes. The [README](../README.md) has the setup and the common cases.

## Connect without Tailscale

Add the server's address, such as `192.168.1.20`, in the Sync Notes settings.

Outside your home network, use a `wss://` address, because the notes are not encrypted on the way without it. On a VPS, put Caddy or nginx in front of the server for TLS.

## Recover notes

To get deleted notes back, move them out of a `.trash` folder. The device sends them as new files. The headless client's README shows [how to undo a mass delete](../packages/headless/README.md#undo-a-mass-delete).

Restoring the server's database `sync.sqlite` alone does not undo deletes. Every device remembers the deletes and sends them to the server again.

When the server loses its database, it is a new server for your devices, and they refuse it. Remove every address on each device and add it again. In a folder without Obsidian, run `sync-notes set addresses` with the same addresses.

Each device then sends its notes again. The headless client also sends the attachments again.

When the server's log says that a doc cannot be loaded, repair the database:

1. Stop the server.
2. Copy `packages/server/data/sync.sqlite` and its `-wal` file to another place.
3. Delete the rows of that doc from the table `doc_updates`.
4. Start the server. Each device that still has the note sends it again.

## Share one folder

Sync Notes syncs the whole vault. To sync one folder, enter it under "Folder to sync" in "More options" before you add an address.

## Conflicts and special files

- When two devices edit one note, Sync Notes merges both edits. When both change one image, Sync Notes keeps both, one as `name (conflict).png`.
- When one device edits a note and another deletes it, the edited note stays.
- When a program changes a file at the place where another device types at that moment, your file stays as `name (conflict).md`.
- When you create a file at the path of another synced file, your file becomes `name (conflict)`, and both stay.
- When another device empties a note, this device keeps the old text in `.trash`.
- When 2 or more files became empty while Obsidian was closed, Sync Notes restores their content. One empty note counts as your edit.
- When all files of the synced folder are gone (3 or more), Sync Notes restores them and sends no deletes.
- When a file never fully arrived on a device, its absence does not count as a delete.
- When a device cannot write a file, the other files still sync. For example, Android refuses `?` in a name. The status shows how many files failed, and Sync Notes tries them again at the next connection.
- A note larger than 16 MB, with its edit history, does not sync. Empty folders and folders that start with a dot do not sync either.
- When another device empties a folder, the empty folder goes away on this device too. The plugin moves it to `.trash`.

## Download only

Turn on "Download only" in "More options" before you add an address on a device that you only read on. The device gets every change and sends none. When you change a file on it, that file stays as it is and gets no more changes from the other devices.

## The plugin refuses to connect

A device can lose its sync state, for example when its browser storage is cleared or the vault is copied to another device. The plugin then refuses to connect while the folder has files, because it would duplicate every note.

It also refuses when the new vault name already has notes on the server. The same holds when you move to a server with other notes.

Move the files to another place, connect, and copy back what is missing.

## Several addresses

One server can have several addresses, such as its home network address and its Tailscale name. Drag them into the order in which the plugin tries them.

When an address does not answer within 5 seconds, the plugin tries the next one. After a lost connection it starts at the first one again.

All addresses must lead to the same server. The plugin remembers the server's key and refuses any other server. To move to another server, remove every address first.

## Security

The plugin never sends the password. The device and the server each prove that they know it. Choose a long password, because a computer that answers in place of your server can try to guess it.

When you lose a device, start the server with a new password and enter it on your other devices.

Obsidian keeps the password in its secret storage and not in the vault, so a vault sync tool does not copy it.
