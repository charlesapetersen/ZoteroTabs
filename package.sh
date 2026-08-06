#!/usr/bin/env bash
# Build a distributable zip for a GitHub release.
#
#   ./package.sh          -> zoterotabs-<version>.zip
#
# The zip contains only what Chrome needs to load the extension, plus the docs.
# Unzip it and point "Load unpacked" at the resulting folder.
set -euo pipefail
cd "$(dirname "$0")"

VERSION=$(sed -n 's/[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' manifest.json | head -1)
if [ -z "$VERSION" ]; then
  echo "could not read version from manifest.json" >&2
  exit 1
fi

NAME="zoterotabs-${VERSION}"
OUT="${NAME}.zip"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

# Stage under a named folder so unzipping yields one directory to point
# "Load unpacked" at, rather than scattering files into Downloads.
mkdir -p "$STAGE/$NAME"
cp -R \
  manifest.json \
  background.js common.js \
  popup.html popup.css popup.js \
  options.html options.js \
  icons \
  README.md LICENSE CHANGELOG.md \
  "$STAGE/$NAME/"
find "$STAGE" -name '.DS_Store' -delete

rm -f "$OUT"
(cd "$STAGE" && zip -r -q "$OUT" "$NAME")
mv "$STAGE/$OUT" "$OUT"

echo "built $OUT ($(du -h "$OUT" | cut -f1 | tr -d ' '))"
unzip -l "$OUT" | tail -1
