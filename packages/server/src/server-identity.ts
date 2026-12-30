import type { Database } from "bun:sqlite";
import { makeServerKeyPair, signAsServer, toBase64 } from "@obsidian-collab/protocol";

const PRIVATE_KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };

/** The key pair by which devices know this relay at every address. It lives in the database with the notes. */
export class ServerIdentity {
  private constructor(
    readonly serverKey: string,
    private readonly privateKey: CryptoKey,
  ) {}

  static async load(database: Database): Promise<ServerIdentity> {
    database.run("CREATE TABLE IF NOT EXISTS server_identity (server_key TEXT NOT NULL, private_key TEXT NOT NULL)");
    const row = database
      .query<{ serverKey: string; privateKey: string }, []>("SELECT server_key AS serverKey, private_key AS privateKey FROM server_identity")
      .get();
    if (row !== null) {
      const jsonWebKey = JSON.parse(row.privateKey) as JsonWebKey;
      const privateKey = await crypto.subtle.importKey("jwk", jsonWebKey, PRIVATE_KEY_ALGORITHM, false, ["sign"]);
      return new ServerIdentity(row.serverKey, privateKey);
    }
    const keyPair = await makeServerKeyPair();
    const serverKey = toBase64(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));
    const jsonWebKey = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    database.run("INSERT INTO server_identity (server_key, private_key) VALUES (?, ?)", [serverKey, JSON.stringify(jsonWebKey)]);
    return new ServerIdentity(serverKey, keyPair.privateKey);
  }

  readonly sign = (deviceNonce: string): Promise<string> => signAsServer(this.privateKey, deviceNonce);
}
