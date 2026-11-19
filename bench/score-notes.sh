#!/bin/sh
# score-notes.sh <gen-dir> [--raw <file>] [--policy file|speed3]
# Compiles and loads every module of <gen-dir> (ORDER and <id>.lisp, as bend-emit-cl writes
# them) in one SBCL, and prints a table, tab-separated, one row per module and a TOTAL:
#   module  compile_s  fasl_bytes  notes  warnings
# notes counts the sb-ext:compiler-note conditions of the module's compile-file, warnings
# its warnings. --raw <file> also writes one row per note: module, where (the top-level
# function), note (its text on one line). --policy says what the modules compile under: file
# (the default), the policy each file declares itself; speed3, (optimize (speed 3) (safety 1)
# (debug 0)) proclaimed before the first, which takes a larger heap (SBCL_OPTS). A fasl holds
# the path of its source, so the modules are compiled from copies in a temporary directory,
# whose path is as long for every <gen-dir>; the fasls go there too, and nothing is written in
# <gen-dir>. A module that does not compile or
# load ends the run: exit 1.
#   SBCL       the sbcl binary (sbcl)
#   SBCL_OPTS  runtime options, such as "--dynamic-space-size 8000"
set -eu
usage() { sed -n '2s/^# //p' "$0" >&2; exit 2; }
[ "$#" -ge 1 ] || usage
gen=$1 raw="" policy=file
shift
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case $1 in
    --raw) raw=$2 ;;
    --policy) policy=$2 ;;
    *) usage ;;
  esac
  shift 2
done
case $policy in file | speed3) ;; *) usage ;; esac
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
mkdir "$tmp/fasl" "$tmp/src"
cp "$gen/ORDER" "$tmp/src/ORDER"
while IFS= read -r id || [ -n "$id" ]; do
  [ -n "$id" ] || continue
  mkdir -p "$(dirname "$tmp/src/$id")"
  cp "$gen/$id.lisp" "$tmp/src/$id.lisp"
done < "$gen/ORDER"
# shellcheck disable=SC2086
if SCORE_GEN=$tmp/src SCORE_TEMP=$tmp SCORE_POLICY=$policy "$SBCL" ${SBCL_OPTS:-} --noinform --non-interactive --no-sysinit --no-userinit \
     --load "$(dirname "$0")/score-notes.lisp" > "$tmp/log" 2>&1 && [ -f "$tmp/table" ]; then
  cat "$tmp/table"
  [ -z "$raw" ] || cp "$tmp/raw" "$raw"
else
  module=$(cat "$tmp/failed-module" 2>/dev/null || echo unknown)
  reason=$(cat "$tmp/failed-reason" 2>/dev/null || grep -v '^;' "$tmp/log" | grep . | head -3 | tr '\n' ' ')
  echo "FAILED $module: $reason" >&2
  exit 1
fi
