import type { App } from "obsidian";

export class TFile {
  constructor(readonly path: string) {}
}

export class TFolder {
  readonly children: TFile[] = [];
  constructor(readonly path: string) {}
}

export class Notice {
  static readonly messages: string[] = [];
  constructor(message: string) {
    Notice.messages.push(message);
  }
}

export function normalizePath(path: string): string {
  return path;
}

export function requestUrl(): never {
  throw new Error("These tests sync notes only");
}

type VaultListener = (file: TFile, oldPath: string) => void;

/** A vault in memory that outlives a FolderSync, as the files on a phone outlive the app. */
export class FakeVault {
  readonly texts = new Map<string, string>();
  private readonly files = new Map<string, TFile>();
  private readonly folderPaths = new Set<string>();
  private readonly listeners = new Set<{ eventName: string; listener: VaultListener }>();
  /** The app is killed when this many notes exist: each later write never finishes. */
  createLimit = Infinity;

  constructor(readonly appId: string) {}

  get app(): App {
    return { appId: this.appId, vault: this } as unknown as App;
  }

  putFile(path: string, text: string): void {
    this.texts.set(path, text);
    this.files.set(path, new TFile(path));
  }

  removeFile(path: string): void {
    this.texts.delete(path);
    this.files.delete(path);
  }

  /** Drops the listeners of the killed app and lets the next one write. */
  restartApp(): void {
    this.listeners.clear();
    this.createLimit = Infinity;
  }

  getFiles(): TFile[] {
    return [...this.files.values()];
  }

  getFileByPath(path: string): TFile | null {
    return this.files.get(path) ?? null;
  }

  getFolderByPath(path: string): TFolder | null {
    return this.folderPaths.has(path) ? new TFolder(path) : null;
  }

  async createFolder(path: string): Promise<void> {
    this.folderPaths.add(path);
  }

  async create(path: string, text: string): Promise<void> {
    if (this.files.size >= this.createLimit) {
      return new Promise(() => {});
    }
    await Bun.sleep(2);
    this.putFile(path, text);
    this.emit("create", path);
  }

  async modify(file: TFile, text: string): Promise<void> {
    if (this.createLimit !== Infinity) {
      return new Promise(() => {});
    }
    this.texts.set(file.path, text);
    this.emit("modify", file.path);
  }

  async read(file: TFile): Promise<string> {
    return this.texts.get(file.path)!;
  }

  async trash(file: TFile): Promise<void> {
    this.removeFile(file.path);
    this.listeners.forEach(({ eventName, listener }) => eventName === "delete" && listener(file, ""));
  }

  async rename(file: TFile, toPath: string): Promise<void> {
    const text = this.texts.get(file.path)!;
    this.removeFile(file.path);
    this.putFile(toPath, text);
    this.listeners.forEach(({ eventName, listener }) => eventName === "rename" && listener(this.files.get(toPath)!, file.path));
  }

  on(eventName: string, listener: VaultListener): object {
    const eventRef = { eventName, listener };
    this.listeners.add(eventRef);
    return eventRef;
  }

  offref(eventRef: { eventName: string; listener: VaultListener }): void {
    this.listeners.delete(eventRef);
  }

  private emit(eventName: string, path: string): void {
    const file = this.files.get(path)!;
    this.listeners.forEach((entry) => entry.eventName === eventName && entry.listener(file, ""));
  }
}
