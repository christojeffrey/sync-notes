export const RELAY_PORT = 8787;


/** A relay answers a GET of this path with RELAY_ANSWER, but only to a device that may sync without the password. */
export const RELAY_CHECK_PATH = "/relay";
export const RELAY_ANSWER = "sync-notes relay";

/** The page with the link that opens Obsidian and fills in the relay: `obsidian://sync-notes-setup?relay=ws://…`. */
export const SETUP_LINK_ACTION = "sync-notes-setup";
