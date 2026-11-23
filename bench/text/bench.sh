#!/usr/bin/env bash
# Speed of bend-kit's text packages in native Bend and emitted Common Lisp.
#   bench/text/bench.sh [--reps N] [--arena] [PACKAGE...]
# With no PACKAGE, every package: each directory here that has an ops.txt.
# --arena emits the Common Lisp lane with the emitter's --arena.
# KIT           a bend-kit checkout whose packages are measured, in place of the
#               BendHub packages at the versions each core.bend imports
# BEND          bend binary (default: the one BEND_VERSION names under
#               $BEND_TOOLCHAINS, else bend on PATH)
# BEND_EMIT_CL  bend-emit-cl checkout (default: the one this directory is in)
set -euo pipefail
trap 'exit 2' ERR
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT=$HERE/bench-out
export BEND_NO_TELEMETRY=1
pinned=$BEND_TOOLCHAINS/bend-$(cat "$ROOT/BEND_VERSION" 2>/dev/null)/bin/bend
if [ -n "${BEND:-}" ]; then bend=$BEND; elif [ -x "$pinned" ]; then bend=$pinned; else bend=bend; fi

fail() { echo "$*" >&2; exit 2; }
reps=7 only=() mode=heap arena=()
while [ $# -gt 0 ]; do
  case $1 in
    --reps) [ $# -ge 2 ] || fail "--reps needs a positive integer"; reps=$2; shift 2 ;;
    --arena) mode=arena; arena=(--arena); shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    -*) fail "unknown argument $1" ;;
    *) only+=("$1"); shift ;;
  esac
done
[[ $reps =~ ^[1-9][0-9]*$ ]] || fail "--reps needs a positive integer"

kit=${KIT:-}
emit=${BEND_EMIT_CL:-$ROOT}
[ -f "$emit/src/emit-cl.ts" ] || fail "no $emit/src/emit-cl.ts: set BEND_EMIT_CL to a bend-emit-cl checkout"
emit=$(cd "$emit" && pwd)
case $bend in
  */*) bend=$(cd "$(dirname "$bend")" && pwd)/$(basename "$bend") ;;
esac
mkdir -p "$OUT"
. "$HERE/../cores.sh"
cores_open "$OUT/cores.tsv"

echo "lane native: $("$bend" version)" >&2
echo "lane cl: $emit, $(sbcl --version), $mode" >&2
if [ ${#only[@]} -gt 0 ]; then
  ops_files=()
  for name in "${only[@]}"; do
    [ -f "$HERE/$name/ops.txt" ] || fail "no package $name under $HERE"
    ops_files+=("$HERE/$name/ops.txt")
  done
else
  ops_files=("$HERE"/*/ops.txt)
fi
for ops in "${ops_files[@]}"; do
  [ -f "$ops" ] || fail "no packages found under $HERE"
  dir=$(dirname "$ops")
  name=$(basename "$dir")
  work=$OUT/$name
  rm -rf "$work"
  mkdir -p "$work/src" "$work/cl" "$work/res"
  if [ -n "$kit" ]; then
    # The checkout's files take the place of the package: the imports name them.
    [ -f "$kit/$name/$name.bend" ] || fail "no $kit/$name/$name.bend: KIT is not a bend-kit checkout"
    cp "$kit/$name/"*.bend "$work/src/"
    for f in core.bend bench.bend; do
      sed "s|^import bend-kit-$name@[0-9.]*/|import ./|" "$dir/$f" > "$work/src/$f"
    done
    version="$kit/$name $(cat "$kit/$name/VERSION")"
  else
    cp "$dir/core.bend" "$dir/bench.bend" "$work/src/"
    version="$(sed -n "s|^import \(bend-kit-$name@[0-9.]*\)/.*|\1|p" "$dir/core.bend") of BendHub"
  fi
  python3 "$dir/input.py" "$work/input"
  [ -f "$work/input" ] || fail "no generated input for $name"
  echo "$name: $version, $reps calls per op" >&2

  # One native program an op, with a main that starts that op and nothing else:
  # the code bend makes for an op changes with what else the program can reach,
  # and a native call is slower the more its process holds.
  : > "$work/res/native.tsv"
  while read -r op || [ -n "$op" ]; do
    printf 'import Base\nimport ./bench.bend as B\n\ndef main() -> IO(Unit):\n  B.start(~B.op.%s)\n' "$op" \
      > "$work/src/main.bend"
    rm -f "$work/bench"
    (cd "$work/src" && "$bend" main.bend -o "$work/bench")
    [ -x "$work/bench" ] || fail "$name native $op: no executable produced"
    timed native "$work/bench" "$reps" "$work/input" < /dev/null >> "$work/res/native.tsv"
  done < "$ops"

  (cd "$work/src" && bun "$emit/src/emit-cl.ts" core.bend "$work/cl" --package "bend.text-$name" ${arena[@]+"${arena[@]}"}) \
    > "$work/emit.log" 2>&1 || { cat "$work/emit.log" >&2; fail "$name cl: emit failed"; }
  (cd "$work/cl" && sbcl --non-interactive --eval '(compile-file "core.lisp")') \
    > "$work/compile.log" 2>&1 || { cat "$work/compile.log" >&2; fail "$name cl: compile failed"; }
  if [ ! -f "$work/cl/core.fasl" ] || grep -aq 'caught ERROR' "$work/compile.log"; then
    fail "$name cl: compile failed, see $work/compile.log"
  fi
  : > "$work/res/cl.tsv"
  while read -r op || [ -n "$op" ]; do
    timed cl sbcl --dynamic-space-size 4096 --script "$HERE/bench.lisp" "$work/cl/core.fasl" \
      "$dir/bench.lisp" "$reps" "$work/input" "$op" < /dev/null >> "$work/res/cl.tsv"
  done < "$ops"
done

status=0
python3 "$HERE/report.py" "$OUT" "$reps" "$mode" "${ops_files[@]}" > "$OUT/results.txt" || status=$?
cores_report >> "$OUT/results.txt"
cat "$OUT/results.txt"
case $status in 0|1) exit "$status" ;; *) exit 2 ;; esac
