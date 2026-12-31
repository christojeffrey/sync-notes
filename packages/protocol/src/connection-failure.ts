import type { ConnectionStatus } from "./sync-connection";

export type ConnectionFailure = Extract<ConnectionStatus["kind"], "offline" | "wrongPassword" | "differentServer">;

export function describeConnectionFailure(connectionFailure: ConnectionFailure): string {
  switch (connectionFailure) {
    case "offline":
      return "No server answers. Check that the server and Tailscale are on.";
    case "wrongPassword":
      return "The password is wrong.";
    case "differentServer":
      return "The address leads to another server than the one that has your notes.";
  }
}
