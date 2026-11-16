#!/bin/sh
# run.sh [--emitter DIR] [--vs DIR] [--mode heap|arena] [--runs N] [core ...]
# Builds the bench cores with an emitter checkout and times every workload;
# with --vs, builds and times them with a second checkout too and prints both.
# See bench/README.md.
set -eu
BENCH=$(cd "$(dirname "$0")" && pwd)
A=$(dirname "$BENCH") B="" MODE=heap RUNS=7 CORES=""
usage() { sed -n '2,5s/^# \{0,1\}//p' "$0"; }
while [ $# -gt 0 ]; do
  case $1 in
    --emitter) A=$2; shift 2 ;;
    --vs) B=$2; shift 2 ;;
    --mode) MODE=$2; shift 2 ;;
    --runs) RUNS=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *) CORES="$CORES $1"; shift ;;
  esac
done
[ -n "$CORES" ] || CORES="json md csv"
case $MODE in
  heap) FLAG="" ;;
  arena) FLAG="--arena" ;;
  *) echo "mode is heap or arena, not $MODE" >&2; exit 2 ;;
esac
for c in $CORES; do
  [ -f "$BENCH/cores/$c.bend" ] || { echo "no core $c: json, md or csv" >&2; exit 2; }
done
checkout() {
  [ -f "$1/src/emit-cl.ts" ] || { echo "$1 is not a bend-emit-cl checkout" >&2; exit 2; }
  (cd "$1" && pwd)
}
describe() {
  rev=$(git -C "$1" rev-parse --short HEAD 2>/dev/null || echo "no git")
  git -C "$1" diff --quiet --ignore-submodules=all HEAD -- 2>/dev/null || rev="$rev, uncommitted changes"
  echo "$1 ($rev)"
}
A=$(checkout "$A")
[ -z "$B" ] || B=$(checkout "$B")
WORK=$(mktemp -d "${TMPDIR:-/tmp}/bend-emit-cl-bench.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

echo "mode $MODE, $RUNS runs, $(sbcl --version)"
echo "A: $(describe "$A")"
[ -z "$B" ] || echo "B: $(describe "$B")"

for side in A B; do
  em=$(eval echo "\$$side")
  [ -n "$em" ] || continue
  for c in $CORES; do
    fasl=$("$BENCH/build.sh" "$em" "$c" "$WORK/$side/$c" $FLAG)
    sbcl --script "$BENCH/bench.lisp" "$fasl" "$c" "$RUNS" >> "$WORK/$side.tsv"
  done
done

echo
if [ -z "$B" ]; then
  awk -F'\t' -v arena="$FLAG" '
    BEGIN {
      if (arena) printf "%-11s %5s %7s %9s %9s %10s %10s %8s  %s\n", "workload", "calls", "in KB", "best ms", "mean ms", "MB/call", "arena MB", "GC ms", "output hash"
      else       printf "%-11s %5s %7s %9s %9s %10s %8s  %s\n", "workload", "calls", "in KB", "best ms", "mean ms", "MB/call", "GC ms", "output hash"
    }
    {
      if (arena) printf "%-11s %5d %7.0f %9.2f %9.2f %10.3f %10.3f %8.1f  %s\n", $1, $2, $3/1000, $4, $5, $6, $7, $8, $9
      else       printf "%-11s %5d %7.0f %9.2f %9.2f %10.3f %8.1f  %s\n", $1, $2, $3/1000, $4, $5, $6, $8, $9
    }' "$WORK/A.tsv"
  exit 0
fi

awk -F'\t' -v arena="$FLAG" '
  NR == FNR { best[$1] = $4; mean[$1] = $5; mb[$1] = $6; amb[$1] = $7; gc[$1] = $8; h[$1] = $9; next }
  FNR == 1 {
    printf "%-11s %5s %9s %9s %6s %9s %9s %9s %9s", "workload", "calls", "A best", "B best", "B/A", "A mean", "B mean", "A MB/call", "B MB/call"
    if (arena) printf " %9s %9s", "A arena", "B arena"
    printf " %7s %7s  %s\n", "A GC", "B GC", "output"
  }
  {
    same = (h[$1] == $9) ? "same " $9 : "DIFFERS " h[$1] " " $9
    if (h[$1] != $9) differ = differ " " $1
    printf "%-11s %5d %9.2f %9.2f %6.2f %9.2f %9.2f %9.3f %9.3f", $1, $2, best[$1], $4, (best[$1] > 0 ? $4 / best[$1] : 0), mean[$1], $5, mb[$1], $6
    if (arena) printf " %9.3f %9.3f", amb[$1], $7
    printf " %7.1f %7.1f  %s\n", gc[$1], $8, same
  }
  END {
    if (differ) { printf "\noutputs differ:%s\n", differ; exit 1 }
  }' "$WORK/A.tsv" "$WORK/B.tsv"
