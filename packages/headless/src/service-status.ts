import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MirrorStatus } from "./folder-mirror";
import { toStatePath } from "./synced-folder";

/** What the background service last did. A service that stops by itself leaves its reason here. */
export type ServiceStatus = MirrorStatus | { kind: "stopped"; reason: string };

export function writeServiceStatus(folderId: string, serviceStatus: ServiceStatus): void {
  mkdirSync(toStatePath(folderId), { recursive: true });
  const tempPath = `${toStatusPath(folderId)}.tmp`;
  writeFileSync(tempPath, JSON.stringify(serviceStatus));
  renameSync(tempPath, toStatusPath(folderId));
}

/** Returns null when the service has not written a status since clearServiceStatus. */
export function readServiceStatus(folderId: string): ServiceStatus | null {
  try {
    return JSON.parse(readFileSync(toStatusPath(folderId), "utf8"));
  } catch {
    return null;
  }
}

export function clearServiceStatus(folderId: string): void {
  rmSync(toStatusPath(folderId), { force: true });
}

function toStatusPath(folderId: string): string {
  return join(toStatePath(folderId), "status.json");
}
