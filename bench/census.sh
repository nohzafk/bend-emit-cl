#!/bin/sh
# census.sh [--emitter DIR] [--tuples] [--rows N] <workload>
# Runs one workload once inside an arena and prints what it allocated, by type.
# <workload> is a workload's name (json-lines) or a core's (json, its first).
# See bench/README.md.
set -eu
BENCH=$(cd "$(dirname "$0")" && pwd)
EM=$(dirname "$BENCH") TUPLES=nil ROWS=25 W=""
usage() { sed -n '2,5s/^# \{0,1\}//p' "$0"; }
while [ $# -gt 0 ]; do
  case $1 in
    --emitter) EM=$2; shift 2 ;;
    --tuples) TUPLES=t; shift ;;
    --rows) ROWS=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *) W=$1; shift ;;
  esac
done
[ -n "$W" ] || { usage >&2; exit 2; }
CORE=${W%%-*}
[ -f "$BENCH/cores/$CORE.bend" ] || { echo "no core $CORE: json, md or csv" >&2; exit 2; }
[ -f "$EM/src/emit-cl.ts" ] || { echo "$EM is not a bend-emit-cl checkout" >&2; exit 2; }
EM=$(cd "$EM" && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/bend-emit-cl-census.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
fasl=$("$BENCH/build.sh" "$EM" "$CORE" "$WORK/$CORE")
sbcl --script "$BENCH/census.lisp" "$fasl" "$W" "$TUPLES" "$ROWS"
