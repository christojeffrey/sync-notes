/** The release build fills this in. It is null when the program runs from the source code. */
export const RELEASE_VERSION: string | null = process.env.SYNC_NOTES_RELEASE_VERSION ?? null;

/** Names the settings folder, the state folder and the systemd service. The source code has its own, so trying a change never touches the installed sync. */
export const INSTALL_NAME = RELEASE_VERSION === null ? "sync-notes-dev" : "sync-notes";
