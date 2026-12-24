#!/usr/bin/env bash
# Builds everything the server needs into ./dist-server:
#   neobox-server          the server binary
#   client/                the web client (static files, incl. neobox.wasm)
#   maps/                  built-in maps
# Requirements: Rust (rustup) with the wasm32-unknown-unknown target, Bun 1.5.0 (as in .github/workflows/ci.yml).
# BUILT=<directory> (optional, CI): takes neobox-server and neobox.wasm from there instead of building them, or leaves them
# there when it has none. The caller keeps one directory per version of the sources.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p client/public
server_build=
if [ -n "${BUILT:-}" ] && [ -f "$BUILT/neobox-server" ] && [ -f "$BUILT/neobox.wasm" ]; then
  echo "== game module and server: from $BUILT"
  server=$BUILT/neobox-server
  cp "$BUILT/neobox.wasm" client/public/neobox.wasm
else
  rustup target add wasm32-unknown-unknown >/dev/null
  echo "== server, beside the others"
  cargo build --release -p neobox-server &
  server_build=$!
  server=target/release/neobox-server
  echo "== game module (WASM)"
  cargo build --profile wasm --target wasm32-unknown-unknown -p neobox-wasm
  # A second optimiser, made for WebAssembly: the module loads sooner and runs faster in Firefox and Safari.
  # Never with --fast-math or --traps-never-happen: every player has to compute the same bits.
  bun x --bun --package binaryen@134.0.0 wasm-opt -O2 --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
    --enable-mutable-globals --enable-multivalue --enable-reference-types \
    target/wasm32-unknown-unknown/wasm/neobox_wasm.wasm -o client/public/neobox.wasm
fi

echo "== web client"
(cd client && bun install --frozen-lockfile && bun run build)

if [ -n "$server_build" ]; then
  wait "$server_build"
  if [ -n "${BUILT:-}" ]; then
    mkdir -p "$BUILT"
    cp "$server" client/public/neobox.wasm "$BUILT/"
  fi
fi

# Only what this script puts there: a server run from this directory keeps its data beside them.
mkdir -p dist-server
rm -rf dist-server/neobox-server dist-server/client dist-server/maps dist-server/geoip-update.sh
cp "$server" dist-server/
cp -r client/dist dist-server/client
cp -r maps dist-server/maps
cp deploy/geoip-update.sh dist-server/
chmod +x dist-server/geoip-update.sh
echo "done: dist-server/"
