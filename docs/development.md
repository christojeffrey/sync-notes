# Development

Install [Bun](https://bun.sh), then run `bun install`.

## Check your change

```bash
bun run test
bun run lint
bun run typecheck
```

## Try the plugin

1. Run `bun run build:plugin`, then `bun run dev:vaults`.
2. Run `SYNC_PASSWORD=dev-password bun run server`.
3. Open `dev/vault-a` and `dev/vault-b` in Obsidian.
4. In each vault, add the address `localhost` with the password `dev-password`.

Do this on a computer that does not run your real server, because both use the same port.

## Try the terminal command

```bash
cd ~/test-notes
bun ~/sync-notes/packages/headless/src/sync-notes.ts setup
```

It has its own settings and services, so your installed `sync-notes` stays as it is. Use a test folder, not one that already syncs.

## Release

1. Raise `version` in `packages/plugin/manifest.json`.
2. Run `bun run build:release`.
3. Commit, and merge into `main`.
4. Publish the same files right away. Do not build again, because Homebrew checks that the files match:

```bash
gh release create 0.1.3 dist/* --target main --title 0.1.3
```
