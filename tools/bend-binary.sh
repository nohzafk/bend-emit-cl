#!/bin/sh
# Prints the bend binary, found one way for the whole repository: $BEND if set; else
# $BEND_TOOLCHAINS/bend-<the version BEND_VERSION names>/bin/bend, when that file is
# executable; else bend on PATH. Exit 1 when there is none.
# tools/bend-binary.ts is the same order for the TypeScript, the function in
# tools/hub/hub-sweep.py for the Python tool.
#   bend=$(sh tools/bend-binary.sh) || use-no-bend
ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "${BEND:-}" ]; then
  echo "$BEND"
  exit 0
fi
if [ -n "${BEND_TOOLCHAINS:-}" ]; then
  pinned=$BEND_TOOLCHAINS/bend-$(cat "$ROOT/BEND_VERSION")/bin/bend
  if [ -x "$pinned" ]; then
    echo "$pinned"
    exit 0
  fi
fi
if command -v bend >/dev/null 2>&1; then
  command -v bend
  exit 0
fi
exit 1
