import { expect, test } from "bun:test";
import { TailscaleAccount } from "./tailscale";

const OWN_USER = 1;
const nodesByIpAddress: Record<string, { StableID: string; User: number; Tags?: string[] }> = {
  "100.64.0.1": { StableID: "relay", User: OWN_USER },
  "100.64.0.2": { StableID: "phone", User: OWN_USER },
  "100.64.0.3": { StableID: "shared-by-a-friend", User: 2 },
  "100.64.0.4": { StableID: "ci-server", User: OWN_USER, Tags: ["tag:ci"] },
};

async function runFakeTailscale([command, , ipAddress]: string[]): Promise<unknown> {
  if (command === "status") {
    return { Self: { ID: "relay", UserID: OWN_USER, DNSName: "pi.example.ts.net." } };
  }
  const node = nodesByIpAddress[ipAddress!];
  if (node === undefined) {
    throw new Error("peer not found");
  }
  return { Node: node };
}

test("only another, untagged device of the same account is an own device", async () => {
  const account = new TailscaleAccount(runFakeTailscale);
  const ipAddresses = ["100.64.0.1", "100.64.0.2", "100.64.0.3", "100.64.0.4", "100.64.0.9"];

  const areOwnDevices = await Promise.all(ipAddresses.map((ipAddress) => account.isOwnDevice(ipAddress)));

  expect(areOwnDevices).toEqual([false, true, false, false, false]);
});

test("an address outside Tailscale is refused, also when Tailscale would claim it", async () => {
  const account = new TailscaleAccount(async ([command]) =>
    command === "status" ? { Self: { ID: "relay", UserID: OWN_USER } } : { Node: { StableID: "phone", User: OWN_USER } },
  );
  const ipAddresses = ["192.168.1.5", "127.0.0.1", "100.63.0.1", "100.128.0.1", "::1", ""];

  const areOwnDevices = await Promise.all(ipAddresses.map((ipAddress) => account.isOwnDevice(ipAddress)));

  expect(areOwnDevices).toEqual(ipAddresses.map(() => false));
});

test("a device is recognized as soon as Tailscale answers again", async () => {
  let isTailscaleRunning = false;
  const account = new TailscaleAccount((args) => (isTailscaleRunning ? runFakeTailscale(args) : Promise.reject(new Error("not running"))));

  const wasOwnDevice = await account.isOwnDevice("100.64.0.2");
  isTailscaleRunning = true;
  const isOwnDevice = await account.isOwnDevice("100.64.0.2");

  expect({ wasOwnDevice, isOwnDevice }).toEqual({ wasOwnDevice: false, isOwnDevice: true });
});
