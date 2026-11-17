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
# bend is the reference: without it the comparison has not run, which fails, unless
# SKIP_CONFORMANCE=1 asks to skip it; the last line then says so.
if [ "$SKIP_CONFORMANCE" = 1 ]; then
  echo "SKIP_CONFORMANCE=1: conformance not run"
  echo "==> checks passed; conformance NOT RUN"
  exit 0
fi
if ! { [ -n "$BEND" ] || [ -x "$BEND_TOOLCHAINS/bend-$(cat BEND_VERSION)/bin/bend" ] || command -v bend >/dev/null 2>&1; }; then
  echo "bend not found: set BEND or install bend $(cat BEND_VERSION); SKIP_CONFORMANCE=1 skips the comparison"
  exit 1
fi
all=$(mktemp)
one=$(mktemp)
trap 'rm -f "$all" "$one"' EXIT
for f in test/fixtures/basic.bend test/fixtures/strings.bend test/fixtures/symbols.bend test/fixtures/module_user.bend test/fixtures/nested_pairs.bend test/fixtures/frames.bend test/fixtures/rebuild.bend test/fixtures/pairs.bend; do
  rc=0
  bun test/conformance.ts "$f" --cases 15 --seed 1 > "$one" || rc=$?
  cat "$one"
  cat "$one" >> "$all"
  [ "$rc" = 0 ] || exit 1
done

echo "==> conformance summary"
grep '^summary ' "$all"
# each "<n> <word>" of the summary lines, added up by word
awk '/^summary /{for(i=2;i<NF;i++) if($i ~ /^[0-9]+$/){k=$(i+1); gsub(/[^a-z]/,"",k); c[k]+=$i}}
  END{printf "total: %d functions, %d compared, %d skipped; %d cases, %d equal, %d not run\n", c["functions"], c["compared"], c["skipped"], c["cases"], c["equal"], c["not"]}' "$all"

echo "==> all checks passed"
