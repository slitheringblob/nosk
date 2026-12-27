#!/bin/sh
# Installs nosk for this user only (no root): the program in ~/.local/bin, the app in
# ~/.local/share/nosk, and a launcher entry so nosk shows up in your applications.
#
# Run it from an unpacked release (nosk-VERSION/install.sh), or from a checkout of the repo
# (desktop/install.sh), which builds the program first and needs Blood.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
PREFIX=${PREFIX:-"$HOME/.local"}

if [ -x "$HERE/bin/nosk" ]; then
    # An unpacked release: everything is already laid out.
    SRC_BIN="$HERE/bin/nosk"
    SRC_APP="$HERE/share/nosk/app"
    SRC_DESKTOP="$HERE/share/applications/nosk.desktop"
    SRC_ICON="$HERE/share/icons/hicolor/scalable/apps/nosk.svg"
else
    # A checkout: build, and take the app from frontend/.
    if ! command -v blood >/dev/null 2>&1; then
        echo "install.sh: Blood isn't installed. Get it from https://github.com/anomalyco/blood, or use a release tarball." >&2
        exit 1
    fi
    (cd "$HERE" && blood build . --release -o build/nosk)
    SRC_BIN="$HERE/build/nosk"
    SRC_APP=""
    SRC_DESKTOP="$HERE/nosk.desktop"
    SRC_ICON="$HERE/../frontend/assets/icon.svg"
fi

mkdir -p "$PREFIX/bin" "$PREFIX/share/nosk" "$PREFIX/share/applications" "$PREFIX/share/icons/hicolor/scalable/apps"
install -m 755 "$SRC_BIN" "$PREFIX/bin/nosk"

# Swap in the new app files whole, so files a newer version dropped don't linger.
NEW="$PREFIX/share/nosk/app.new"
rm -rf -- "$NEW"
if [ -n "$SRC_APP" ]; then cp -r "$SRC_APP" "$NEW"; else "$HERE/../frontend/scripts/collect-site.sh" "$NEW"; fi
rm -rf -- "$PREFIX/share/nosk/app"
mv "$NEW" "$PREFIX/share/nosk/app"

# The launcher entry runs this copy by its full path (~/.local/bin may not be on PATH).
sed "s|^Exec=nosk|Exec=$PREFIX/bin/nosk|" "$SRC_DESKTOP" > "$PREFIX/share/applications/nosk.desktop"
install -m 644 "$SRC_ICON" "$PREFIX/share/icons/hicolor/scalable/apps/nosk.svg"
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$PREFIX/share/applications" || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t "$PREFIX/share/icons/hicolor" 2>/dev/null || true

echo "Installed nosk in $PREFIX."
echo "Open it from your applications, or run: $PREFIX/bin/nosk ~/path/to/your/notes"
case ":$PATH:" in
    *":$PREFIX/bin:"*) ;;
    *) echo "($PREFIX/bin isn't on your PATH; add it to run plain \`nosk\`.)" ;;
esac
