import { type Dirent, type Stats, lstatSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

/** What identifies one version of a file without reading it. */
export type FileStamp = { inode: number; modifiedMillis: number; size: number };

/** What holds a path. "blocked" is a symbolic link in any part of the path, which can lead out of the folder, or a special file. */
export type PathHolder = "nothing" | "file" | "folder" | "blocked";

const PERMISSION_BITS = 0o777;

/** The files of one folder on disk. Every path is relative to the folder and uses "/". */
export class LocalFolder {
  constructor(private readonly folderPath: string) {}

  /**
   * Leaves out symbolic links and every path with a part that starts with a dot, as the plugin does.
   * The calls are synchronous because asynchronous ones took over four times the CPU for 2,469 files on a Raspberry Pi 5.
   */
  listFiles(): Map<string, FileStamp> {
    const fileStamps = new Map<string, FileStamp>();
    this.addFilesIn("", fileStamps);
    return fileStamps;
  }

  findPathHolder(relativePath: string): PathHolder {
    const pathParts = relativePath.split("/");
    for (let partCount = 1; partCount <= pathParts.length; partCount++) {
      const stats = this.readStats(pathParts.slice(0, partCount).join("/"));
      if (stats === null) {
        return "nothing";
      }
      if (stats.isFile()) {
        return partCount === pathParts.length ? "file" : "nothing";
      }
      if (!stats.isDirectory()) {
        return "blocked";
      }
    }
    return "folder";
  }

  /** Returns null when no regular file is at the path. */
  readStamp(relativePath: string): FileStamp | null {
    if (this.findPathHolder(relativePath) !== "file") {
      return null;
    }
    const stats = this.readStats(relativePath);
    return stats === null ? null : toFileStamp(stats);
  }

  hasAnyFile(relativePaths: Iterable<string>): boolean {
    for (const relativePath of relativePaths) {
      if (this.readStamp(relativePath) !== null) {
        return true;
      }
    }
    return false;
  }

  async readBytes(relativePath: string): Promise<Uint8Array<ArrayBuffer>> {
    this.refuseBlockedPath(relativePath);
    return new Uint8Array(await readFile(this.toDiskPath(relativePath)));
  }

  /**
   * Writes to a temp file first, so a reader of the folder never sees half a file.
   * `beforeReplace` runs right before the temp file takes the path, and gets the stamp that the file will have there. When it throws, the path keeps its file.
   */
  async writeBytes(relativePath: string, bytes: Uint8Array, beforeReplace: (stamp: FileStamp) => void): Promise<FileStamp> {
    this.refuseMissingFolder();
    this.refuseBlockedPath(relativePath);
    const diskPath = this.toDiskPath(relativePath);
    const parentDiskPath = dirname(diskPath);
    const replacedStats = this.readStats(relativePath);
    await mkdir(parentDiskPath, { recursive: true });
    const tempPath = join(parentDiskPath, `.sync-notes-${crypto.randomUUID()}.tmp`);
    let stamp: FileStamp;
    try {
      const tempFile = await open(tempPath, "wx");
      try {
        await tempFile.writeFile(bytes);
        if (replacedStats !== null) {
          await tempFile.chmod(replacedStats.mode & PERMISSION_BITS);
        }
        await tempFile.sync();
      } finally {
        await tempFile.close();
      }
      stamp = toFileStamp(lstatSync(tempPath));
      beforeReplace(stamp);
      renameSync(tempPath, diskPath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    await flushFolder(parentDiskPath);
    return stamp;
  }

  async moveFile(fromPath: string, toPath: string): Promise<void> {
    this.refuseMissingFolder();
    this.refuseBlockedPath(fromPath);
    this.refuseBlockedPath(toPath);
    const fromDiskPath = this.toDiskPath(fromPath);
    const toDiskPath = this.toDiskPath(toPath);
    await mkdir(dirname(toDiskPath), { recursive: true });
    renameSync(fromDiskPath, toDiskPath);
    // Otherwise a power loss can bring the old path back, which looks like a rename by a person.
    await flushFolder(dirname(toDiskPath));
    await flushFolder(dirname(fromDiskPath));
    this.removeEmptiedFolders(fromPath);
  }

  async trashFile(relativePath: string): Promise<void> {
    await this.moveFile(relativePath, this.findFreePath(join(".trash", relativePath), "deleted"));
  }

  async copyToTrash(relativePath: string): Promise<void> {
    const bytes = await this.readBytes(relativePath);
    await this.writeBytes(this.findFreePath(join(".trash", relativePath), "deleted"), bytes, () => {});
  }

  /** Moves a file that holds a path another file needs, and returns its new path. */
  async moveAside(relativePath: string): Promise<string> {
    const conflictPath = this.findFreePath(relativePath, "conflict");
    await this.moveFile(relativePath, conflictPath);
    return conflictPath;
  }

  /** Only files sync, so a folder that another device moved or deleted would stay here empty. */
  private removeEmptiedFolders(removedPath: string): void {
    const folderNames = removedPath.split("/").slice(0, -1);
    for (; folderNames.length > 0; folderNames.pop()) {
      try {
        // Refuses a folder that still holds anything, also a hidden file.
        rmdirSync(this.toDiskPath(folderNames.join("/")));
      } catch {
        return;
      }
    }
  }

  private addFilesIn(relativeFolderPath: string, fileStamps: Map<string, FileStamp>): void {
    for (const entry of this.readEntries(relativeFolderPath)) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const relativePath = relativeFolderPath === "" ? entry.name : `${relativeFolderPath}/${entry.name}`;
      if (entry.isDirectory()) {
        this.addFilesIn(relativePath, fileStamps);
        continue;
      }
      const stats = entry.isFile() ? this.readStats(relativePath) : null;
      if (stats !== null) {
        fileStamps.set(relativePath, toFileStamp(stats));
      }
    }
  }

  private readEntries(relativeFolderPath: string): Dirent[] {
    try {
      return readdirSync(this.toDiskPath(relativeFolderPath), { withFileTypes: true });
    } catch (error) {
      // A subfolder can go away during the scan. The shared folder itself must be there, or all files would look deleted.
      if (relativeFolderPath !== "" && isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private findFreePath(relativePath: string, label: string): string {
    const extension = extname(relativePath);
    const name = basename(relativePath, extension);
    let freePath = label === "conflict" ? null : relativePath;
    for (let copyNumber = 1; freePath === null || this.readStats(freePath) !== null; copyNumber++) {
      const suffix = copyNumber === 1 ? label : `${label} ${copyNumber}`;
      freePath = join(dirname(relativePath), `${name} (${suffix})${extension}`);
    }
    return freePath;
  }

  /** Without this check, a write makes the shared folder again and hides that it was moved or unmounted. */
  private refuseMissingFolder(): void {
    if (this.readStats("") === null) {
      throw new Error("the shared folder is missing");
    }
  }

  private refuseBlockedPath(relativePath: string): void {
    if (this.findPathHolder(relativePath) === "blocked") {
      throw new Error("a symbolic link is in the path");
    }
  }

  private readStats(relativePath: string): Stats | null {
    try {
      return lstatSync(this.toDiskPath(relativePath));
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }
      throw error;
    }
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

function toFileStamp(stats: Stats): FileStamp {
  return { inode: stats.ino, modifiedMillis: stats.mtimeMs, size: stats.size };
}

async function flushFolder(diskPath: string): Promise<void> {
  const folder = await open(diskPath, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
