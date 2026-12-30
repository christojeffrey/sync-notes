import { requestUrl } from "obsidian";
import { RELAY_ANSWER, RELAY_CHECK_PATH } from "@obsidian-collab/protocol";
import { type TailscaleStatus, listOwnDeviceHosts } from "./tailscale-devices";

const CHECK_TIMEOUT_MILLIS = 3000;

/** Finds the relays on the other Tailscale devices of the same account. Throws when Tailscale does not run on this computer. */
export async function findRelayUrls(readStatus?: () => Promise<TailscaleStatus>): Promise<string[]> {
  const relayHosts = await listOwnDeviceHosts(readStatus);
  const areRelays = await Promise.all(relayHosts.map(isRelay));
  return relayHosts.filter((_relayHost, index) => areRelays[index]).map((relayHost) => `ws://${relayHost}`);
}

/**
 * Reads the relay address from a setup link, or returns null. Any website can open such a link, so it can name only
 * a device that is reachable inside the person's own Tailscale network.
 */
export function readSetupLink(relayUrl: string | undefined): string | null {
  if (relayUrl === undefined || !URL.canParse(relayUrl)) {
    return null;
  }
  const { protocol, hostname, host } = new URL(relayUrl);
  // Tailscale Funnel puts a ts.net name on the internet, but only with TLS, which "ws:" does not use.
  return protocol === "ws:" && hostname.endsWith(".ts.net") ? `ws://${host}` : null;
}

async function isRelay(relayHost: string): Promise<boolean> {
  const answer = requestUrl(`http://${relayHost}${RELAY_CHECK_PATH}`).then(({ text }) => text === RELAY_ANSWER);
  const timeout = new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), CHECK_TIMEOUT_MILLIS));
  return Promise.race([answer.catch(() => false), timeout]);
}
