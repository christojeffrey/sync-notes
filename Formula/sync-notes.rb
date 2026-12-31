# scripts/build-release.ts writes this file.
class SyncNotes < Formula
  desc "Sync a folder of notes with your other devices"
  homepage "https://github.com/christojeffrey/sync-notes"
  version "0.1.2"

  depends_on :linux

  on_arm do
    url "https://github.com/christojeffrey/sync-notes/releases/download/0.1.2/sync-notes-linux-arm64.tar.gz"
    sha256 "8cd098836ede5157ba9e247a0fb4a5c7712947ee856dd1f3b876fec44bd54255"
  end

  on_intel do
    url "https://github.com/christojeffrey/sync-notes/releases/download/0.1.2/sync-notes-linux-x64.tar.gz"
    sha256 "19849394fc4aa0dcf78f38ac4c37d41b809f44bc4c12efb043e92d6b65dd53e0"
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
