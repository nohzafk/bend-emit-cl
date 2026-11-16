#!/bin/sh
set -e
cd "$(dirname "$0")"
[ -f vendor/bend/bend2/bend.ts ] || { echo "vendor/bend is not checked out: git submodule update --init"; exit 1; }

SBCL=$(./tools/check-sbcl.sh)
export SBCL

echo "==> typecheck"
bun tools/typecheck.ts

echo "==> unit & SBCL compilation/runtime tests"
# ./test only: vendor/bend holds Bend's own tests
bun test ./test

echo "==> conformance tests (Bend vs SBCL)"
if [ -n "$BEND" ] || [ -x "$BEND_TOOLCHAINS/bend-$(cat BEND_VERSION)/bin/bend" ] || command -v bend >/dev/null 2>&1; then
  for f in test/fixtures/basic.bend test/fixtures/strings.bend test/fixtures/symbols.bend test/fixtures/module_user.bend test/fixtures/nested_pairs.bend test/fixtures/frames.bend test/fixtures/rebuild.bend test/fixtures/pairs.bend; do
    bun test/conformance.ts "$f" --cases 15 --seed 1
  done
else
  echo "skip conformance: bend CLI not found (set BEND or install bend $(cat BEND_VERSION))"
fi

echo "==> all checks passed"
