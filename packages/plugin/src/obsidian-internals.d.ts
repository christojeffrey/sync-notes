import type { EditorView } from "@codemirror/view";

// Obsidian has these fields at runtime, but its typings do not declare them.
declare module "obsidian" {
  interface App {
    /** Unique id of the open vault. */
    appId: string;
  }
  interface Editor {
    cm: EditorView;
  }
}
