#!/bin/sh
# Random falsifier for LAWS.bend, run through the emitted code.
# ./falsify.sh [core.bend]   (default galaxy.bend; pass a mutant copy to test it)
# Bend's checker cannot evaluate F32, so the laws are falsified on the emitted
# Lisp instead: random particles and pushes, with NaN, infinities, huge and
# boundary values mixed in, checked against the laws' own predicates.
set -e
here=$(cd "$(dirname "$0")" && pwd)
core=$(cd "$(dirname "${1:-$here/galaxy.bend}")" && pwd)/$(basename "${1:-galaxy.bend}")
work=$(mktemp -d /tmp/galaxy-falsify.XXXXXX)
emit="bun $here/../../src/cli.js"
cp "$core" "$work/galaxy.bend"
# LAWS.bend minus its law blocks: the predicates, emitted on their own.
awk '/^law /{skip=1} /^$/{skip=0} !skip' "$here/LAWS.bend" > "$work/spec.bend"
(cd "$work" && $emit galaxy.bend core >/dev/null && $emit spec.bend spec >/dev/null)
sbcl --script "$here/falsify.lisp" "$work" "${N:-200000}"
