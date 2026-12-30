# Sync details

This page has the rarer cases of Sync Notes. The [README](../README.md) has the setup and the common cases.

## Connect without Tailscale

Add the server's address, such as `192.168.1.20`, in the Sync Notes settings. The plugin asks for the password when the server needs it. Anyone who has the password can read and change all notes.

Outside your home network, use a `wss://` address, because the notes are not encrypted on the way without it. On a VPS, put Caddy or nginx in front of the server for TLS.

## Recover notes

To get deleted notes back, move them out of a `.trash` folder. The device sends them as new files. The headless client's README shows [how to undo a mass delete](../packages/headless/README.md#undo-a-mass-delete).

Restoring the server's database `sync.sqlite` alone does not undo deletes. Every device remembers the deletes and sends them to the server again.

When the server loses its database, it is a new server for your devices, and they refuse it. Remove every address on each device and add it again.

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

## Download only

Turn on "Download only" in "More options" before you add an address on a device that you only read on. The device gets every change and sends none. When you change a file on it, that file stays as it is and gets no more changes from the other devices.

## The plugin refuses to connect

A device can lose its sync state, for example when its browser storage is cleared or the vault is copied to another device. The plugin then refuses to connect while the folder has files, because it would duplicate every note. It also refuses when you change the vault name to one that already has notes on the server, or when you move to a server with other notes.

Move the files to another place, connect, and copy back what is missing.

## Several addresses

One server can have several addresses, such as its home network address and its Tailscale name. Drag them into the order in which the plugin tries them.

When an address does not answer within 5 seconds, the plugin tries the next one. After a lost connection it starts at the first one again.

All addresses must lead to the same server. The plugin remembers the server's key and refuses any other server. To move to another server, remove every address first.

## Security

The server asks Tailscale which account a connecting device belongs to. This needs MagicDNS, which is on by default in Tailscale. Delete a lost device in the Tailscale admin console.

These devices still need the password:

- the server's own computer, for example for the headless client
- a device with a Tailscale tag
- a device that another person shares with you

The plugin never sends the password. The device and the server each prove that they know it. When you add the first address and the server asks for no password, the plugin trusts the server that answers, so turn Tailscale on first.

The server refuses websites, so a page that is open on one of your devices cannot read your notes.

Obsidian keeps the password in its secret storage and not in the vault, so a vault sync tool does not copy it.
