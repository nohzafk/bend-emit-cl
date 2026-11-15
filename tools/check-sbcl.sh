#!/bin/sh
# Locate an SBCL executable via $SBCL, PATH, or the system nix store.
set -e
if [ -n "$SBCL" ] && [ -x "$SBCL" ]; then
  printf '%s\n' "$SBCL"
  exit 0
fi
if command -v sbcl >/dev/null 2>&1; then
  command -v sbcl
  exit 0
fi
for cand in /nix/store/*-sbcl-*/bin/sbcl; do
  if [ -x "$cand" ]; then
    printf '%s\n' "$cand"
    exit 0
  fi
done
echo "bend-emit-cl: sbcl not found (set SBCL or install SBCL on PATH)" >&2
exit 1
