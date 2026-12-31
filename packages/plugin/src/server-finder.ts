import { requestUrl } from "obsidian";
import { findServerUrlsAmong } from "@sync-notes/protocol";
import { type TailscaleStatus, listOwnDeviceHosts } from "./tailscale-devices";

const CHECK_TIMEOUT_MILLIS = 3000;

/** Finds the servers on the other Tailscale devices of the same account. Throws when Tailscale does not run on this computer. */
export async function findServerUrls(readStatus?: () => Promise<TailscaleStatus>): Promise<string[]> {
  const serverHosts = await listOwnDeviceHosts(readStatus);
  return findServerUrlsAmong(serverHosts, readPage);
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

async function readPage(url: string): Promise<string> {
  const page = requestUrl(url).then(({ text }) => text);
  const timeout = new Promise<string>((_resolve, reject) => {
    window.setTimeout(() => reject(new Error(`${url} does not answer`)), CHECK_TIMEOUT_MILLIS);
  });
  return Promise.race([page, timeout]);
}
