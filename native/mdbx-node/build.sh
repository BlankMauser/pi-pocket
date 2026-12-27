#!/usr/bin/env bash
# Build native/mdbx-node/mdbx_native.node against Mithril-mine/libmdbx (stable v0.14.4+).
# Usage: native/mdbx-node/build.sh [libmdbx_dir]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEFAULT_MDBX_DIR="$HERE/.libmdbx-src"
if [ ! -f "$DEFAULT_MDBX_DIR/mdbx.h" ] && [ -f "/home/antigravity/pi-game-wt/libmdbx/mdbx.h" ]; then
  DEFAULT_MDBX_DIR="/home/antigravity/pi-game-wt/libmdbx"
fi
MDBX_DIR="${1:-${MDBX_DIR:-$DEFAULT_MDBX_DIR}}"
NODE_BIN="$(node -p 'process.execPath')"
NODE_INC="$(dirname "$(dirname "$NODE_BIN")")/include/node"

if [ ! -f "$MDBX_DIR/mdbx.h" ]; then
  echo "Cloning Mithril-mine/libmdbx (stable) into $MDBX_DIR ..."
  git clone --depth 1 --branch stable https://github.com/Mithril-mine/libmdbx.git "$MDBX_DIR"
fi

if [ ! -f "$MDBX_DIR/libmdbx.a" ]; then
  echo "Building libmdbx.a (release, MDBX_DEBUG=0) ..."
  make -C "$MDBX_DIR" -j"$(nproc)" libmdbx.a CFLAGS_EXTRA="-O3 -DNDEBUG -DMDBX_DEBUG=0" MDBX_BUILD_TIMESTAMP=unknown
fi

echo "Compiling mdbx_native.node against $MDBX_DIR and $NODE_INC ..."
gcc -shared -fPIC -O3 -DNDEBUG -Wall -Wextra \
  -I"$NODE_INC" -I"$MDBX_DIR" \
  "$HERE/mdbx_napi.c" "$MDBX_DIR/libmdbx.a" \
  -lstdc++ -lpthread -lrt \
  -o "$HERE/mdbx_native.node"

ls -lh "$HERE/mdbx_native.node"
node -e "const m = require('$HERE/mdbx_native.node'); console.log('Loaded libmdbx:', m.version());"
