import { expect, test } from "bun:test";
import { describeSyncStatus } from "../src/status-text";

const serverUrl = "ws://localhost:8787";

test("the status counts one item and several items in correct English", () => {
  const oneNote = describeSyncStatus({ kind: "synced", serverUrl, noteCount: 1, attachmentCount: 0 }, "Work");
  const oneFailedFile = describeSyncStatus({ kind: "filesFailed", serverUrl, failedFileCount: 1 }, "Work");
  const threeAttachments = describeSyncStatus({ kind: "transferringAttachments", serverUrl, leftAttachmentCount: 3 }, "Work");

  expect(oneNote.detail).toBe("1 note synced");
  expect(oneFailedFile.detail).toBe("1 file did not sync. The next connection tries again.");
  expect(threeAttachments.detail).toBe("3 attachments left");
});
