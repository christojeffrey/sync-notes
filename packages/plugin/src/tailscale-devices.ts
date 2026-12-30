import { RELAY_PORT } from "@obsidian-collab/protocol";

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

/** Lists where a relay can be: the other online Tailscale devices of the same account. Throws when Tailscale does not run on this computer. */
export async function listOwnDeviceHosts(readStatus: () => Promise<TailscaleStatus> = readTailscaleStatus): Promise<string[]> {
  const status = await readStatus();
  const ownDevices = Object.values(status.Peer ?? {}).filter(({ Online, UserID }) => Online && UserID === status.Self.UserID);
  return ownDevices.map(({ DNSName }) => `${DNSName.replace(/\.$/, "")}:${RELAY_PORT}`);
}

async function readTailscaleStatus(): Promise<TailscaleStatus> {
  for (const program of TAILSCALE_PROGRAMS) {
    try {
      return JSON.parse(await runProgram(program)) as TailscaleStatus;
    } catch (error) {
      console.debug(`Sync Notes: ${program} did not give the Tailscale status`, error);
    }
  }
  throw new Error("Sync Notes: Tailscale does not run on this computer");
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
