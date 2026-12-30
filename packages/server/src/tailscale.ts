type TailscaleStatus = { Self: { DNSName: string } };

/** The name that the other Tailscale devices reach this computer by, such as "pi.example.ts.net". Throws when Tailscale does not run here. */
export async function readTailscaleName(): Promise<string> {
  const tailscale = Bun.spawn(["tailscale", "status", "--json", "--peers=false"], { stdout: "pipe", stderr: "pipe", timeout: 3000 });
  const [output, errorOutput, exitCode] = await Promise.all([
    new Response(tailscale.stdout).text(),
    new Response(tailscale.stderr).text(),
    tailscale.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(errorOutput.trim());
  }
  const status = JSON.parse(output) as TailscaleStatus;
  return status.Self.DNSName.replace(/\.$/, "");
}
