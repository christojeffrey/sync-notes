import { SETUP_LINK_ACTION } from "@obsidian-collab/protocol";

/** Obsidian on a phone cannot ask Tailscale for the relay, so the person opens this page there once. */
export function renderSetupPage(relayHost: string): string {
  const setupLink = `obsidian://${SETUP_LINK_ACTION}?relay=${encodeURIComponent(`ws://${relayHost}`)}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sync Notes setup</title>
<style>
:root { color-scheme: light dark; }
body { font: 17px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 0 auto; padding: 48px 24px; }
h1 { font-size: 24px; }
a { display: block; margin: 32px 0; padding: 14px; border-radius: 8px; background: #6c4ad9; color: #fff; text-align: center; text-decoration: none; }
</style>
</head>
<body>
<h1>Sync this device</h1>
<p>Install the Sync Notes plugin in Obsidian first.</p>
<a href="${setupLink}">Set up in Obsidian</a>
</body>
</html>
`;
}
