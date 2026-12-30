import { StateField } from "@codemirror/state";
import type { App } from "obsidian";

export class TFile {
  readonly stat = { size: 0 };
  constructor(public path: string) {}
}

export class TFolder {
  children: (TFile | TFolder)[] = [];
  constructor(public path: string) {}
}

export class MarkdownView {
  mode: "source" | "preview" = "source";
  constructor(
    public file: TFile | null,
    readonly editor: { cm: unknown },
  ) {}

  getMode(): "source" | "preview" {
    return this.mode;
  }
}

export const editorInfoField = StateField.define<{ file: TFile | null }>({
  create: () => ({ file: null }),
  update: (editorInfo) => editorInfo,
});

export class PluginSettingTab {}

export class Setting {}

export const Platform = { isDesktopApp: false, isTablet: false };

export class Plugin {
  readonly protocolHandlers = new Map<string, (parameters: Record<string, string>) => void>();

  constructor(
    readonly app: App,
    readonly manifest: { id: string },
  ) {}

  registerObsidianProtocolHandler(action: string, handler: (parameters: Record<string, string>) => void): void {
    this.protocolHandlers.set(action, handler);
  }

  addSettingTab(): void {}
  addStatusBarItem(): { setText: () => void } {
    return { setText: () => {} };
  }
  registerEditorExtension(): void {}
  registerEvent(): void {}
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

type FakeRequest = { url: string; method?: string; headers?: Record<string, string>; body?: ArrayBuffer };

/** Lets a test delay or fail a request, or replace the bytes that arrive. */
export const network: {
  beforeRequest: (method: string) => Promise<void>;
  changeResponse: (bytes: ArrayBuffer) => ArrayBuffer;
} = {
  beforeRequest: async () => {},
  changeResponse: (bytes) => bytes,
};

export async function requestUrl(request: string | FakeRequest): Promise<{ arrayBuffer: ArrayBuffer; text: string }> {
  const { url, method = "GET", headers, body } = typeof request === "string" ? { url: request } : request;
  await network.beforeRequest(method);
  const response = await fetch(url, { method, headers, body });
  if (response.status >= 400) {
    throw new Error(`Request failed, status ${response.status}`);
  }
  const arrayBuffer = network.changeResponse(await response.arrayBuffer());
  return { arrayBuffer, text: new TextDecoder().decode(arrayBuffer) };
}

type FileContent = string | ArrayBuffer;
type VaultWrite = "create" | "modify" | "rename" | "trash";
type VaultListener = (file: TFile | TFolder, oldPath: string) => void;

const neverEnds = () => new Promise<never>(() => {});

/** A vault in memory that outlives a FolderSync, as the files on a phone outlive the app. */
export class FakeVault {
  readonly contents = new Map<string, FileContent>();
  readonly trashedContents = new Map<string, FileContent>();
  private readonly files = new Map<string, TFile>();
  private readonly folderPaths = new Set<string>();
  private readonly createdFolderPaths = new Set<string>();
  /** Every path that ever held a file. */
  private readonly usedPaths = new Set<string>();
  private readonly listeners = new Set<{ eventName: string; listener: VaultListener }>();
  /** Counts the starts of the app, because a read of a killed app must never return. */
  private appRun = 0;
  isAppKilled = false;
  readDelayMillis = 0;
  /** As on Android, whose shared storage refuses these characters in a name. */
  refusesSpecialCharacters = false;
  /**
   * Called before each write. A number kills the app after that many characters or bytes of the write,
   * and "before" kills it with nothing written.
   */
  killDuringWrite: (write: VaultWrite, path: string) => number | "before" | null = () => null;

  readonly adapter = {
    exists: async (path: string) => this.folderPaths.has(path) || this.files.has(path),
    mkdir: async (path: string) => void this.folderPaths.add(path),
    list: async (folderPath: string) => {
      const trashedPaths = [...this.trashedContents.keys()].map((path) => `.trash/${path}`);
      const isDirectChild = (path: string) => path.slice(0, path.lastIndexOf("/")) === folderPath;
      return { files: [...this.files.keys(), ...trashedPaths].filter(isDirectChild), folders: [...this.folderPaths].filter(isDirectChild) };
    },
    write: async (path: string, text: string) => void this.trashedContents.set(path.replace(".trash/", ""), text),
  };

  constructor(public appId: string) {}

  get app(): App {
    return { appId: this.appId, vault: this } as unknown as App;
  }

  /** Changes a file without a vault event, as another program does while Obsidian is closed. */
  putFile(path: string, content: FileContent): void {
    this.contents.set(path, content);
    this.usedPaths.add(path);
    if (!this.files.has(path)) {
      this.files.set(path, new TFile(path));
    }
    this.files.get(path)!.stat.size = typeof content === "string" ? content.length : content.byteLength;
    const pathParts = path.split("/");
    pathParts.slice(1).forEach((_part, index) => this.folderPaths.add(pathParts.slice(0, index + 1).join("/")));
  }

  removeFile(path: string): void {
    this.contents.delete(path);
    this.files.delete(path);
  }

  moveFileWhileClosed(fromPath: string, toPath: string): void {
    const content = this.contents.get(fromPath)!;
    this.removeFile(fromPath);
    this.putFile(toPath, content);
  }

  /** Drops the listeners and the running reads of the killed app, and lets the next one write. */
  restartApp(): void {
    this.appRun++;
    this.listeners.clear();
    this.isAppKilled = false;
    this.killDuringWrite = () => null;
  }

  /** Lists the folders that were made and never got a file. */
  listUselessFolders(): string[] {
    return [...this.createdFolderPaths].filter((folderPath) => ![...this.usedPaths].some((path) => path.startsWith(`${folderPath}/`)));
  }

  listFolders(): string[] {
    return [...this.folderPaths].filter((folderPath) => folderPath !== ".trash").sort();
  }

  getFiles(): TFile[] {
    return [...this.files.values()];
  }

  getFolderByPath(path: string): TFolder | null {
    return this.folderPaths.has(path) ? new TFolder(path) : null;
  }

  getFileByPath(path: string): TFile | null {
    return this.files.get(path) ?? null;
  }

  async createFolder(path: string): Promise<void> {
    if (this.folderPaths.has(path)) {
      throw new Error("Folder already exists.");
    }
    await Bun.sleep(1);
    this.folderPaths.add(path);
    this.createdFolderPaths.add(path);
  }

  async create(path: string, content: FileContent): Promise<void> {
    this.refuseSpecialCharacters(path);
    if (this.files.has(path)) {
      throw new Error("File already exists.");
    }
    await this.write("create", path, content);
    this.emit("create", this.files.get(path)!);
  }

  async createBinary(path: string, bytes: ArrayBuffer): Promise<void> {
    await this.create(path, bytes);
  }

  async modify(file: TFile, content: FileContent): Promise<void> {
    await this.write("modify", file.path, content);
    this.emit("modify", file);
  }

  async modifyBinary(file: TFile, bytes: ArrayBuffer): Promise<void> {
    await this.modify(file, bytes);
  }

  async process(file: TFile, changeText: (text: string) => string): Promise<void> {
    await this.modify(file, changeText(this.contents.get(file.path) as string));
  }

  async read(file: TFile): Promise<string> {
    return (await this.readContent(file)) as string;
  }

  async readBinary(file: TFile): Promise<ArrayBuffer> {
    return (await this.readContent(file)) as ArrayBuffer;
  }

  async trash(file: TFile | TFolder): Promise<void> {
    if (file instanceof TFolder) {
      if ([...this.files.keys()].some((path) => path.startsWith(`${file.path}/`))) {
        throw new Error("This stand-in trashes only an empty folder.");
      }
      this.folderPaths.delete(file.path);
      this.emit("delete", file);
      return;
    }
    await this.dieIfKilled("trash", file.path);
    this.trashedContents.set(file.path, this.contents.get(file.path)!);
    this.removeFile(file.path);
    this.emit("delete", file);
  }

  async rename(file: TFile, toPath: string): Promise<void> {
    this.refuseSpecialCharacters(toPath);
    if (this.files.has(toPath)) {
      throw new Error("Destination file already exists!");
    }
    await this.dieIfKilled("rename", file.path);
    const fromPath = file.path;
    this.contents.set(toPath, this.contents.get(fromPath)!);
    this.usedPaths.add(toPath);
    this.removeFile(fromPath);
    file.path = toPath;
    this.files.set(toPath, file);
    this.emit("rename", file, fromPath);
  }

  on(eventName: string, listener: VaultListener): object {
    const eventRef = { eventName, listener };
    this.listeners.add(eventRef);
    return eventRef;
  }

  offref(eventRef: { eventName: string; listener: VaultListener }): void {
    this.listeners.delete(eventRef);
  }

  private async readContent(file: TFile): Promise<FileContent> {
    const readAppRun = this.appRun;
    const content = this.contents.get(file.path);
    await Bun.sleep(this.readDelayMillis);
    if (this.isAppKilled || readAppRun !== this.appRun) {
      return neverEnds();
    }
    if (content === undefined) {
      throw new Error(`ENOENT: no such file, open '${file.path}'`);
    }
    return content;
  }

  private async write(write: VaultWrite, path: string, content: FileContent): Promise<void> {
    const keptLength = await this.dieIfKilled(write, path);
    await Bun.sleep(1);
    if (keptLength !== null) {
      this.putFile(path, content.slice(0, keptLength));
      this.isAppKilled = true;
      return neverEnds();
    }
    this.putFile(path, content);
  }

  private async dieIfKilled(write: VaultWrite, path: string): Promise<number | null> {
    const kill = this.killDuringWrite(write, path);
    this.isAppKilled ||= kill === "before";
    return this.isAppKilled || kill === "before" ? neverEnds() : kill;
  }

  private refuseSpecialCharacters(path: string): void {
    if (this.refusesSpecialCharacters && /[?*"<>:|\\]/.test(path)) {
      throw new Error("File name cannot contain any of the following characters: * \" \\ < > : | ?");
    }
  }

  private emit(eventName: string, file: TFile | TFolder, oldPath = ""): void {
    [...this.listeners].forEach((entry) => entry.eventName === eventName && entry.listener(file, oldPath));
  }
}
