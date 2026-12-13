#!/bin/sh
# Smoke test for server.lisp: static files, the WebSocket handshake (RFC 6455
# sample key), a text message in, and binary frames out with bytes consed.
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
bun ../../src/cli.js handshake.bend out >/dev/null
exec sbcl --noinform --non-interactive --load test-server.lisp
