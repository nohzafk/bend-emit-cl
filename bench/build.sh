#!/bin/sh
# build.sh <emitter checkout> <core> <outdir> [--arena]
# Emits bench/cores/<core>.bend with that checkout's emitter into <outdir> and
# compiles it with SBCL; prints the path of the FASL.
set -eu
EM=$1 CORE=$2 OUT=$3
shift 3
BENCH=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
# the emitter resolves the core's imports from the BendHub cache (BEND_LIB,
# default ~/.bend/lib), fetching a missing package from the hub
(cd "$BENCH/cores" && bun "$EM/src/emit-cl.ts" "$CORE.bend" "$OUT" "$@") > "$OUT/emit.log" 2>&1 || {
  echo "emit failed: $EM, $CORE ($OUT/emit.log):" >&2; tail -20 "$OUT/emit.log" >&2; exit 1; }
sbcl --non-interactive \
  --eval "(sb-ext:exit :code (if (compile-file \"$OUT/$CORE.lisp\") 0 1))" > "$OUT/compile.log" 2>&1 || {
  echo "compile failed: $EM, $CORE ($OUT/compile.log):" >&2; tail -20 "$OUT/compile.log" >&2; exit 1; }
echo "$OUT/$CORE.fasl"
