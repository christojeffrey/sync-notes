import { test } from "bun:test";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import { FOLDER_DOC_NAME, addAttachment, addFile, applyTextDiff } from "@obsidian-collab/protocol";
import {
  type Device,
  type Files,
  makeDevice,
  startSync,
  toFileContent,
  useTestRelay,
  waitForAll,
} from "./devices";

useTestRelay();

/** Leaves the local databases that the plugin had before it kept file records. */
async function saveDocsWithoutRecords({ vault }: Device, files: Files): Promise<void> {
  const folderDoc = new Y.Doc();
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith(".md")) {
      const noteDoc = new Y.Doc();
      applyTextDiff(noteDoc, text, null);
      await saveDoc(`collab/${vault.appId}/${addFile(folderDoc, path)}`, noteDoc);
    } else {
      addAttachment(folderDoc, path, new Bun.CryptoHasher("sha256").update(text).digest("hex"));
    }
  }
  await saveDoc(`collab/${vault.appId}/${FOLDER_DOC_NAME}`, folderDoc);
}

async function saveDoc(databaseName: string, doc: Y.Doc): Promise<void> {
  const persistence = new IndexeddbPersistence(databaseName, doc);
  await persistence.whenSynced;
  await persistence.destroy();
}

test("a device from before the file records goes on, keeps both texts of a changed note and writes a missing note", async () => {
  const syncedFiles = { "Same.md": "Same", "Changed.md": "Synced", "Missing.md": "Missing", "Same.png": "Image" };
  const phone = makeDevice({ "Same.md": "Same", "Changed.md": "Local", "Same.png": "Image" }, { hasJoined: true });
  await saveDocsWithoutRecords(phone, syncedFiles);
  phone.vault.putFile("Same.png", toFileContent("Same.png", "Image"));

  startSync(phone);

  await waitForAll([phone], { ...syncedFiles, "Changed (conflict).md": "Local" });
});
