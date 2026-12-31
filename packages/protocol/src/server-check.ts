export const SERVER_PORT = 8787;

/** A server answers a GET of this path with SERVER_ANSWER. Both values say "relay", because plugins that are already installed look for them. */
export const SERVER_CHECK_PATH = "/relay";
export const SERVER_ANSWER = "sync-notes relay";

/** The page with the link that opens Obsidian and fills in the server: `obsidian://sync-notes-setup?relay=ws://…`. */
export const SETUP_LINK_ACTION = "sync-notes-setup";

/** Returns the addresses of the hosts that answer as a server. `readPage` returns the text of a page, or throws, also when the host stays silent. */
export async function findServerUrlsAmong(hosts: string[], readPage: (url: string) => Promise<string>): Promise<string[]> {
  const answers = await Promise.all(hosts.map((host) => readPage(`http://${host}${SERVER_CHECK_PATH}`).catch(() => null)));
  return hosts.filter((_host, index) => answers[index] === SERVER_ANSWER).map((host) => `ws://${host}`);
}
