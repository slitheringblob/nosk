#!/bin/sh
# Copies the files the app is made of (and nothing else: no tests, sources or node_modules) into
# DEST. Used by the GitHub Pages deploy and by the desktop app's packaging, so both ship the same
# app. Add new shell files here (and to sw.js SHELL).
set -eu
DEST=${1:?usage: collect-site.sh DEST}
FRONTEND=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$DEST/js"
DEST=$(cd "$DEST" && pwd) # the deploy passes a relative path; the copies below run from FRONTEND
cd "$FRONTEND"
cp -r index.html sw.js manifest.webmanifest nosk.wasm assets css lib "$DEST/"
cp js/theme-boot.js js/markdown.js js/sidebar-layout.js js/theme.js js/ui.js js/utils.js "$DEST/js/"
cp -r js/vault "$DEST/js/vault"
