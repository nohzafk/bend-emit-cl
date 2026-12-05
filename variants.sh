#!/bin/sh
# Compare generated program variants (test/templates.ts) against bend. A failing
# variant is shrunk by its settings and recorded in test/repros/.
#   ./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames,cursor,sums,bounded] [--jobs J] [--cases C] [--keep]
# Without --seed, a random seed; the first line names the seed used. --count: variants per
# template (25). Exit 1 if any variant failed. See test/variants.ts.
set -e
cd "$(dirname "$0")"
sh tools/fetch-bend.sh
SBCL=$(./tools/check-sbcl.sh)
export SBCL
exec bun test/variants.ts "$@"
