# Sync details

This page has the rarer cases of Obsidian Collab. The [README](../README.md) has the setup and the common cases.

## Recover notes

To get deleted notes back, move them out of a `.trash` folder. The device sends them as new files. The headless client's README shows [how to undo a mass delete](../packages/headless/README.md#undo-a-mass-delete).

Restoring the relay's database `sync.sqlite` alone does not undo deletes. Every device remembers the deletes and sends them to the relay again.

When the relay loses its data, each device sends its notes again when it connects. The headless client also sends the attachments again.

When the relay's log says that a doc cannot be loaded, repair the database:

1. Stop the relay.
2. Copy `packages/server/data/sync.sqlite` and its `-wal` file to another place.
3. Delete the rows of that doc from the table `doc_updates`.
4. Start the relay. Each device that still has the note sends it again.

## Conflicts and special files

- When a program changes a file at the place where another device types at that moment, your file stays as `name (conflict).md`.
- When you create a file at the path of another synced file, your file becomes `name (conflict)`, and both stay.
- When another device empties a note, this device keeps the old text in `.trash`.
- When 2 or more files became empty while Obsidian was closed, Collab restores their content. One empty note counts as your edit.
- When all files of the shared folder are gone (3 or more), Collab restores them and sends no deletes.
- When a file never fully arrived on a device, its absence does not count as a delete.
- When a device cannot write a file, the other files still sync. For example, Android refuses `?` in a name. The status shows how many files failed, and Collab tries them again at the next connection.
- The 16 MB limit of a note includes its edit history.

## Receive only

Turn on "Receive only" before you connect a device that you only read on. The device gets every change and sends none. When you change a file on it, that file stays as it is and gets no more changes from the other devices.

## The plugin refuses to connect

A device can lose its sync state, for example when its browser storage is cleared or the vault is copied to another device. The plugin then refuses to connect while the folder has files, because it would duplicate every note.

Move the files to another place, connect, and copy back what is missing.

## Several relay addresses

The Relay address setting takes several addresses of one relay, such as `ws://100.104.9.30:8787, ws://pi.local:8787`. The plugin starts with the first address. When a connection fails, drops, or does not open within 5 seconds, the plugin tries the next one.

## Security

The relay asks Tailscale which account a connecting device belongs to. This needs MagicDNS, which is on by default in Tailscale. Delete a lost device in the Tailscale admin console.

These devices still need the secret:

- the relay's own computer, for example for the headless client
- a device with a Tailscale tag
- a device that another person shares with you

Turn Tailscale on before you connect. The plugin does not check that the computer that answers is your relay. On a hostile network without Tailscale, another computer can answer to the relay's name and receive the secret.

The relay refuses websites, so a page that is open on one of your devices cannot read your notes.

On a VPS, put Caddy or nginx in front of the relay for TLS, and use a `wss://` address in the plugin.

Obsidian keeps the secret in its secret storage and not in the vault, so a vault sync tool does not copy it.
