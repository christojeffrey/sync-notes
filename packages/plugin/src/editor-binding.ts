import { Compartment, EditorState, type Extension, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import { type App, MarkdownView, type TFile, editorInfoField } from "obsidian";
import { yCollab, ySyncAnnotation, ySyncFacet, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import type { FolderSync } from "./folder-sync";

type EditorBinding = {
  fileId: string;
  file: TFile;
};

/** Binds each Markdown editor that shows a shared note to the note's Y.Text, with remote cursors. */
export class EditorBindings {
  private readonly compartment = new Compartment();
  private readonly bindings = new Map<EditorView, EditorBinding>();
  private folderSync: FolderSync | null = null;

  constructor(private readonly app: App) {}

  get editorExtension(): Extension {
    return this.compartment.of([]);
  }

  setFolderSync(folderSync: FolderSync | null): void {
    for (const [editorView, binding] of this.bindings) {
      this.unbind(editorView, binding);
    }
    this.folderSync = folderSync;
    this.refresh();
  }

  refresh(): void {
    const shownEditorViews = new Set<EditorView>();
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView) || leaf.view.file === null) {
        continue;
      }
      const file = leaf.view.file;
      const editorView = leaf.view.editor.cm;
      shownEditorViews.add(editorView);
      const fileId = this.findBindableFileId(leaf.view, file);
      const binding = this.bindings.get(editorView);
      if (binding?.fileId === fileId && binding?.file === file) {
        continue;
      }
      if (binding !== undefined) {
        this.unbind(editorView, binding);
      }
      if (fileId !== undefined && this.folderSync?.canOpenInEditor(fileId, editorView.state.doc.toString())) {
        this.bind(editorView, file, fileId);
      }
    }
    for (const [editorView, binding] of this.bindings) {
      if (!shownEditorViews.has(editorView)) {
        this.unbind(editorView, binding);
      }
    }
  }

  /** A note in reading view has no owner for its text, so it syncs through the file, and Obsidian shows the new file. */
  private findBindableFileId(markdownView: MarkdownView, file: TFile): string | undefined {
    return markdownView.getMode() === "source" ? this.folderSync?.findFileId(file.path) : undefined;
  }

  private bind(editorView: EditorView, file: TFile, fileId: string): void {
    // An editor that was open before the plugin loaded gets the registered extensions only on updateOptions.
    if (this.compartment.get(editorView.state) === undefined) {
      this.app.workspace.updateOptions();
    }
    const { noteText, awareness } = this.folderSync!.openInEditor(fileId);
    const text = noteText.toString();
    // By default an editor counts "\r\n" as one character, which would shift every edit in the note doc, where it is two.
    const lineSeparator = EditorState.lineSeparator.of("\n");
    editorView.dispatch({ effects: this.compartment.reconfigure(lineSeparator) });
    if (editorView.state.doc.toString() !== text) {
      editorView.dispatch({ changes: { from: 0, to: editorView.state.doc.length, insert: text } });
    }
    editorView.dispatch({
      effects: this.compartment.reconfigure([
        lineSeparator,
        yCollab(noteText, awareness, { undoManager: new Y.UndoManager(noteText) }),
        Prec.highest(keymap.of(yUndoManagerKeymap)),
        ignoreChangesOfOtherFiles(file),
      ]),
    });
    this.bindings.set(editorView, { fileId, file });
  }

  private unbind(editorView: EditorView, binding: EditorBinding): void {
    this.bindings.delete(editorView);
    editorView.dispatch({ effects: this.compartment.reconfigure([]) });
    this.folderSync?.closeInEditor(binding.fileId);
  }
}

/**
 * Obsidian reuses an editor when a tab opens another file, and loads the other file's text as an edit.
 * The sync plugin of y-codemirror would copy that edit into the old note, so this marks it as already synced.
 */
function ignoreChangesOfOtherFiles(boundFile: TFile): Extension {
  return EditorState.transactionExtender.of((transaction) => {
    if (transaction.startState.field(editorInfoField).file === boundFile) {
      return null;
    }
    return { annotations: ySyncAnnotation.of(transaction.startState.facet(ySyncFacet)) };
  });
}
