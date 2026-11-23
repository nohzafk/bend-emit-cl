#!/usr/bin/env bash
# Speed of bend-collections' hashes, ciphers and MACs in three lanes: native
# Bend, the Common Lisp bend-emit-cl emits under SBCL, and Ironclad. See
# README.md.
#
#   bench/crypto/bench.sh [--reps N]
#
# COLLECTIONS   a copy of bend-collections whose src/ is measured, in place of
#               the BendHub package at the version cx.bend imports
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
case $bend in
  */*) bend=$(cd "$(dirname "$bend")" && pwd)/$(basename "$bend") ;;
esac

# Each op and the bytes of its message. Byte i of every message is i mod 251.
ops="sha256:1048576 sha256.packed:1048576 sha512:1048576 sha3_256:1048576 blake2b:1048576 blake2s:1048576 blake3:1048576"
ops="$ops chacha20:1048576 poly1305:1048576 chacha20poly1305:1048576 aes256:1048576 aes256gcm:1048576 hmac_sha256:1048576"

reps=7
while [ $# -gt 0 ]; do
  case $1 in
    --reps) reps=$2; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
collections=${COLLECTIONS:-}
emit=${BEND_EMIT_CL:-$ROOT}
libs=${CL_LIBS:-$ROOT/bench/.qlot}
if [ -n "$collections" ] && [ ! -f "$collections/src/crypto/sha/sha256.bend" ]; then
  echo "no $collections/src/crypto/sha/sha256.bend: COLLECTIONS is not a copy of bend-collections" >&2; exit 2
fi
[ -f "$emit/src/cli.js" ] || { echo "no $emit/src/cli.js: BEND_EMIT_CL is not a bend-emit-cl checkout" >&2; exit 2; }

# Everything but Ironclad's compiled files is rebuilt on each run.
mkdir -p "$OUT"
find "$OUT" -mindepth 1 -maxdepth 1 ! -name fasl -exec rm -rf {} +
mkdir -p "$OUT/src" "$OUT/res"
cp "$HERE/cx.bend" "$HERE/bench.bend" "$OUT/src/"
if [ -n "$collections" ]; then
  # The copy's sources take the place of the package: the imports name them.
  mkdir -p "$OUT/src/collections"
  cp -R "$collections/src" "$OUT/src/collections/"
  sed 's|^import bend-collections@[0-9.]*/|import ./collections/|' "$HERE/cx.bend" > "$OUT/src/cx.bend"
  echo "bend-collections: $collections, $reps calls per op"
else
  echo "bend-collections: $(sed -n 's|^import \(bend-collections@[0-9.]*\)/.*|\1|p' "$HERE/cx.bend" | head -1) of BendHub, $reps calls per op"
fi

# One native program an op, with a main that starts that op and nothing else:
# the code bend makes for an op changes with what else the program can reach.
lanes="native cl ironclad"
echo "lane native: $("$bend" version), build and run each op"
: > "$OUT/res/native.tsv"
for entry in $ops; do
  op=${entry%%:*} size=${entry#*:}
  printf 'import Base\nimport ./bench.bend as B\n\ndef main() -> IO(Unit):\n  B.start(~B.op.%s)\n' "$op" \
    > "$OUT/src/main.bend"
  rm -f "$OUT/bench"
  (cd "$OUT/src" && "$bend" main.bend -o "$OUT/bench") > "$OUT/build-$op.log" 2>&1 \
    || { tail -20 "$OUT/build-$op.log"; echo "lane native: $op: build failed" >&2; exit 2; }
  [ -x "$OUT/bench" ] || { tail -20 "$OUT/build-$op.log"; echo "lane native: $op: no executable" >&2; exit 2; }
  "$OUT/bench" "$reps" "$size" < /dev/null >> "$OUT/res/native.tsv"
done

echo "lane cl: emit with $emit, compile, sbcl $(sbcl --version | cut -d' ' -f2)"
(cd "$OUT/src" && bun "$emit/src/cli.js" cx.bend "$OUT/cl" --package bend.cx > "$OUT/emit.log" 2>&1) \
  || { tail -20 "$OUT/emit.log"; exit 2; }
sbcl --non-interactive --eval "(compile-file \"$OUT/cl/cx.lisp\")" > "$OUT/compile.log" 2>&1 || true
if [ ! -f "$OUT/cl/cx.fasl" ] || grep -a -q 'caught ERROR' "$OUT/compile.log"; then
  grep -a -A8 'caught ERROR' "$OUT/compile.log" | tail -40
  echo "lane cl: compile failed, see $OUT/compile.log" >&2; exit 2
fi
echo "lane cl: run each op"
: > "$OUT/res/cl.tsv"
for entry in $ops; do
  op=${entry%%:*} size=${entry#*:}
  sbcl --dynamic-space-size 4096 --script "$HERE/bench.lisp" bend "$OUT/cl/cx.fasl" "$reps" "$op" "$size" \
    < /dev/null >> "$OUT/res/cl.tsv"
done

if ls -d "$libs"/dists/*/software/ironclad* > /dev/null 2>&1; then
  echo "lane ironclad: $(basename "$(ls -d "$libs"/dists/*/software/ironclad* | head -1)"), run each op"
  : > "$OUT/res/ironclad.tsv"
  for entry in $ops; do
    op=${entry%%:*} size=${entry#*:}
    sbcl --dynamic-space-size 4096 --script "$HERE/bench.lisp" ironclad "$libs/" "$OUT/fasl/" "$reps" "$op" "$size" \
      < /dev/null >> "$OUT/res/ironclad.tsv"
  done
else
  echo "lane ironclad: skipped (no Ironclad under $libs: run qlot install in $ROOT/bench, or set CL_LIBS)"
  lanes="native cl"
fi

# The table: the fastest call of each lane, cl as a multiple of native, and
# whether every call of every lane printed the same answer as Ironclad, the
# reference. An op Ironclad lacks (BLAKE3, ChaCha20-Poly1305) is checked by
# agreement alone.
echo
echo "fastest of $reps calls, ms; x = cl / native; cl MB = heap allocated by the last cl call"
files=()
for l in $lanes; do files+=("$OUT/res/$l.tsv"); done
awk -F'\t' -v lanes="$lanes" -v ops="$ops" '
  BEGIN { n = split(lanes, L, " "); k = 0
          m = split(ops, O, " ")
          for (j = 1; j <= m; j++) { split(O[j], p, ":"); order[j] = p[1]; size[p[1]] = p[2] } }
  FNR == 1 { lane = L[++k] }
  { op = $1; key = lane SUBSEP op
    if (!(key in best) || $2 + 0 < best[key]) best[key] = $2 + 0
    if (!((op, lane) in got)) { got[op, lane] = $3; lanelist[op] = lanelist[op] " " lane "=" $3 }
    else if (got[op, lane] != $3) split_lane[op] = split_lane[op] " " lane
    if (NF >= 4) mb[key] = $4 / 1e6 }
  function cell(key, div) { return (key in best) ? sprintf("%.2f", best[key] / div) : "-" }
  END {
    printf "%-16s %7s %9s %9s %6s %7s %9s  %s\n", "op", "bytes", "native", "cl", "x", "cl MB", "ironclad", "check"
    for (j = 1; j <= m; j++) {
      op = order[j]; nat = best["native" SUBSEP op]; cl = best["cl" SUBSEP op]
      ref = ""; agree = 1; missing = 0
      if ((op, "ironclad") in got) ref = got[op, "ironclad"]
      want = (ref != "") ? ref : got[op, "native"]
      for (i = 1; i <= n; i++) {
        if (L[i] == "ironclad" && ref == "") continue
        if (!((op, L[i]) in got)) { missing = 1; continue }
        if (got[op, L[i]] != want) agree = 0
      }
      if (op in split_lane) agree = 0
      if (!agree || missing) { check = "DIFFERS:" lanelist[op] (op in split_lane ? ", calls differ in" split_lane[op] : ""); bad++ }
      else if (ref != "") check = "ok, = ironclad"
      else check = "ok, native = cl, no reference"
      x = (("native" SUBSEP op) in best && ("cl" SUBSEP op) in best && nat > 0) ? sprintf("%.1f", cl / nat) : "-"
      printf "%-16s %7d %9s %9s %6s %7s %9s  %s\n", op, size[op], cell("native" SUBSEP op, 1000), \
        cell("cl" SUBSEP op, 1000), x, ((("cl" SUBSEP op) in mb) ? sprintf("%.1f", mb["cl" SUBSEP op]) : "-"), \
        cell("ironclad" SUBSEP op, 1000), check
      if (!agree || missing) failed = failed " " op
    }
    print ""
    for (j = 1; j <= m; j++) { op = order[j]; printf "%-16s %s\n", op, got[op, "native"] }
    if (bad) printf "%d ops whose answers differ or are missing:%s\n", bad, failed
    else print "every call of every lane printed the same answer for its op"
    exit bad > 0
  }' "${files[@]}" | tee "$OUT/results.txt"
