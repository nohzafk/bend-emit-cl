#!/usr/bin/env bash
# Differential test of bend-kit's regex against Go's regexp. See README.md.
#
#   bench/regex/run.sh [--short N] [--medium N] [--long N] [--no-cl] [SEED]
#
# REGEX_SRC     a directory whose regex.bend and fold.bend are used, in place of
#               the BendHub package at the version rx.bend imports
# BEND          the bend binary, 2.0.40 or later (default: the toolchain of the
#               version in BEND_VERSION, else bend on PATH)
# BEND_EMIT_CL  a bend-emit-cl checkout for the Common Lisp lane (default: the one
#               this directory is in); --no-cl leaves the lane out
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT=$HERE/out
export BEND_NO_TELEMETRY=1
pinned=$BEND_TOOLCHAINS/bend-$(cat "$ROOT/BEND_VERSION" 2>/dev/null)/bin/bend
if [ -n "${BEND:-}" ]; then bend=$BEND; elif [ -x "$pinned" ]; then bend=$pinned; else bend=bend; fi

seed=1 short=20000 medium=20000 long=3000 cl=1
while [ $# -gt 0 ]; do
  case $1 in
    --short) short=$2; shift 2 ;;
    --medium) medium=$2; shift 2 ;;
    --long) long=$2; shift 2 ;;
    --no-cl) cl=; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) seed=$1; shift ;;
  esac
done
src=${REGEX_SRC:-}
emit=
[ -n "$cl" ] && emit=${BEND_EMIT_CL:-$ROOT}
if [ -n "$src" ]; then
  for f in regex.bend fold.bend; do
    [ -f "$src/$f" ] || { echo "no $src/$f: REGEX_SRC is not a bend-kit regex directory" >&2; exit 2; }
  done
fi

rm -rf "$OUT" && mkdir -p "$OUT/src"
echo "generate: seed $seed, $short short, $medium medium, $long long (go: $(go env GOVERSION))"
(cd "$HERE/gen" && go run . -seed "$seed" -short "$short" -medium "$medium" -long "$long" "$OUT")
cp "$HERE/rx.bend" "$HERE/main.bend" "$OUT/src/"
if [ -n "$src" ]; then
  # The directory's files take the place of the package: the import names them.
  cp "$src/regex.bend" "$src/fold.bend" "$OUT/src/"
  sed 's|^import bend-kit-regex@[0-9.]*/regex\.bend|import ./regex.bend|' "$HERE/rx.bend" > "$OUT/src/rx.bend"
  echo "regex: $src"
else
  echo "regex: $(sed -n 's|^import \(bend-kit-regex@[0-9.]*\)/.*|\1|p' "$HERE/rx.bend") of BendHub"
fi

# compare LANE GOT: count and show mismatches against Go; 1 when there is one.
compare() {
  paste "$OUT/cases.tsv" "$OUT/want.tsv" "$2" | awk -F'\t' -v lane="$1" -v s="$short" -v m="$medium" '
    function kind(i) { return i <= s ? "short" : i <= s + m ? "medium" : "long" }
    function cut(t) { return length(t) <= 300 ? t : substr(t, 1, 300) "... (" length(t) " chars)" }
    { if ($3 != $7 || $4 != $8 || $5 != $9 || $6 != $10) {
        n++
        if (n <= 3) {
          printf "mismatch: case %d (%s), line %d of out/cases.tsv\n", NR, kind(NR), NR
          printf "  pattern: %s\n  text:    %s\n", $1, cut($2)
          printf "  go:      %s | %s | %s | %s\n", $3, $4, $5, $6
          printf "  bend:    %s | %s | %s | %s\n", $7, $8, $9, $10
        }
      } }
    END { printf "%s: %d cases, %d mismatches\n", lane, NR, n; exit n > 0 }'
}

status=0
echo "lane native: $("$bend" version), build"
(cd "$OUT/src" && "$bend" main.bend -o "$OUT/drv")
start=$(date +%s)
"$OUT/drv" < "$OUT/cases.tsv" > "$OUT/got-native.tsv"
echo "lane native: ran in $(( $(date +%s) - start )) s"
compare native "$OUT/got-native.tsv" || status=1

if [ -z "$emit" ]; then
  echo "lane cl: skipped (--no-cl)"
else
  [ -f "$emit/src/cli.js" ] || { echo "no $emit/src/cli.js: BEND_EMIT_CL is not a bend-emit-cl checkout" >&2; exit 2; }
  echo "lane cl: emit with $emit, compile"
  (cd "$OUT/src" && bun "$emit/src/cli.js" rx.bend "$OUT/cl" --package bend.rx > "$OUT/emit.log" 2>&1) \
    || { tail -20 "$OUT/emit.log"; exit 2; }
  sbcl --dynamic-space-size 6000 --non-interactive --eval "(compile-file \"$OUT/cl/rx.lisp\")" > "$OUT/compile.log" 2>&1 || true
  if [ ! -f "$OUT/cl/rx.fasl" ] || grep -a -q 'caught ERROR' "$OUT/compile.log"; then
    grep -a -A8 'caught ERROR' "$OUT/compile.log" | tail -40
    echo "lane cl: compile failed, see $OUT/compile.log" >&2; exit 2
  fi
  start=$(date +%s)
  sbcl --dynamic-space-size 4096 --control-stack-size 64MB --script "$HERE/drive.lisp" "$OUT/cl/rx.fasl" \
    < "$OUT/cases.tsv" > "$OUT/got-cl.tsv"
  echo "lane cl: ran in $(( $(date +%s) - start )) s"
  compare cl "$OUT/got-cl.tsv" || status=1
fi
exit $status
