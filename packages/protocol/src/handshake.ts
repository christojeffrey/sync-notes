/**
 * A device and the relay prove who they are before the first doc, as text messages:
 * DeviceHello, ServerHello, then PasswordProof when the relay needs the password, and Welcome.
 * The password itself is never sent, because a stranger's computer can answer at a home network address.
 */
export type DeviceHello = { vaultId: string; nonce: string };
export type ServerHello = { serverKey: string; signature: string; nonce: string; isPasswordNeeded: boolean };
export type PasswordProof = { proof: string };
/** `proof` shows that the relay knows the password too. */
export type Welcome = { blobToken: string; proof: string };

export type DeviceCredentials = {
  vaultName: string;
  password: string;
  /** The public key of the relay that has the notes, or null to accept any relay. */
  serverKey: string | null;
  /** True: the relay must prove the password also when it asks for none. Otherwise a stranger's relay is accepted by not asking. */
  mustServerProvePassword?: boolean;
};

export type HandshakeResult =
  | { kind: "accepted"; serverKey: string; blobToken: string }
  | { kind: "passwordNeeded" }
  | { kind: "differentServer" };

const SIGNATURE_ALGORITHM = { name: "ECDSA", hash: "SHA-256" };
const KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };

/** The device's side of the handshake on one connection. */
export class DeviceHandshake {
  private readonly nonce = makeNonce();
  private serverHello: ServerHello | null = null;
  private lastResult: Promise<HandshakeResult | null> = Promise.resolve(null);

  constructor(
    private readonly credentials: DeviceCredentials,
    private readonly sendMessage: (message: string) => void,
  ) {}

  start(): void {
    const deviceHello: DeviceHello = { vaultId: toVaultId(this.credentials.vaultName), nonce: this.nonce };
    this.sendMessage(JSON.stringify(deviceHello));
  }

  /** Returns null while the handshake goes on. The checks take time, so a message waits for the one before it. */
  readMessage(message: string): Promise<HandshakeResult | null> {
    this.lastResult = this.lastResult
      .then((lastResult) => lastResult ?? this.answerMessage(message))
      .catch(() => ({ kind: "differentServer" }) as const);
    return this.lastResult;
  }

  private async answerMessage(message: string): Promise<HandshakeResult | null> {
    return this.serverHello === null
      ? this.answerServerHello(JSON.parse(message) as ServerHello)
      : this.readWelcome(JSON.parse(message) as Welcome, this.serverHello);
  }

  private async answerServerHello(serverHello: ServerHello): Promise<HandshakeResult | null> {
    const { password, serverKey: knownServerKey } = this.credentials;
    const { serverKey, signature, nonce, isPasswordNeeded } = serverHello;
    const isKnownServer = knownServerKey === null || knownServerKey === serverKey;
    if (!isKnownServer || !(await isSignedByServer(serverKey, signature, this.nonce))) {
      return { kind: "differentServer" };
    }
    this.serverHello = serverHello;
    if (!isPasswordNeeded) {
      return null;
    }
    if (password === "") {
      return { kind: "passwordNeeded" };
    }
    const passwordProof: PasswordProof = { proof: await provePassword(password, "device", nonce, serverKey) };
    this.sendMessage(JSON.stringify(passwordProof));
    return null;
  }

  private async readWelcome({ blobToken, proof }: Welcome, { serverKey, isPasswordNeeded }: ServerHello): Promise<HandshakeResult> {
    const { password, mustServerProvePassword } = this.credentials;
    const isProofNeeded = isPasswordNeeded || mustServerProvePassword === true;
    if (isProofNeeded && proof !== (await provePassword(password, "server", this.nonce, serverKey))) {
      return { kind: "differentServer" };
    }
    return { kind: "accepted", serverKey, blobToken };
  }
}

/** People type the name on every device, so capitals and outer spaces do not make another vault. */
export function toVaultId(vaultName: string): string {
  return vaultName.trim().normalize("NFC").toLowerCase();
}

export function makeNonce(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/** The proof names the relay's key, so a relay that receives it cannot use it at another relay. */
export async function provePassword(password: string, prover: "device" | "server", nonce: string, serverKey: string): Promise<string> {
  const hmacAlgorithm = { name: "HMAC", hash: "SHA-256" };
  const passwordKey = await crypto.subtle.importKey("raw", toBytes(password), hmacAlgorithm, false, ["sign"]);
  const proof = await crypto.subtle.sign(hmacAlgorithm, passwordKey, toBytes(`${prover} ${nonce} ${serverKey}`));
  return toBase64(new Uint8Array(proof));
}

export function makeServerKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"]);
}

export async function signAsServer(privateKey: CryptoKey, deviceNonce: string): Promise<string> {
  const signature = await crypto.subtle.sign(SIGNATURE_ALGORITHM, privateKey, toBytes(`sync-notes ${deviceNonce}`));
  return toBase64(new Uint8Array(signature));
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

async function isSignedByServer(serverKey: string, signature: string, deviceNonce: string): Promise<boolean> {
  const publicKey = await crypto.subtle.importKey("raw", fromBase64(serverKey), KEY_ALGORITHM, false, ["verify"]);
  return crypto.subtle.verify(SIGNATURE_ALGORITHM, publicKey, fromBase64(signature), toBytes(`sync-notes ${deviceNonce}`));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}
