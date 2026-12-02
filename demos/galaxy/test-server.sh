#!/bin/sh
# Smoke test for server.lisp: static files, the WebSocket handshake (RFC 6455
# sample key), a text message in, and binary frames out with bytes consed.
set -e
cd "$(dirname "$0")"
export PATH="$BEND_TOOLCHAINS/bend-$(cat ../../BEND_VERSION)/bin:$PATH" BEND_NO_TELEMETRY=1
[ -d node_modules/three ] || bun install
bun ../../src/cli.js handshake.bend out >/dev/null
exec sbcl --noinform --non-interactive --load test-server.lisp
