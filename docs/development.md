# Development

Run the checks:

```bash
bun test
```

```bash
bun run lint && bun run typecheck
```

To try the plugin with two vaults on one computer:

1. Run `bun run build:plugin`, then `bun run dev:vaults`.
2. Start the server with `SYNC_PASSWORD=dev-password bun run server`.
3. Open `dev/vault-a` and `dev/vault-b` in Obsidian.
4. In each vault, click "Add address" in the Sync Notes settings, and add `localhost` with the password `dev-password`.
