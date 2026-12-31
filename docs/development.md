# Development

Install [Bun](https://bun.sh), then run `bun install` in the repository.

Run the checks:

```bash
bun run test
```

```bash
bun run lint && bun run typecheck
```

To try the plugin with two vaults on one computer:

1. Run `bun run build:plugin`, then `bun run dev:vaults`.
2. Start the server with `SYNC_PASSWORD=dev-password bun run server`.
3. Open `dev/vault-a` and `dev/vault-b` in Obsidian.
4. In each vault, click "Add address" in the Sync Notes settings, and add `localhost` with the password `dev-password`.

The server always uses the same port, so do not start this one on the computer that runs your real server.

To try the `sync-notes` command, run it from the source code in a test folder:

```bash
bun /path/to/sync-notes/packages/headless/src/sync-notes.ts setup
```

It has its own settings and background service, named `sync-notes-dev`, so it does not touch an installed `sync-notes`. Do not use it on a folder that the installed one syncs.

## Publish a version

1. Raise `version` in `packages/plugin/manifest.json`. The plugin and the command share it.
2. Run `bun run build:release`. It builds the files in `dist/` and updates the Homebrew formula.
3. Commit the version and the formula, and merge them into `main`.
4. Create the release right after that, from the same `dist/` files, because a new build has other checksums:

```bash
gh release create 0.1.2 dist/* --target main --title 0.1.2
```
