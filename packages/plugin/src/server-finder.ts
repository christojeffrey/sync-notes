import { requestUrl } from "obsidian";
import { SERVER_ANSWER, SERVER_CHECK_PATH } from "@sync-notes/protocol";
import { type TailscaleStatus, listOwnDeviceHosts } from "./tailscale-devices";

const CHECK_TIMEOUT_MILLIS = 3000;

/** Finds the servers on the other Tailscale devices of the same account. Throws when Tailscale does not run on this computer. */
export async function findServerUrls(readStatus?: () => Promise<TailscaleStatus>): Promise<string[]> {
  const serverHosts = await listOwnDeviceHosts(readStatus);
  const areServers = await Promise.all(serverHosts.map(isServer));
  return serverHosts.filter((_serverHost, index) => areServers[index]).map((serverHost) => `ws://${serverHost}`);
}

/**
 * Reads the server address from a setup link, or returns null. Any website can open such a link, so it can name only
 * a device that is reachable inside the person's own Tailscale network.
 */
export function readSetupLink(linkedUrl: string | undefined): string | null {
  if (linkedUrl === undefined || !URL.canParse(linkedUrl)) {
    return null;
  }
  const { protocol, hostname, host } = new URL(linkedUrl);
  // Tailscale Funnel puts a ts.net name on the internet, but only with TLS, which "ws:" does not use.
  return protocol === "ws:" && hostname.endsWith(".ts.net") ? `ws://${host}` : null;
}

async function isServer(serverHost: string): Promise<boolean> {
  const answer = requestUrl(`http://${serverHost}${SERVER_CHECK_PATH}`).then(({ text }) => text === SERVER_ANSWER);
  const timeout = new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), CHECK_TIMEOUT_MILLIS));
  return Promise.race([answer.catch(() => false), timeout]);
}
