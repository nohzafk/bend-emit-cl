#!/bin/sh
set -e
cd "$(dirname "$0")"
[ -f vendor/bend/bend2/bend.ts ] || { echo "vendor/bend is not checked out: git submodule update --init"; exit 1; }
[ -d node_modules ] || { echo "node_modules is absent: bun install"; exit 1; }

SBCL=$(./tools/check-sbcl.sh)
export SBCL

# JOBS: how many of the parts below run at once, each about one core busy (a bun process
# that runs one SBCL or bend at a time). Default: half the cores, at most 6, as
# test/variants.ts takes; JOBS=1 runs them one after another.
if [ -z "$JOBS" ]; then
  ncpu=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
  JOBS=$((ncpu / 2))
  [ "$JOBS" -le 6 ] || JOBS=6
  [ "$JOBS" -ge 1 ] || JOBS=1
fi
case $JOBS in
  '' | *[!0-9]* | 0) echo "JOBS must be a positive whole number, not '$JOBS'"; exit 1 ;;
esac

echo "==> style"
bun tools/check-style.ts

echo "==> typecheck"
bun tools/typecheck.ts

# bend's native build is the reference: without bend the comparison has not run, which fails, unless
# SKIP_CONFORMANCE=1 asks to skip it; the last line then says so.
if [ "$SKIP_CONFORMANCE" = 1 ] || ! { [ -n "$BEND" ] || [ -x "$BEND_TOOLCHAINS/bend-$(cat BEND_VERSION)/bin/bend" ] || command -v bend >/dev/null 2>&1; }; then
  echo "==> unit & SBCL compilation/runtime tests"
  # ./test only: vendor/bend holds Bend's own tests
  bun test/unit.ts
  echo "==> conformance tests (Bend vs SBCL)"
  if [ "$SKIP_CONFORMANCE" = 1 ]; then
    echo "SKIP_CONFORMANCE=1: conformance not run"
    echo "==> checks passed; conformance NOT RUN"
    exit 0
  fi
  echo "bend not found: set BEND or install bend $(cat BEND_VERSION); SKIP_CONFORMANCE=1 skips the comparison"
  exit 1
fi

# The unit tests and the fixtures run as one pool of JOBS at a time, in the order of this
# list; each one's output is held in its own file and printed whole, in this order, as soon
# as it and those before it are done. The conformance runs share test/fixtures: each writes
# its bend driver there under a name of its own.
FIXTURES="basic carried_user strings cursor cursor_cap cursor_suffix cursor_refused cursor_capture cursor_default cursor_literal cursor_pass2_literal cursor_spans symbols module_user nested_pairs frames cells cells_dep rebuild pairs pick loops lazy higher_order pair_slots f32 build fwd eager arena pipe reuse rebuild_type records lits tables tails sink sums bounded merge rounds report report_unsafe report_nomaker report_passes"
# Fixtures intentionally excluded from conformance (checked by dedicated unit tests instead):
# boundary (boundary-native.test.ts), carried (imported by carried_user), counts/paths/sizes (describe-*.test.ts; contain diverging @unsafe defs), tables-user (an importOnly image module of tables.test.ts), thunk_share (concurrency.test.ts).
NON_CONFORM_FIXTURES="boundary carried counts paths sizes tables-user thunk_share"
all=$(mktemp)
one=$(mktemp)
out=$(mktemp -d)
printer=
trap '[ -z "$printer" ] || kill "$printer" 2>/dev/null; rm -rf "$all" "$one" "$out"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# one part: its stdout, its stderr, then its exit code (the file that marks it done);
# the unit tests are those of ./test only: vendor/bend holds Bend's own tests
part='d=$1; p=$2
if [ "$p" = unit ]; then
  bun test/unit.ts
elif [ "$p" = arena ]; then
  bun test/conformance.ts "test/fixtures/$p.bend" --arena --cases 15 --seed 1
else
  bun test/conformance.ts "test/fixtures/$p.bend" --cases 15 --seed 1
fi > "$d/$p.out" 2> "$d/$p.err"
echo $? > "$d/$p.rc.tmp"
mv "$d/$p.rc.tmp" "$d/$p.rc"'

# prints the parts in order; writes the number that failed to $out/failed
{
  failed=0
  for p in unit $FIXTURES; do
    while [ ! -f "$out/$p.rc" ]; do
      # the pool ended and this part never finished: killed
      if [ -f "$out/pool-done" ] && [ ! -f "$out/$p.rc" ]; then echo 1 > "$out/$p.rc"; break; fi
      sleep 1
    done
    if [ "$p" = unit ]; then
      echo "==> unit & SBCL compilation/runtime tests"
    else
      [ "$p" != "${FIXTURES%% *}" ] || echo "==> conformance tests (Bend vs SBCL)"
      cat "$out/$p.out" >> "$all"
    fi
    cat "$out/$p.out" 2>/dev/null || true
    cat "$out/$p.err" >&2 2>/dev/null || true
    rc=$(cat "$out/$p.rc")
    if [ "$rc" != 0 ]; then
      failed=$((failed + 1))
      if [ "$p" = unit ]; then echo "FAILED: unit tests (exit $rc)"; else echo "FAILED: fixture $p (exit $rc)"; fi
    fi
  done
  echo "$failed" > "$out/failed"
} &
printer=$!
# nested_pairs and pairs, then the unit tests (under 45 seconds), start first; the rest
# fill the cores beside them
# shellcheck disable=SC2086
printf '%s\n' nested_pairs pairs unit $FIXTURES | awk '!seen[$0]++' | xargs -P "$JOBS" -n 1 sh -c "$part" sh "$out" || true
touch "$out/pool-done"
wait "$printer" || true
printer=
failed=$(cat "$out/failed" 2>/dev/null || echo 1)
[ "$failed" = 0 ] || { echo "==> $failed of the unit tests and fixtures failed"; exit 1; }

echo "==> generated variants, the fixed set (test/variants.ts --fixed)"
# a few variants of each program template, each run as a fixture is; ./variants.sh runs many
rc=0
bun test/variants.ts --fixed --cases 15 --jobs "$JOBS" > "$one" || rc=$?
cat "$one"
cat "$one" >> "$all"
[ "$rc" = 0 ] || exit 1

echo "==> conformance summary"
grep '^summary ' "$all"
# Parse each summary line cleanly: separate the skipped-reason parenthetical from case counts,
# and keep "not run" separate from "not a character".
awk '/^summary /{
  sub(/^summary [^:]*: /, "")
  if (match($0, /; [0-9]+ cases, /)) {
    left = substr($0, 1, RSTART - 1)
    right = substr($0, RSTART + 2)
    sub(/ \(.*$/, "", left)
    n1 = split(left, a, ", ")
    for (i = 1; i <= n1; i++) if (match(a[i], /^[0-9]+ /)) c[substr(a[i], RLENGTH + 1)] += substr(a[i], 1, RLENGTH - 1)
    n2 = split(right, b, ", ")
    for (i = 1; i <= n2; i++) if (match(b[i], /^[0-9]+ /)) c[substr(b[i], RLENGTH + 1)] += substr(b[i], 1, RLENGTH - 1)
  }
}
END{printf "total: %d functions, %d compared, %d skipped; %d cases, %d equal, %d differ, %d not run, %d at a limit, %d not a character\n", c["functions"], c["compared"], c["skipped"], c["cases"], c["equal"], c["differ"], c["not run"], c["limit"], c["not a character"]}' "$all"
# time that compared nothing: every run and every Lisp call that ended at its limit, longest first
awk '/^WAITED /{s+=$2; n++} END{printf "waited: %d s in %d runs that ended at their limit\n", s, n}' "$all"
grep '^WAITED ' "$all" | sort -k2,2 -rn | head -20 || true

echo "==> all checks passed"
