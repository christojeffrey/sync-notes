import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a delete limit that is not a whole number stops the start with a message", async () => {
  const folderPath = mkdtempSync(join(tmpdir(), "collab-main-"));
  const headlessProcess = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
    env: {
      PATH: process.env.PATH,
      SERVER_URL: "ws://localhost:1",
      SYNC_SECRET: "test-secret",
      FOLDER_PATH: folderPath,
      STATE_PATH: join(folderPath, ".state.sqlite"),
      MAX_LOCAL_DELETES: "many",
    },
    timeout: 4000,
    stderr: "pipe",
  });

  const errorOutput = await new Response(headlessProcess.stderr).text();
  const exitCode = await headlessProcess.exited;
  rmSync(folderPath, { recursive: true });

  expect(exitCode).toBe(2);
  expect(errorOutput).toContain("MAX_LOCAL_DELETES must be a whole number");
});
