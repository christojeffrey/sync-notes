import type { EditorView } from "@codemirror/view";

// Obsidian has these fields at runtime, but its typings do not declare them.
declare module "obsidian" {
  interface App {
    /** Unique id of the open vault. */
    appId: string;
    setting: {
      open(): void;
      openTabById(pluginId: string): void;
    };
  }
  interface Editor {
    cm: EditorView;
  }
}

declare global {
  interface Window {
    /** Set when the plugin unloads. Resolves when its last vault change is finished. */
    syncNotesStop?: Promise<unknown>;
  }
}
