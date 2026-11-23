#!/usr/bin/env bash
# Speed of bend-kit's regex in four lanes: native Bend, Bend's JS build under
# bun, the Common Lisp bend-emit-cl emits under SBCL, and cl-ppcre. See README.md.
#
#   bench/regex/bench.sh [--reps N] [--case-reps N] [--short N] [--medium N] [SEED]
#
# REGEX_SRC     a directory whose regex.bend and fold.bend are used, in place of
#               the BendHub package at the version rx.bend imports
# BEND          the bend binary (default: as run.sh)
# BEND_EMIT_CL  a bend-emit-cl checkout (default: the one this directory is in)
# CL_LIBS       a .qlot directory holding cl-ppcre
#               (default: bench/.qlot, which `qlot install` in bench/ fills)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT=$HERE/bench-out
export BEND_NO_TELEMETRY=1
pinned=$BEND_TOOLCHAINS/bend-$(cat "$ROOT/BEND_VERSION" 2>/dev/null)/bin/bend
if [ -n "${BEND:-}" ]; then bend=$BEND; elif [ -x "$pinned" ]; then bend=$pinned; else bend=bend; fi

seed=1 reps=5 creps=3 short=20000 medium=5000
while [ $# -gt 0 ]; do
  case $1 in
    --reps) reps=$2; shift 2 ;;
    --case-reps) creps=$2; shift 2 ;;
    --short) short=$2; shift 2 ;;
    --medium) medium=$2; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) seed=$1; shift ;;
  esac
done
src=${REGEX_SRC:-}
emit=${BEND_EMIT_CL:-$ROOT}
libs=${CL_LIBS:-$ROOT/bench/.qlot}
if [ -n "$src" ]; then
  for f in regex.bend fold.bend; do
    [ -f "$src/$f" ] || { echo "no $src/$f: REGEX_SRC is not a bend-kit regex directory" >&2; exit 2; }
  done
fi
[ -f "$emit/src/cli.js" ] || { echo "no $emit/src/cli.js: BEND_EMIT_CL is not a bend-emit-cl checkout" >&2; exit 2; }

# Everything but cl-ppcre's compiled files is rebuilt on each run.
mkdir -p "$OUT"
find "$OUT" -mindepth 1 -maxdepth 1 ! -name fasl -exec rm -rf {} +
mkdir -p "$OUT/src" "$OUT/in" "$OUT/short" "$OUT/medium" "$OUT/res"

echo "generate: seed $seed, texts, $short short and $medium medium cases"
(cd "$HERE/gen" && go run ./benchtext -seed "$seed" "$OUT/in" \
  && go run . -seed "$seed" -short "$short" -medium 0 -long 0 "$OUT/short" \
  && go run . -seed "$seed" -short 0 -medium "$medium" -long 0 "$OUT/medium")
cp "$HERE/rx.bend" "$HERE/bench.bend" "$OUT/src/"
if [ -n "$src" ]; then
  # The directory's files take the place of the package: the import names them.
  cp "$src/regex.bend" "$src/fold.bend" "$OUT/src/"
  sed 's|^import bend-kit-regex@[0-9.]*/regex\.bend|import ./regex.bend|' "$HERE/rx.bend" > "$OUT/src/rx.bend"
  echo "regex: $src"
else
  echo "regex: $(sed -n 's|^import \(bend-kit-regex@[0-9.]*\)/.*|\1|p' "$HERE/rx.bend") of BendHub"
fi

# The rows: pattern TAB input. Each runs as find on a String (scan), find on
# Bytes (scanb) and is_match on a String (hit).
cat > "$OUT/patterns.tsv" <<'EOF'
zqxjv_nomatch	text
(?i)zqxjv_NOMATCH	text
fold_unitx|zq9q|qqq7	text
(?i)fold_unitx|zq9q|qqq7	text
\bfoo\d+bar\b	text
[A-Z]{3}\d{5}[a-z]{4}	text
(?i)\w+@\w+\.zz	text
\p{Lu}{4}\d{4}	text
"tool_use_id":"toolu_[0-9]{3}x	text
(a*)*b	a100k
^(\w+\s?)*$	a26
zqxjv_nomatch	sparse
EOF
# spec.tsv, one row per timing, as bench.lisp reads it; label.tsv, its label.
: > "$OUT/spec.tsv"; : > "$OUT/label.tsv"
while IFS=$'\t' read -r pat input; do
  for kind in scan scanb hit; do
    printf 'one\t%s\t%s\t%s\t%s\n' "$kind" "$reps" "$OUT/in/$input.txt" "$pat" >> "$OUT/spec.tsv"
    printf '%s\t%s\t%s\n' "$pat" "$input" "$kind" >> "$OUT/label.tsv"
  done
done < "$OUT/patterns.tsv"
# cl-ppcre runs the short cases only: on some medium ones it backtracks for
# longer than the whole run should take.
for set in short medium; do
  for calls in str all; do
    printf 'cases\t%s\t%s\t%s\t%s\n' "$calls" "$creps" "$OUT/$set/cases.tsv" \
      "$([ "$set" = short ] && echo ppcre || echo -)" >> "$OUT/spec.tsv"
    printf '%s cases\t%s\t%s\n' "$(grep -c '' "$OUT/$set/cases.tsv")" "$set" "$calls" >> "$OUT/label.tsv"
  done
done

# bend_lane NAME CMD...: run each spec row through a bench.bend build, keep
# the best "ms" and the last "result" of each.
bend_lane() {
  local name=$1; shift
  local cmd=("$@") args res=$OUT/res/$name.tsv log=$OUT/res/$name.log
  : > "$res"
  while IFS=$'\t' read -r mode a b c d; do
    if [ "$mode" = one ]; then args=(one "$a" "$d" "$c" "$b"); else args=(cases "$a" "$c" "$b"); fi
    if timed "$name" "${cmd[@]}" "${args[@]}" < /dev/null > "$log" 2>&1; then
      awk '/^result /{r=substr($0,8)} /^ms /{if(b==""||$2+0<b+0)b=$2} END{printf "%s\t%s\n", b, r}' "$log" >> "$res"
    else
      echo "lane $name: failed on: ${args[*]}" >&2; tail -3 "$log" >&2
      printf 'fail\t?\n' >> "$res"
    fi
  done < "$OUT/spec.tsv"
}

lanes="native js cl ppcre"
. "$HERE/../cores.sh"
cores_open "$OUT/cores.tsv"
echo "lane native: $("$bend" version), build"
(cd "$OUT/src" && "$bend" bench.bend -o "$OUT/bench")
echo "lane native: run"
bend_lane native "$OUT/bench"

echo "lane js: build, bun $(bun --version)"
(cd "$OUT/src" && "$bend" bench.bend -o "$OUT/bench.js")
echo "lane js: run"
bend_lane js bun "$OUT/bench.js"

echo "lane cl: emit with $emit, compile, sbcl $(sbcl --version | cut -d' ' -f2)"
(cd "$OUT/src" && bun "$emit/src/cli.js" rx.bend "$OUT/cl" --package bend.rx > "$OUT/emit.log" 2>&1) \
  || { tail -20 "$OUT/emit.log"; exit 2; }
sbcl --dynamic-space-size 6000 --non-interactive --eval "(compile-file \"$OUT/cl/rx.lisp\")" > "$OUT/compile.log" 2>&1 || true
if [ ! -f "$OUT/cl/rx.fasl" ] || grep -a -q 'caught ERROR' "$OUT/compile.log"; then
  grep -a -A8 'caught ERROR' "$OUT/compile.log" | tail -40
  echo "lane cl: compile failed, see $OUT/compile.log" >&2; exit 2
fi
echo "lane cl: run"
timed cl sbcl --dynamic-space-size 4096 --control-stack-size 64MB --script "$HERE/bench.lisp" bend "$OUT/cl/rx.fasl" \
  "$OUT/spec.tsv" > "$OUT/res/cl.tsv"

if ls -d "$libs"/dists/*/software/cl-ppcre* > /dev/null 2>&1; then
  echo "lane ppcre: $(basename "$(ls -d "$libs"/dists/*/software/cl-ppcre* | head -1)"), run"
  timed ppcre sbcl --dynamic-space-size 4096 --control-stack-size 64MB --script "$HERE/bench.lisp" ppcre "$libs/" \
    "$OUT/fasl/" "$OUT/spec.tsv" > "$OUT/res/ppcre.tsv"
else
  echo "lane ppcre: skipped (no cl-ppcre under $libs: run qlot install in $ROOT/bench, or set CL_LIBS)"
  lanes="native js cl"
fi

# The table: best ms of each lane, then which lanes' answers differ from native's.
echo
echo "best of $reps runs (cases: of $creps), ms; seed $seed"
files=()
for l in $lanes; do files+=("$OUT/res/$l.tsv"); done
paste "$OUT/label.tsv" "${files[@]}" | awk -F'\t' -v lanes="$lanes" '
  BEGIN { n = split(lanes, L, " ")
          printf "%-32s %-6s %-5s", "pattern", "input", "call"
          for (i = 1; i <= n; i++) printf " %9s", L[i]
          printf "  %s\n", "answers" }
  { printf "%-32s %-6s %-5s", $1, $2, $3
    note = ""
    for (i = 1; i <= n; i++) {
      t = $(2 + 2 * i); r = $(3 + 2 * i)
      printf " %9s", t
      if (i == 1 || r == "-") continue
      if (L[i] == "ppcre" && $1 ~ /cases$/) continue
      if (r != $5) {
        why = (L[i] == "ppcre" && $1 ~ /\\p/) ? " (no cl-unicode)" : ""
        note = note (note == "" ? "" : ", ") L[i] " differs" why
        if (why == "") bad++
      }
    }
    printf "  %s\n", (note == "" ? "agree" : note)
    print $0 > "'"$OUT"'/results.tsv" }
  END { if (n < 4) print "ppcre: skipped"
        printf "%d unexpected disagreements; cases: str = find and is_match on a String, all = also on Bytes (ppcre: str only, its answers not compared)\n", bad }'
cores_report
