#!/usr/bin/env bash
# What one call of an op allocates in the emitted Lisp lane, by type.
#   bench/crypto/census.sh [op ...]
# With no op names, reports all 13. Requires SBCL with arena support.
# COLLECTIONS   a copy of bend-collections to measure instead of BendHub's
# BEND_EMIT_CL  a bend-emit-cl checkout (default: the one this directory is in)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
export BEND_NO_TELEMETRY=1
. "$HERE/build.sh"
case ${1:-} in -h|--help) sed -n '2,6p' "$0"; exit 0 ;; esac
select_ops "$@"
setup_build

mkdir -p "$HERE/.bend-tmp"
OUT=$(mktemp -d "$HERE/.bend-tmp/census.XXXXXX")
trap 'rm -rf "$OUT"' EXIT
stage_core
build_core
for op in $ops; do
  sbcl --dynamic-space-size 4096 --script "$HERE/census.lisp" "$OUT/cl/cx.fasl" "$op" "$size"
done
