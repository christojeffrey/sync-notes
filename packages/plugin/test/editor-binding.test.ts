import { expect, test } from "bun:test";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { App } from "obsidian";
import { ySync } from "y-codemirror.next";
import {
  type Device,
  EditorBindings,
  editFile,
  readServer,
  shareFiles,
  useTestServer,
  waitForServer,
  waitUntil,
} from "./devices";
import { MarkdownView, editorInfoField } from "./fake-obsidian";

useTestServer();

/** An editor without a DOM. It runs the plugin that copies typed text to the note doc, as a real EditorView does. */
class FakeEditorView {
  state: EditorState;
  private boundNote: { update: (update: object) => void } | null = null;

  constructor(state: EditorState) {
    this.state = state;
  }

  dispatch(...transactionSpecs: TransactionSpec[]): void {
    const transaction = this.state.update(...transactionSpecs);
    this.state = transaction.state;
    this.boundNote?.update({ docChanged: transaction.docChanged, transactions: [transaction], changes: transaction.changes });
  }

  startTypingInNote(): void {
    this.boundNote = (ySync as unknown as { create: (view: FakeEditorView) => { update: (update: object) => void } }).create(this);
  }
}

function openEditor({ vault, folderSync }: Device, path: string, editorText: string) {
  const markdownView = new MarkdownView(vault.getFileByPath(path), { cm: null });
  const app = { workspace: { getLeavesOfType: () => [{ view: markdownView }], updateOptions: () => {} } };
  const editorBindings = new EditorBindings(app as unknown as App);
  const editorView = new FakeEditorView(
    EditorState.create({ doc: editorText, extensions: [editorBindings.editorExtension, editorInfoField.init(() => ({ file: markdownView.file }))] }),
  );
  markdownView.editor.cm = editorView;
  editorBindings.setFolderSync(folderSync);
  return { editorView, editorBindings, markdownView };
}

test("typing in a note with Windows line endings changes the same place in the synced note", async () => {
  const device = await shareFiles({ "Plan.md": "one\r\ntwo\r\nthree\r\nfour" });
  const { editorView } = openEditor(device, "Plan.md", "one\ntwo\nthree\nfour");
  editorView.startTypingInNote();

  editorView.dispatch({ changes: { from: editorView.state.doc.length - 4, insert: "the " } });

  expect(editorView.state.doc.toString()).toBe("one\r\ntwo\r\nthree\r\nthe four");
  await waitUntil(() => readServer()["Plan.md"] !== "one\r\ntwo\r\nthree\r\nfour");
  expect(readServer()).toEqual({ "Plan.md": "one\r\ntwo\r\nthree\r\nthe four" });
});

test("text that was typed before the note is bound stays in the editor and reaches the server when Obsidian saves it", async () => {
  const device = await shareFiles({ "Today.md": "Morning" });
  const typedText = "Morning\nA thought";

  const { editorView, editorBindings } = openEditor(device, "Today.md", typedText);
  expect(editorView.state.doc.toString()).toBe(typedText);
  await editFile(device, "Today.md", typedText);
  await waitForServer({ "Today.md": typedText });
  editorBindings.refresh();

  expect(editorView.state.doc.toString()).toBe(typedText);
  expect(device.folderSync!.canOpenInEditor(device.folderSync!.findFileId("Today.md")!, typedText)).toBe(true);
});

test("a bound editor shows what other devices changed since the last save", async () => {
  const device = await shareFiles({ "Plan.md": "First" });
  const { noteText } = device.folderSync!.openInEditor(device.folderSync!.findFileId("Plan.md")!);
  noteText.insert(5, " and second");

  const { editorView } = openEditor(device, "Plan.md", "First");

  expect(editorView.state.doc.toString()).toBe("First and second");
});

test("a note in reading view keeps syncing through its file", async () => {
  const device = await shareFiles({ "Plan.md": "First" });
  const { editorBindings, markdownView } = openEditor(device, "Plan.md", "First");
  markdownView.mode = "preview";
  editorBindings.refresh();

  await editFile(device, "Plan.md", "First and second");

  await waitForServer({ "Plan.md": "First and second" });
});
