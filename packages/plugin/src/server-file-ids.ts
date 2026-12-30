import { type DeviceCredentials, FOLDER_DOC_NAME, getFilePaths } from "@obsidian-collab/protocol";
import * as Y from "yjs";
import { type ConnectionStatus, SyncConnection } from "./sync-connection";

/** Reads which files a server has, and sends it nothing of this device. */
export class ServerFileIds {
  private connection: SyncConnection | null = null;

  constructor(
    private readonly serverUrls: string[],
    private readonly credentials: DeviceCredentials,
    private readonly onStatusChange: (status: ConnectionStatus) => void,
  ) {}

  /** Waits until a server answers. Returns null after stop. */
  read(): Promise<Set<string> | null> {
    const folderDoc = new Y.Doc();
    return new Promise((resolve) => {
      const events = {
        onDocSynced: () => {
          resolve(new Set(getFilePaths(folderDoc).keys()));
          this.stop();
        },
        onStatusChange: (status: ConnectionStatus) => {
          if (status.kind === "stopped") {
            resolve(null);
          } else if (status.kind !== "connected") {
            this.onStatusChange(status);
          }
        },
      };
      this.connection = new SyncConnection(this.serverUrls, this.credentials, events, "receive");
      this.connection.addDoc(FOLDER_DOC_NAME, folderDoc);
      this.connection.connect();
    });
  }

  stop(): void {
    this.connection?.disconnect();
    this.connection = null;
  }
}
