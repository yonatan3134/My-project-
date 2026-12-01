#!/usr/bin/env bash
# Builds a ready-to-run Windows zip: START.bat + portable Node + the app.
# Usage: packaging/build-zip.sh [output-dir]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$here/dist}"
NODE_VERSION="${NODE_VERSION:-v24.23.0}"
name="TikTok-Mountain-Race"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pkg="$work/$name"
mkdir -p "$pkg/app" "$pkg/node" "$out"

# the app, with only what it needs to run
cp -r "$here/server.js" "$here/game.js" "$here/package.json" "$here/package-lock.json" "$here/public" "$pkg/app/"
(cd "$pkg/app" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)

# portable Node for Windows, checked against the official checksum
cache="$here/.cache"; mkdir -p "$cache"
if [ ! -f "$cache/node-$NODE_VERSION.exe" ]; then
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/win-x64/node.exe" -o "$cache/node.tmp"
  sum="$(curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | awk '$2=="win-x64/node.exe"{print $1}')"
  echo "$sum  $cache/node.tmp" | sha256sum -c - >/dev/null
  mv "$cache/node.tmp" "$cache/node-$NODE_VERSION.exe"
fi
cp "$cache/node-$NODE_VERSION.exe" "$pkg/node/node.exe"

cp "$here/GUIDE.html" "$pkg/GUIDE.html"
# Windows batch files need CRLF line endings
sed 's/$/\r/' "$here/packaging/START.bat" > "$pkg/START.bat"

rm -f "$out/$name.zip"
(cd "$work" && zip -qr -9 "$out/$name.zip" "$name")
echo "$out/$name.zip"
