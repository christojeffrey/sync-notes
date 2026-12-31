import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { $ } from "bun";

/** Builds the files of a GitHub release in dist/, and writes their checksums into the Homebrew formula. */
const repositoryPath = resolve(import.meta.dir, "..");
const releasePath = join(repositoryPath, "dist");
const pluginPath = join(repositoryPath, "packages/plugin");
const { version } = JSON.parse(readFileSync(join(pluginPath, "manifest.json"), "utf8")) as { version: string };

rmSync(releasePath, { recursive: true, force: true });
mkdirSync(releasePath);

await $`bun run build:plugin`.cwd(repositoryPath);
await $`cp main.js manifest.json ${releasePath}`.cwd(pluginPath);
const armChecksum = await buildCommand("arm64", "bun-linux-arm64");
const intelChecksum = await buildCommand("x64", "bun-linux-x64-baseline");
writeFileSync(join(repositoryPath, "Formula/sync-notes.rb"), makeFormula());
console.log(`Built ${version} in ${releasePath}`);

/** Returns the checksum of the archive. */
async function buildCommand(architecture: string, target: string): Promise<string> {
  const buildPath = join(releasePath, architecture);
  mkdirSync(buildPath);
  const releaseVersion = `process.env.SYNC_NOTES_RELEASE_VERSION=${JSON.stringify(version)}`;
  await $`bun build --compile --minify --target=${target} --define ${releaseVersion} packages/headless/src/sync-notes.ts --outfile ${join(buildPath, "sync-notes")}`.cwd(repositoryPath);
  const archivePath = join(releasePath, `sync-notes-linux-${architecture}.tar.gz`);
  await $`tar -czf ${archivePath} -C ${buildPath} sync-notes`;
  rmSync(buildPath, { recursive: true });
  return new Bun.CryptoHasher("sha256").update(readFileSync(archivePath)).digest("hex");
}

function makeFormula(): string {
  const downloadUrl = `https://github.com/christojeffrey/sync-notes/releases/download/${version}`;
  return `# scripts/build-release.ts writes this file.
class SyncNotes < Formula
  desc "Sync a folder of notes with your other devices"
  homepage "https://github.com/christojeffrey/sync-notes"
  version "${version}"

  depends_on :linux

  on_arm do
    url "${downloadUrl}/sync-notes-linux-arm64.tar.gz"
    sha256 "${armChecksum}"
  end

  on_intel do
    url "${downloadUrl}/sync-notes-linux-x64.tar.gz"
    sha256 "${intelChecksum}"
  end

  def install
    bin.install "sync-notes"
  end

  def caveats
    <<~EOS
      After an upgrade, run this in each synced folder to use the new version:
        sync-notes off && sync-notes on
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/sync-notes version")
  end
end
`;
}
