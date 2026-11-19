#!/bin/sh
# score-notes.sh <gen-dir> [--raw <file>]
# Compiles and loads every module of <gen-dir> (ORDER and <id>.lisp, as bend-emit-cl writes
# them) in one SBCL, and prints a table, tab-separated, one row per module and a TOTAL:
#   module  compile_s  fasl_bytes  notes  warnings
# notes counts the sb-ext:compiler-note conditions of the module's compile-file, warnings
# its warnings. --raw <file> also writes one row per note: module, where (the top-level
# function), note (its text on one line). The fasls go to a temporary directory; nothing
# is written in <gen-dir>. A module that does not compile or load ends the run: exit 1.
#   SBCL       the sbcl binary (sbcl)
#   SBCL_OPTS  runtime options, such as "--dynamic-space-size 8000"
set -eu
usage() { sed -n '2s/^# //p' "$0" >&2; exit 2; }
[ "$#" -eq 1 ] || [ "$#" -eq 3 ] || usage
gen=$1 raw=""
if [ "$#" -eq 3 ]; then [ "$2" = --raw ] || usage; raw=$3; fi
[ -d "$gen" ] || { echo "missing path: $gen" >&2; exit 2; }
[ -f "$gen/ORDER" ] || { echo "missing path: $gen/ORDER" >&2; exit 2; }
while IFS= read -r id || [ -n "$id" ]; do
  [ -n "$id" ] || continue
  [ -f "$gen/$id.lisp" ] || { echo "missing path: $gen/$id.lisp" >&2; exit 2; }
done < "$gen/ORDER"
SBCL=${SBCL:-sbcl}
command -v "$SBCL" >/dev/null 2>&1 || { echo "no sbcl: set SBCL" >&2; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/score-notes.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir "$tmp/fasl"
# shellcheck disable=SC2086
if SCORE_GEN=$gen SCORE_TEMP=$tmp "$SBCL" ${SBCL_OPTS:-} --noinform --non-interactive --no-sysinit --no-userinit \
     --load "$(dirname "$0")/score-notes.lisp" > "$tmp/log" 2>&1 && [ -f "$tmp/table" ]; then
  cat "$tmp/table"
  [ -z "$raw" ] || cp "$tmp/raw" "$raw"
else
  module=$(cat "$tmp/failed-module" 2>/dev/null || echo unknown)
  reason=$(cat "$tmp/failed-reason" 2>/dev/null || grep -v '^;' "$tmp/log" | grep . | head -3 | tr '\n' ' ')
  echo "FAILED $module: $reason" >&2
  exit 1
fi
