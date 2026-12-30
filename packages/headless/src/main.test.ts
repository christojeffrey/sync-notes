import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a shared folder that does not exist stops the start, because all files would look deleted", async () => {
  const parentPath = mkdtempSync(join(tmpdir(), "collab-main-"));
  const headlessProcess = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
    env: {
      PATH: process.env.PATH,
      SERVER_URL: "ws://localhost:1",
      VAULT_NAME: "Test",
      SYNC_PASSWORD: "test-password",
      FOLDER_PATH: join(parentPath, "missing"),
      STATE_PATH: join(parentPath, "state.sqlite"),
    },
    timeout: 4000,
    stderr: "pipe",
  });

  const errorOutput = await new Response(headlessProcess.stderr).text();
  const exitCode = await headlessProcess.exited;
  rmSync(parentPath, { recursive: true });

  expect(exitCode).toBe(2);
  expect(errorOutput).toContain("does not exist");
});
