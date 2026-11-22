#!/usr/bin/env bash
# What one call of one op allocates in the Common Lisp lane, by type.
#   bench/text/census.sh [--tuples] [--rows N] PACKAGE OP
# Emits the package's core on the heap, runs one call of OP inside an arena and
# prints the objects the call left there. --tuples tells pairs apart by the
# types of their components; --rows is how many types to list (default 25).
# BEND_EMIT_CL  bend-emit-cl checkout (default: the one this directory is in)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
export BEND_NO_TELEMETRY=1
fail() { echo "$*" >&2; exit 2; }
tuples=nil rows=25 args=()
while [ $# -gt 0 ]; do
  case $1 in
    --tuples) tuples=t; shift ;;
    --rows) [ $# -ge 2 ] || fail "--rows needs a positive integer"; rows=$2; shift 2 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    -*) fail "unknown argument $1" ;;
    *) args+=("$1"); shift ;;
  esac
done
[ ${#args[@]} -eq 2 ] || fail "usage: census.sh [--tuples] [--rows N] PACKAGE OP"
[[ $rows =~ ^[1-9][0-9]*$ ]] || fail "--rows needs a positive integer"
name=${args[0]} op=${args[1]}
dir=$HERE/$name
[ -f "$dir/ops.txt" ] || fail "no package $name under $HERE"
grep -qxF "$op" "$dir/ops.txt" || fail "no op $op in $name: $(tr '\n' ' ' < "$dir/ops.txt")"
emit=${BEND_EMIT_CL:-$ROOT}
[ -f "$emit/src/emit-cl.ts" ] || fail "no $emit/src/emit-cl.ts: set BEND_EMIT_CL to a bend-emit-cl checkout"
emit=$(cd "$emit" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/bend-emit-cl-census.XXXXXX")
trap 'rm -rf "$work"' EXIT
python3 "$dir/input.py" "$work/input"
(cd "$dir" && bun "$emit/src/emit-cl.ts" core.bend "$work" --package "bend.text-$name") > "$work/emit.log" 2>&1 \
  || { cat "$work/emit.log" >&2; fail "$name: emit failed"; }
(cd "$work" && sbcl --non-interactive --eval '(compile-file "core.lisp")') > "$work/compile.log" 2>&1 \
  || { cat "$work/compile.log" >&2; fail "$name: compile failed"; }
[ -f "$work/core.fasl" ] || { cat "$work/compile.log" >&2; fail "$name: compile failed"; }
sbcl --dynamic-space-size 4096 --script "$HERE/census.lisp" \
  "$work/core.fasl" "$dir/bench.lisp" "$work/input" "$name" "$op" "$tuples" "$rows"
