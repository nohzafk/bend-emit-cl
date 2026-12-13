#!/bin/sh
# Emit the core, run the proof gate, open the window.
set -e
cd "$(dirname "$0")"
# the bend binary, by tools/bend-binary.sh; its directory comes first on PATH, so that
# `bend`, and `bend-check` which runs it, find it
bend=$(sh ../../tools/bend-binary.sh) || bend=
case $bend in
  */*) PATH=$(dirname "$bend"):$PATH ;;
esac
export PATH BEND_NO_TELEMETRY=1
bun ../../src/cli.js sand.bend out >/dev/null
if [ -f PROOF.bend ] && bend PROOF.bend --verdict 2>&1 | grep -q 'ALL PROOFS CHECK'; then
  SAND_LAW_LABEL="block laws L1-L6: PROVED (bend --verdict)"
else
  SAND_LAW_LABEL="block laws L1-L6: stated, NOT proved"
fi
export SAND_LAW_LABEL
# The slynk of the newest SLY in the Emacs package directory, unless given.
if [ -z "${SLYNK_LOADER+x}" ]; then
  SLYNK_LOADER=$(ls -d "$HOME"/.config/emacs/keel/packages/sly-*/slynk/slynk-loader.lisp 2>/dev/null | sort | tail -n 1)
fi
export SLYNK_LOADER
exec sbcl --noinform --non-interactive --eval '(require :sb-posix)' --load run.lisp
