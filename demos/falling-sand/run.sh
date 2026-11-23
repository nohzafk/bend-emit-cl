#!/bin/sh
# Emit the core, run the proof gate, open the window.
set -e
cd "$(dirname "$0")"
export PATH="$BEND_TOOLCHAINS/bend-$(cat ../../BEND_VERSION)/bin:$PATH" BEND_NO_TELEMETRY=1
bun ../../src/cli.js sand.bend out >/dev/null
if [ -f PROOF.bend ] && bend PROOF.bend --verdict 2>&1 | grep -q 'ALL PROOFS CHECK'; then
  SAND_LAW_LABEL="block laws L1-L6: PROVED (bend --verdict)"
else
  SAND_LAW_LABEL="block laws L1-L6: stated, NOT proved"
fi
export SAND_LAW_LABEL
exec sbcl --noinform --non-interactive --eval '(require :sb-posix)' --load run.lisp
