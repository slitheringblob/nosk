#!/bin/sh
# Builds the nosk desktop app for Linux (x86_64) and packages it two ways, in desktop/dist/:
#
#   nosk_VERSION_amd64.deb                  sudo apt install ./nosk_VERSION_amd64.deb
#   nosk-VERSION-linux-x86_64.tar.gz        tar xf it, then ./install.sh (no root; ~/.local)
#
# Needs Blood (https://github.com/anomalyco/blood) and dpkg-deb. The program only links libc
# (glibc 2.34+), so it runs on Ubuntu 22.04 and newer.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
VERSION=$(sed -n 's/^ *version: "\(.*\)"/\1/p' "$HERE/package.blood")
DIST="$HERE/dist"
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/nosk-package.XXXXXX")
trap 'rm -rf -- "$STAGE"' EXIT

# Each build gets a newer package version (0.1.0+202612271446), so installing it over an older
# build upgrades instead of apt saying "already the newest version".
BUILD=$(date -u +%Y%m%d%H%M)
echo "building nosk $VERSION+$BUILD"
(cd "$HERE" && blood build . --release -o build/nosk)
mkdir -p "$DIST"

# One tree, laid out as it installs: bin/, share/nosk/app, share/applications, share/icons.
lay_out() {
    prefix=$1
    mkdir -p "$prefix/bin" "$prefix/share/applications" "$prefix/share/icons/hicolor/scalable/apps"
    install -m 755 "$HERE/build/nosk" "$prefix/bin/nosk"
    "$HERE/../frontend/scripts/collect-site.sh" "$prefix/share/nosk/app"
    install -m 644 "$HERE/nosk.desktop" "$prefix/share/applications/nosk.desktop"
    install -m 644 "$HERE/../frontend/assets/icon.svg" "$prefix/share/icons/hicolor/scalable/apps/nosk.svg"
}

# .deb
DEB="$STAGE/deb"
lay_out "$DEB/usr"
mkdir -p "$DEB/DEBIAN"
SIZE=$(du -sk "$DEB/usr" | cut -f1)
cat > "$DEB/DEBIAN/control" <<EOF
Package: nosk
Version: $VERSION+$BUILD
Architecture: amd64
Maintainer: nosk <noreply@nosk.invalid>
Installed-Size: $SIZE
Depends: libc6 (>= 2.34), git
Recommends: chromium-browser | google-chrome-stable | microsoft-edge-stable
Section: editors
Priority: optional
Homepage: https://github.com/slitheringblob/nosk
Description: Notes and research in plain markdown files
 nosk opens a folder of markdown notes (an Obsidian vault works as is) in its
 own window: linked notes, backlinks, tags, full-text search and daily notes.
 A vault is a local folder, or a git repository nosk commits and syncs as you
 write. The same app runs in any browser against a GitHub repository.
EOF
dpkg-deb --root-owner-group --build "$DEB" "$DIST/nosk_${VERSION}_amd64.deb" >/dev/null
echo "wrote $DIST/nosk_${VERSION}_amd64.deb"

# tarball with a no-root installer
TAR="$STAGE/nosk-$VERSION"
lay_out "$TAR"
install -m 755 "$HERE/install.sh" "$TAR/install.sh"
tar -C "$STAGE" -czf "$DIST/nosk-$VERSION-linux-x86_64.tar.gz" "nosk-$VERSION"
echo "wrote $DIST/nosk-$VERSION-linux-x86_64.tar.gz"
