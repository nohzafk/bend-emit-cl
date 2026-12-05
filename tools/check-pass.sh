#!/bin/sh
# The check of one edit to a pass: the pass's unit tests, then its fixtures against Bend.
#   tools/check-pass.sh <pass> [<fixture> ...]      tools/check-pass.sh inline higher_order
# <pass> names test/pass-<pass>.test.ts (or test/<pass>.test.ts). A fixture names
# test/fixtures/<fixture>.bend; with none given it is <pass>. A pass with no test file
# or no fixture is an error, not a pass.
# The whole check has one limit, LIMIT seconds (30): at the limit it stops, says so, and
# exits 124. It is not ./test.sh: AGENTS.md says which checks a change needs before it is done.
set -eu
cd "$(dirname "$0")/.."
[ $# -ge 1 ] || { echo "usage: tools/check-pass.sh <pass> [<fixture> ...]" >&2; exit 2; }
pass=$1
shift
[ $# -gt 0 ] || set -- "$pass"
if [ -f "test/pass-$pass.test.ts" ]; then
  test_file="./test/pass-$pass.test.ts"
elif [ -f "test/$pass.test.ts" ]; then
  test_file="./test/$pass.test.ts"
else
  echo "no test/pass-$pass.test.ts or test/$pass.test.ts" >&2
  exit 2
fi
for f; do
  [ -f "test/fixtures/$f.bend" ] || { echo "no test/fixtures/$f.bend: name the fixtures that reach this pass" >&2; exit 2; }
done
command -v timeout > /dev/null || { echo "timeout (GNU coreutils) is not on PATH" >&2; exit 2; }
LIMIT=${LIMIT:-30}
code=0
timeout -k 2 "$LIMIT" sh -ec '
  bun test "$0"
  for f; do bun test/conformance.ts "test/fixtures/$f.bend" --cases 15 --seed 1 --no-record; done
' "$test_file" "$@" || code=$?
case $code in
  124 | 137) echo "check-pass: stopped at its limit of $LIMIT s; what had not finished is not checked" >&2; exit 124 ;;
esac
exit "$code"
