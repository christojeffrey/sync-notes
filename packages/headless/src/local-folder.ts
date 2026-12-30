import { lstatSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

/** What identifies one version of a file without reading it. */
export type FileStamp = { inode: number; modifiedMillis: number; size: number };

/** The files of one folder on disk. Every path is relative to the folder and uses "/". */
export class LocalFolder {
  constructor(private readonly folderPath: string) {}

  /**
   * Leaves out symbolic links and every path with a part that starts with a dot, as the plugin does.
   * Synchronous calls took 17 ms of CPU for 2,469 files on a Raspberry Pi 5, and asynchronous calls took 79 ms.
   */
  listFiles(): Map<string, FileStamp> {
    const fileStamps = new Map<string, FileStamp>();
    const entries = readdirSync(this.folderPath, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      const relativeParentPath = entry.parentPath.slice(this.folderPath.length + 1);
      const relativePath = relativeParentPath === "" ? entry.name : `${relativeParentPath}/${entry.name}`;
      if (!entry.isFile() || !isSyncablePath(relativePath)) {
        continue;
      }
      const fileStamp = this.readStamp(relativePath);
      if (fileStamp !== null) {
        fileStamps.set(relativePath, fileStamp);
      }
    }
    return fileStamps;
  }

  readStamp(relativePath: string): FileStamp | null {
    try {
      const stats = lstatSync(this.toDiskPath(relativePath));
      return { inode: stats.ino, modifiedMillis: stats.mtimeMs, size: stats.size };
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }
      throw error;
    }
  }

  async readBytes(relativePath: string): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await readFile(this.toDiskPath(relativePath)));
  }

  /** Writes to a temp file first, so a reader of the folder never sees half a file. */
  async writeBytes(relativePath: string, bytes: Uint8Array): Promise<FileStamp> {
    const diskPath = this.toDiskPath(relativePath);
    await mkdir(dirname(diskPath), { recursive: true });
    const tempPath = join(dirname(diskPath), `.collab-${crypto.randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, bytes);
      await rename(tempPath, diskPath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    return this.readStamp(relativePath)!;
  }

  async moveFile(fromPath: string, toPath: string): Promise<void> {
    await mkdir(dirname(this.toDiskPath(toPath)), { recursive: true });
    await rename(this.toDiskPath(fromPath), this.toDiskPath(toPath));
  }

  async trashFile(relativePath: string): Promise<void> {
    await this.moveFile(relativePath, this.findFreePath(join(".trash", relativePath), "deleted"));
  }

  /** Moves a file that holds a path another file needs, and returns its new path. */
  async moveAside(relativePath: string): Promise<string> {
    const conflictPath = this.findFreePath(relativePath, "conflict");
    await this.moveFile(relativePath, conflictPath);
    return conflictPath;
  }

  private findFreePath(relativePath: string, label: string): string {
    const extension = extname(relativePath);
    const name = basename(relativePath, extension);
    let freePath = label === "conflict" ? null : relativePath;
    for (let copyNumber = 1; freePath === null || this.readStamp(freePath) !== null; copyNumber++) {
      const suffix = copyNumber === 1 ? label : `${label} ${copyNumber}`;
      freePath = join(dirname(relativePath), `${name} (${suffix})${extension}`);
    }
    return freePath;
  }

  private toDiskPath(relativePath: string): string {
    return join(this.folderPath, relativePath);
  }
}

/** False for a dot path, which each device keeps for itself, and for a path that could leave the folder. */
export function isSyncablePath(relativePath: string): boolean {
  return relativePath.split("/").every((pathPart) => pathPart !== "" && !pathPart.startsWith("."));
}

export function isSameStamp(first: FileStamp, second: FileStamp): boolean {
  return first.inode === second.inode && first.modifiedMillis === second.modifiedMillis && first.size === second.size;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
