# Sync details

## Conflicts

- **Two devices edit one note:** both edits are merged.
- **Two devices change one image:** both stay, one as `name (conflict).png`.
- **One device edits a note and another deletes it:** the edited note stays.
- **Two devices create different files with the same name:** both stay, one as `name (conflict)`.
- **A program changes a note where another device is typing:** your version stays as `name (conflict).md`.

## Protection against lost notes

- A note that another device deletes goes to `.trash`.
- A note that another device empties keeps its old text in `.trash`.
- If all files disappear from a folder with 3 or more, they come back, and nothing is deleted elsewhere.
- If 2 or more notes become empty while sync is off, their text comes back.

## What does not sync

- Notes larger than 16 MB, including their edit history
- Attachments larger than 128 MB
- Empty folders, and folders that start with a dot
- Symbolic links, when you sync in the terminal
- Names that a device does not allow, such as `?` on Android

Your other files still sync. The status shows what failed.

## Get deleted notes back

Move them out of `.trash`. They sync again as new files.

If a device deleted many notes by mistake, stop sync on that device first. Otherwise it can delete them again.

Restoring an old copy of the server does not bring deleted notes back, because every device remembers the delete.

## Sync only one folder of a vault

Before you add an address, open "More options" and enter the folder under "Folder to sync".

## Only download

Before you add an address, turn on "Download only" in "More options". The device then gets changes and sends none.

If you change a note on it, that note stops getting updates.

## Several addresses

You can add several addresses of one server, such as its LAN and Tailscale address. Drag them into the order to try. If one does not answer in 5 seconds, the next one is tried.

To move to another server, remove every address first.

## The plugin refuses to connect

The plugin refuses when both the vault and the server have notes, and it does not know whether they belong together. This happens when:

- the vault was copied from another device
- Obsidian lost its saved data
- the vault name is already used for other notes

Move your notes out of the vault, connect, and copy back what is missing.

## The server lost its data

Your devices see it as a new server and refuse it. In Obsidian, remove every address and add it again. In the terminal, run `sync-notes set addresses` with the same addresses.

Each device then sends its notes again. Only folders synced in the terminal also send their attachments again.

## The server cannot load a note

The server's log shows `The doc … cannot be loaded`. To repair it:

1. Run `sync-notes server off`.
2. Copy `~/.local/share/sync-notes` to another place.
3. In `sync.sqlite`, delete the rows of that doc from the table `doc_updates`.
4. Run `sync-notes server on`. A device that still has the note sends it again.

## Security

- The password is never sent, but a fake server can try to guess it, so choose a long one.
- If you lose a device, change the password with `sync-notes server password`.
- Notes are not encrypted on a plain LAN address. Over the internet, use Tailscale, or a `wss://` address with Caddy or nginx.
