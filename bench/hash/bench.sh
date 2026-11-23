#!/usr/bin/env bash
# Speed of bend-kit's hash in three lanes: native Bend, the Common Lisp
# bend-emit-cl emits under SBCL, and Ironclad. See README.md.
#
#   bench/hash/bench.sh [--reps N]
#
# KIT           a bend-kit checkout whose hash/hash.bend is measured, in place of
#               the BendHub package at the version hx.bend imports
# BEND          the bend binary (default: the one BEND_VERSION names under
#               $BEND_TOOLCHAINS, else bend on PATH)
# BEND_EMIT_CL  a bend-emit-cl checkout (default: the one this directory is in)
# CL_LIBS       a .qlot directory holding Ironclad and what it depends on
#               (default: bench/.qlot, which `qlot install` in bench/ fills)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT=$HERE/bench-out
export BEND_NO_TELEMETRY=1
pinned=$BEND_TOOLCHAINS/bend-$(cat "$ROOT/BEND_VERSION" 2>/dev/null)/bin/bend
if [ -n "${BEND:-}" ]; then bend=$BEND; elif [ -x "$pinned" ]; then bend=$pinned; else bend=bend; fi

reps=7
while [ $# -gt 0 ]; do
  case $1 in
    --reps) reps=$2; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
kit=${KIT:-}
emit=${BEND_EMIT_CL:-$ROOT}
libs=${CL_LIBS:-$ROOT/bench/.qlot}
if [ -n "$kit" ] && [ ! -f "$kit/hash/hash.bend" ]; then
  echo "no $kit/hash/hash.bend: KIT is not a bend-kit checkout" >&2; exit 2
fi
[ -f "$emit/src/cli.js" ] || { echo "no $emit/src/cli.js: BEND_EMIT_CL is not a bend-emit-cl checkout" >&2; exit 2; }

# Everything but Ironclad's compiled files is rebuilt on each run.
mkdir -p "$OUT"
find "$OUT" -mindepth 1 -maxdepth 1 ! -name fasl -exec rm -rf {} +
mkdir -p "$OUT/src" "$OUT/res"
cp "$HERE/hx.bend" "$HERE/bench.bend" "$OUT/src/"
if [ -n "$kit" ]; then
  # The checkout's file takes the place of the package: the import names it.
  cp "$kit/hash/hash.bend" "$OUT/src/"
  sed 's|^import bend-kit-hash@[0-9.]*/hash\.bend|import ./hash.bend|' "$HERE/hx.bend" > "$OUT/src/hx.bend"
  echo "hash: $kit/hash $(cat "$kit/hash/VERSION" 2>/dev/null), $reps calls per op"
else
  echo "hash: $(sed -n 's|^import \(bend-kit-hash@[0-9.]*\)/.*|\1|p' "$HERE/hx.bend") of BendHub, $reps calls per op"
fi

lanes="native cl ironclad"
. "$HERE/../cores.sh"
cores_open "$OUT/cores.tsv"
echo "lane native: $("$bend" version), build"
(cd "$OUT/src" && "$bend" bench.bend -o "$OUT/bench")
echo "lane native: run"
timed native "$OUT/bench" "$reps" > "$OUT/res/native.tsv"

echo "lane cl: emit with $emit, compile, sbcl $(sbcl --version | cut -d' ' -f2)"
(cd "$OUT/src" && bun "$emit/src/cli.js" hx.bend "$OUT/cl" --package bend.hx > "$OUT/emit.log" 2>&1) \
  || { tail -20 "$OUT/emit.log"; exit 2; }
sbcl --non-interactive --eval "(compile-file \"$OUT/cl/hx.lisp\")" > "$OUT/compile.log" 2>&1 || true
if [ ! -f "$OUT/cl/hx.fasl" ] || grep -a -q 'caught ERROR' "$OUT/compile.log"; then
  grep -a -A8 'caught ERROR' "$OUT/compile.log" | tail -40
  echo "lane cl: compile failed, see $OUT/compile.log" >&2; exit 2
fi
echo "lane cl: run"
timed cl sbcl --dynamic-space-size 4096 --script "$HERE/bench.lisp" bend "$OUT/cl/hx.fasl" "$reps" > "$OUT/res/cl.tsv"

if ls -d "$libs"/dists/*/software/ironclad* > /dev/null 2>&1; then
  echo "lane ironclad: $(basename "$(ls -d "$libs"/dists/*/software/ironclad* | head -1)"), run"
  timed ironclad sbcl --dynamic-space-size 4096 --script "$HERE/bench.lisp" ironclad "$libs/" "$OUT/fasl/" "$reps" \
    > "$OUT/res/ironclad.tsv"
else
  echo "lane ironclad: skipped (no Ironclad under $libs: run qlot install in $ROOT/bench, or set CL_LIBS)"
  lanes="native cl"
fi

# The table: the fastest call of each lane, the Lisp lanes as multiples of the
# native lane, and whether every call of every lane printed the native hash.
echo
echo "fastest of $reps calls, ms; x = times the native lane; MB = heap allocated per call"
files=()
for l in $lanes; do files+=("$OUT/res/$l.tsv"); done
awk -F'\t' -v lanes="$lanes" '
  FNR == 1 { lane = L[++k] }
  BEGIN { n = split(lanes, L, " "); k = 0 }
  { op = $1
    if (!(op in seen)) { seen[op] = 1; order[++ops] = op }
    key = lane SUBSEP op
    if (!(key in best) || $2 + 0 < best[key]) best[key] = $2 + 0
    if (lane == "native" && !(op in hash)) hash[op] = $3
    if ($3 != hash[op]) wrong[op] = wrong[op] " " lane "=" $3
    if (NF >= 4) mb[key] = $4 / 1e6 }
  END {
    printf "%-12s %9s", "op", "native"
    for (i = 2; i <= n; i++) printf " %10s %8s %9s", L[i], "x", "MB"
    printf "  %s\n", "hash"
    for (j = 1; j <= ops; j++) {
      op = order[j]; nat = best["native" SUBSEP op]
      printf "%-12s %9.2f", op, nat / 1000
      for (i = 2; i <= n; i++) {
        key = L[i] SUBSEP op
        if (key in best) printf " %10.2f %8.1f %9.1f", best[key] / 1000, best[key] / nat, mb[key]
        else printf " %10s %8s %9s", "-", "-", "-"
      }
      if (op in wrong) { printf "  DIFFERS:%s, native %s\n", wrong[op], hash[op]; bad++ }
      else printf "  %s\n", hash[op]
    }
    printf "%d ops with a lane whose hash differs from the native one\n", bad
    exit bad > 0
  }' "${files[@]}" | tee "$OUT/results.txt" && status=0 || status=$?
cores_report | tee -a "$OUT/results.txt"
exit "$status"
