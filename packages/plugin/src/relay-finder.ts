import { requestUrl } from "obsidian";
import { DEFAULT_RELAY_PORT, RELAY_ANSWER, RELAY_CHECK_PATH } from "@obsidian-collab/protocol";

const CHECK_TIMEOUT_MILLIS = 3000;
const TAILSCALE_TIMEOUT_MILLIS = 5000;

// Obsidian on a Mac does not get the PATH of the terminal.
const TAILSCALE_PROGRAMS = [
  "tailscale",
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

type TailscaleDevice = { DNSName: string; UserID: number; Online: boolean };
export type TailscaleStatus = { Self: TailscaleDevice; Peer: Record<string, TailscaleDevice> | null };

/** Finds the relays on the other Tailscale devices of the same account. Throws when Tailscale does not run on this computer. */
export async function findRelayUrls(readStatus: () => Promise<TailscaleStatus> = readTailscaleStatus): Promise<string[]> {
  const status = await readStatus();
  const ownDevices = Object.values(status.Peer ?? {}).filter(({ Online, UserID }) => Online && UserID === status.Self.UserID);
  const relayHosts = ownDevices.map(({ DNSName }) => `${DNSName.replace(/\.$/, "")}:${DEFAULT_RELAY_PORT}`);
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

async function readTailscaleStatus(): Promise<TailscaleStatus> {
  for (const program of TAILSCALE_PROGRAMS) {
    try {
      return JSON.parse(await runProgram(program)) as TailscaleStatus;
    } catch (error) {
      console.debug(`Collab: ${program} did not give the Tailscale status`, error);
    }
  }
  throw new Error("Collab: Tailscale does not run on this computer");
}

async function runProgram(program: string): Promise<string> {
  const { execFile } = await import("child_process");
  // On a Mac this variable makes the Tailscale app act as a command-line program instead of opening its window.
  const env = { ...process.env, TAILSCALE_BE_CLI: "1" };
  const options = { env, timeout: TAILSCALE_TIMEOUT_MILLIS, maxBuffer: 16 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    execFile(program, ["status", "--json"], options, (error, output) => (error === null ? resolve(output) : reject(error)));
  });
}
