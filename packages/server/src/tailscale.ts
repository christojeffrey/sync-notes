const REMEMBERED_MILLIS = 60_000;

type TailscaleStatus = { Self: { ID: string; UserID: number; DNSName: string } };
type TailscaleWhois = { Node: { StableID: string; User: number; Tags?: string[] } };

/** Runs the `tailscale` program with `--json` and returns what it prints. */
export type RunTailscale = (args: string[]) => Promise<unknown>;

/** Knows which IP addresses belong to the other devices of the Tailscale account that this computer uses. */
export class TailscaleAccount {
  private readonly answersByIpAddress = new Map<string, { isOwnDevice: Promise<boolean>; askedMillis: number }>();

  constructor(private readonly runTailscale: RunTailscale = runTailscaleProgram) {}

  async isOwnDevice(ipAddress: string): Promise<boolean> {
    if (!isTailscaleIpAddress(ipAddress)) {
      return false;
    }
    const answer = this.answersByIpAddress.get(ipAddress);
    if (answer !== undefined && Date.now() - answer.askedMillis < REMEMBERED_MILLIS) {
      return answer.isOwnDevice;
    }
    const isOwnDevice = this.askTailscale(ipAddress);
    this.answersByIpAddress.set(ipAddress, { isOwnDevice, askedMillis: Date.now() });
    return isOwnDevice;
  }

  /** The name that every device of the account can reach this computer by, such as "pi.example.ts.net". */
  async readOwnName(): Promise<string> {
    const status = await this.readStatus();
    return status.Self.DNSName.replace(/\.$/, "");
  }

  private readStatus(): Promise<TailscaleStatus> {
    return this.runTailscale(["status", "--json", "--peers=false"]) as Promise<TailscaleStatus>;
  }

  private async askTailscale(ipAddress: string): Promise<boolean> {
    try {
      const [status, whois] = await Promise.all([
        this.readStatus(),
        this.runTailscale(["whois", "--json", ipAddress]) as Promise<TailscaleWhois>,
      ]);
      // Every program and browser page on this computer connects from its own address, so that address proves nothing.
      const isThisComputer = whois.Node.StableID === status.Self.ID;
      const isTagged = (whois.Node.Tags ?? []).length > 0;
      return !isThisComputer && !isTagged && whois.Node.User === status.Self.UserID;
    } catch (error) {
      console.error(`Tailscale did not say who uses ${ipAddress}, so that device needs the password.`, error);
      this.answersByIpAddress.delete(ipAddress);
      return false;
    }
  }
}

/** Tailscale gives devices the addresses 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
function isTailscaleIpAddress(ipAddress: string): boolean {
  const [firstPart, secondPart] = ipAddress.split(".").map(Number);
  const isIpv4 = firstPart === 100 && secondPart !== undefined && secondPart >= 64 && secondPart <= 127;
  return isIpv4 || ipAddress.startsWith("fd7a:115c:a1e0:");
}

async function runTailscaleProgram(args: string[]): Promise<unknown> {
  const tailscale = Bun.spawn(["tailscale", ...args], { stdout: "pipe", stderr: "pipe", timeout: 3000 });
  const [output, errorOutput, exitCode] = await Promise.all([
    new Response(tailscale.stdout).text(),
    new Response(tailscale.stderr).text(),
    tailscale.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(errorOutput.trim());
  }
  return JSON.parse(output);
}
