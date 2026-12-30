import { type App, TFile, type TAbstractFile, TFolder, normalizePath } from "obsidian";
import { findFreeConflictPath, isNotePath } from "@obsidian-collab/protocol";
import { hashBytes } from "./blob-transfer";

const TRASH_FOLDER_PATH = ".trash";

/** Another program or an editor changed the file after this device last read it. */
export class LocalFileChangedError extends Error {}

/** The files of the shared vault folder. Every path that goes in or out is relative to that folder. */
export class LocalFolder {
  constructor(
    private readonly app: App,
    private readonly folderPath: string,
  ) {}

  listPaths(): string[] {
    return this.app.vault
      .getFiles()
      .map((file) => this.toRelativePath(file.path))
      .filter((path) => path !== null);
  }

  /** False when the shared folder itself was moved, renamed or removed. */
  get exists(): boolean {
    return this.vaultPathPrefix === "" || this.app.vault.getFolderByPath(this.vaultPathPrefix.slice(0, -1)) !== null;
  }

  hasFile(path: string): boolean {
    return this.findFile(path) !== null;
  }

  /** Asks the disk, because Obsidian notices later when another program moves a folder. */
  async hasAnyFileOnDisk(paths: Iterable<string>): Promise<boolean> {
    for (const path of paths) {
      if (await this.app.vault.adapter.exists(this.toVaultPath(path))) {
        return true;
      }
    }
    return false;
  }

  isEmptyFile(path: string): boolean {
    return this.findFile(path)?.stat.size === 0;
  }

  /** Returns the text of a note, the hash of an attachment, or null when no file has this path. */
  async readContent(path: string): Promise<string | null> {
    if (!isNotePath(path)) {
      const bytes = await this.readBytes(path);
      return bytes === null ? null : hashBytes(bytes);
    }
    const file = this.findFile(path);
    return file === null ? null : this.app.vault.read(file);
  }

  async readBytes(path: string): Promise<ArrayBuffer | null> {
    const file = this.findFile(path);
    return file === null ? null : this.app.vault.readBinary(file);
  }

  async createNote(path: string, text: string): Promise<void> {
    await this.createParentFolders(path);
    this.refuseTakenPath(path);
    await this.app.vault.create(this.toVaultPath(path), text);
  }

  async createAttachment(path: string, bytes: ArrayBuffer): Promise<void> {
    await this.createParentFolders(path);
    this.refuseTakenPath(path);
    await this.app.vault.createBinary(this.toVaultPath(path), bytes);
  }

  async replaceNoteText(path: string, oldText: string, newText: string): Promise<void> {
    await this.app.vault.process(this.getFile(path), (currentText) => {
      if (currentText !== oldText) {
        throw new LocalFileChangedError(path);
      }
      return newText;
    });
  }

  async replaceAttachment(path: string, oldHash: string, bytes: ArrayBuffer): Promise<void> {
    if ((await this.readContent(path)) !== oldHash) {
      throw new LocalFileChangedError(path);
    }
    await this.app.vault.modifyBinary(this.getFile(path), bytes);
  }

  async moveFile(fromPath: string, toPath: string): Promise<void> {
    await this.createParentFolders(toPath);
    await this.app.vault.rename(this.getFile(fromPath), this.toVaultPath(toPath));
    await this.removeEmptiedFolders(fromPath).catch(logKeptFolder);
  }

  async trashFile(path: string): Promise<void> {
    await this.app.vault.trash(this.getFile(path), false);
    await this.removeEmptiedFolders(path).catch(logKeptFolder);
  }

  /** Leaves the note itself where it is, so its open tabs stay open. */
  async copyTextToTrash(path: string, text: string): Promise<void> {
    const { adapter } = this.app.vault;
    if (!(await adapter.exists(TRASH_FOLDER_PATH))) {
      await adapter.mkdir(TRASH_FOLDER_PATH);
    }
    const trashedFiles = await adapter.list(TRASH_FOLDER_PATH);
    const takenPaths = new Set(trashedFiles.files);
    const trashPath = `${TRASH_FOLDER_PATH}/${path.slice(path.lastIndexOf("/") + 1)}`;
    await adapter.write(takenPaths.has(trashPath) ? findFreeConflictPath(trashPath, takenPaths) : trashPath, text);
  }

  /** Returns null for a path outside the shared folder and for a path in a dot folder. */
  toRelativePath(vaultPath: string): string | null {
    if (!vaultPath.startsWith(this.vaultPathPrefix)) {
      return null;
    }
    const relativePath = vaultPath.slice(this.vaultPathPrefix.length);
    return isSyncablePath(relativePath) ? relativePath : null;
  }

  /** The shared folder's vault path with a trailing slash, or "" when the whole vault is shared. */
  private get vaultPathPrefix(): string {
    const folderPath = normalizePath(this.folderPath);
    return folderPath === "" || folderPath === "/" ? "" : `${folderPath}/`;
  }

  private toVaultPath(path: string): string {
    return `${this.vaultPathPrefix}${path}`;
  }

  private findFile(path: string): TFile | null {
    return this.app.vault.getFileByPath(this.toVaultPath(path));
  }

  private getFile(path: string): TFile {
    const file = this.findFile(path);
    if (file === null) {
      throw new LocalFileChangedError(path);
    }
    return file;
  }

  /** A person can create the file while its folder is made. */
  private refuseTakenPath(path: string): void {
    if (this.hasFile(path)) {
      throw new LocalFileChangedError(path);
    }
  }

  /** Only files sync, so a folder that another device moved or deleted would stay here empty. Keeps a folder that still holds anything, also a hidden file. */
  private async removeEmptiedFolders(removedPath: string): Promise<void> {
    const { vault } = this.app;
    const folderNames = removedPath.split("/").slice(0, -1);
    for (; folderNames.length > 0; folderNames.pop()) {
      const folder = vault.getFolderByPath(this.toVaultPath(folderNames.join("/")));
      if (folder === null) {
        return;
      }
      const { files, folders } = await vault.adapter.list(folder.path);
      if (files.length > 0 || folders.length > 0) {
        return;
      }
      // The trash keeps a file that a person adds at this moment. adapter.rmdir refuses even an empty folder on a computer, unless it may delete everything inside.
      await vault.trash(folder, false);
    }
  }

  private async createParentFolders(path: string): Promise<void> {
    const vaultPath = this.toVaultPath(path);
    const parentPath = vaultPath.split("/").slice(0, -1).join("/");
    // The adapter also finds a folder whose name differs only in case, which getFolderByPath does not.
    if (parentPath !== "" && !(await this.app.vault.adapter.exists(parentPath))) {
      await this.app.vault.createFolder(parentPath);
    }
  }
}

/** An empty folder that stays does no harm, and the file that left it is synced. */
function logKeptFolder(error: unknown): void {
  console.debug("Sync Notes: an empty folder stays", error);
}

/** .obsidian holds the settings of this device, .trash holds deleted files, and ".." leads out of the shared folder. */
export function isSyncablePath(path: string): boolean {
  return !path.split("/").some((pathPart) => pathPart.startsWith("."));
}

export function listFilesIn(folder: TFolder): TFile[] {
  return folder.children.flatMap((child: TAbstractFile) => {
    if (child instanceof TFolder) {
      return listFilesIn(child);
    }
    return child instanceof TFile ? [child] : [];
  });
}
