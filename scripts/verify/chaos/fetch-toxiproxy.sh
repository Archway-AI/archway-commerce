#!/bin/sh
# Ensures the pinned Toxiproxy server (Shopify/toxiproxy, MIT licence) is in the git-ignored cache .cache/toxiproxy/<version>/ and matches its sha256.
# pnpm verify chaos runs it before every chaos run: a cached binary is hashed again each time, and a binary that does not match is never run.
# Prints the binary's path on success.
#   --offline     never download: fail when the cached binary is missing or does not match (used by --dry-run and the unit tests)
#   --dir <dir>   the cache root instead of <repo>/.cache/toxiproxy (unit tests)
# Only linux-amd64 is pinned: any other host fails with "cannot run here", which the verify CLI reports as incomplete.
set -eu
VERSION=2.13.0
# The digest GitHub's release metadata gives for toxiproxy-server-linux-amd64 of v2.13.0
# (https://api.github.com/repos/Shopify/toxiproxy/releases/tags/v2.13.0, assets[].digest).
SHA256=bf529e8bb9a05cd293f45a3f1d0aa66ff9469680dcdca7e0ebeae21f1b83de89
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
CACHE="$ROOT/.cache/toxiproxy"
OFFLINE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --offline) OFFLINE=1 ;;
    --dir) shift; CACHE="$1" ;;
    *) echo "fetch-toxiproxy: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ;;
  *) echo "fetch-toxiproxy: cannot run here: only linux-amd64 is pinned, this host is $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
DIR="$CACHE/$VERSION"
BIN="$DIR/toxiproxy-server"
matches() { [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$SHA256" ]; }
if [ -f "$BIN" ]; then
  if matches "$BIN"; then chmod 755 "$BIN"; echo "$BIN"; exit 0; fi
  echo "fetch-toxiproxy: $BIN does not match the pinned sha256; removing it" >&2
  rm -f "$BIN"
fi
if [ "$OFFLINE" = 1 ]; then echo "fetch-toxiproxy: no verified binary at $BIN (offline: nothing downloaded)" >&2; exit 1; fi
mkdir -p "$DIR"
TMP="$DIR/download.$$"
trap 'rm -f "$TMP"' EXIT
curl -fsSL --proto =https --proto-redir =https --max-time 120 -o "$TMP" "https://github.com/Shopify/toxiproxy/releases/download/v$VERSION/toxiproxy-server-linux-amd64"
if ! matches "$TMP"; then echo "fetch-toxiproxy: sha256 mismatch for the v$VERSION download; refusing it" >&2; exit 1; fi
chmod 755 "$TMP"
mv "$TMP" "$BIN"
echo "$BIN"
