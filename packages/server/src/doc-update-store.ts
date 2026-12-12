import type { Database } from "bun:sqlite";
import * as Y from "yjs";

const UPDATES_BEFORE_MERGE = 500;

/** Keeps each doc as a list of Yjs updates, and merges the list into one update when it grows long. */
export class DocUpdateStore {
  constructor(private readonly database: Database) {
    database.run(`
      CREATE TABLE IF NOT EXISTS doc_updates (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        "update" BLOB NOT NULL
      )
    `);
    database.run("CREATE INDEX IF NOT EXISTS doc_updates_doc_id ON doc_updates (doc_id, seq)");
  }

  loadDoc(docId: string): Y.Doc {
    const doc = new Y.Doc();
    const rows = this.database
      .query<{ update: Uint8Array }, [string]>('SELECT "update" FROM doc_updates WHERE doc_id = ? ORDER BY seq')
      .all(docId);
    for (const row of rows) {
      Y.applyUpdate(doc, row.update);
    }
    return doc;
  }

  appendUpdate(docId: string, update: Uint8Array): void {
    this.database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [docId, update]);
    if (this.countUpdates(docId) >= UPDATES_BEFORE_MERGE) {
      this.mergeUpdates(docId);
    }
  }

  mergeUpdates(docId: string): void {
    const mergedUpdate = Y.encodeStateAsUpdate(this.loadDoc(docId));
    this.database.transaction(() => {
      this.database.run("DELETE FROM doc_updates WHERE doc_id = ?", [docId]);
      this.database.run('INSERT INTO doc_updates (doc_id, "update") VALUES (?, ?)', [docId, mergedUpdate]);
    })();
  }

  private countUpdates(docId: string): number {
    return this.database
      .query<{ updateCount: number }, [string]>("SELECT COUNT(*) AS updateCount FROM doc_updates WHERE doc_id = ?")
      .get(docId)!.updateCount;
  }
}
