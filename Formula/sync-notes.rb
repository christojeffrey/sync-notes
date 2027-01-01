# scripts/build-release.ts writes this file.
class SyncNotes < Formula
  desc "Sync a folder of notes with your other devices"
  homepage "https://github.com/christojeffrey/sync-notes"
  version "0.1.3"

  depends_on :linux

  on_arm do
    url "https://github.com/christojeffrey/sync-notes/releases/download/0.1.3/sync-notes-linux-arm64.tar.gz"
    sha256 "4636571c54abd08a199fe04967c2d9e211e44b39f133e55d8bf32fa5efc5188b"
  end

  on_intel do
    url "https://github.com/christojeffrey/sync-notes/releases/download/0.1.3/sync-notes-linux-x64.tar.gz"
    sha256 "c6343f98bb82ae1c281d85f78dd5ba753c1499708a79c0204f17982fa9d56414"
  end

  def install
    bin.install "sync-notes"
  end

  def caveats
    <<~EOS
      After an upgrade, use the new version with:
        sync-notes restart
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/sync-notes version")
  end
end
