#!/bin/sh
# Emit the core and the handshake, run the proof gate, serve the page.
set -e
cd "$(dirname "$0")"
# the bend binary, by tools/bend-binary.sh; its directory comes first on PATH, so that
# `bend`, and `bend-check` which runs it, find it
bend=$(sh ../../tools/bend-binary.sh) || bend=
case $bend in
  */*) PATH=$(dirname "$bend"):$PATH ;;
esac
export PATH BEND_NO_TELEMETRY=1
[ -d node_modules/three ] || bun install
bun ../../src/cli.js galaxy.bend out >/dev/null
bun ../../src/cli.js handshake.bend out >/dev/null
# The page reads the law label from web/laws.json, written here on every run.
if ./bend-check PROOF.bend --verdict 2>&1 | grep -q 'ALL PROOFS CHECK'; then
  proved=true
else
  proved=false
fi
printf '{"proved": %s}\n' "$proved" > web/laws.json
if [ -z "${SLYNK_LOADER+x}" ]; then
  SLYNK_LOADER=$(ls -d "$HOME"/.config/emacs/keel/packages/sly-*/slynk/slynk-loader.lisp 2>/dev/null | sort | tail -n 1)
fi
export SLYNK_LOADER
exec sbcl --noinform --non-interactive --eval '(require :sb-posix)' --load run.lisp
