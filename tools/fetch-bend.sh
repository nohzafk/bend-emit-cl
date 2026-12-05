#!/bin/sh
# Puts the files of Bend's source that BEND_SOURCE names into vendor/bend/<path>, each at the
# manifest's commit and with the manifest's sha256.
#   tools/fetch-bend.sh                 download each file that is missing or differs; when every file is right, change nothing
#   tools/fetch-bend.sh --update <tag>  resolve <tag> in Bend's repository, rewrite BEND_SOURCE (commit, every sha256) and BEND_VERSION, then fetch
# A file comes from raw.githubusercontent.com at the commit, straight into this checkout's
# vendor/bend/ (gitignored); nothing is kept anywhere else. A file whose sha256 is not the
# manifest's is refused, by name. Every write is a temporary file renamed into place.
set -e
cd "$(dirname "$0")/.."
MANIFEST=BEND_SOURCE
tmp=
trap 'rm -f "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

sha() {
  if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

field() {
  sed -n "s/^$1 //p" "$MANIFEST"
}

# download <commit> <path in Bend's repository>: into a temporary file beside vendor/bend/<path>, named in $tmp
download() {
  mkdir -p "$(dirname "vendor/bend/$2")"
  tmp=vendor/bend/$2.tmp.$$
  curl -fsSL --retry 2 -o "$tmp" "$raw/$1/$2" || { echo "fetch-bend: could not download $2 from $raw/$1/$2" >&2; exit 1; }
}

repo=$(field repo)
[ -n "$repo" ] || { echo "fetch-bend: $MANIFEST names no repo" >&2; exit 1; }
raw=$(echo "$repo" | sed 's|^https://github.com/|https://raw.githubusercontent.com/|; s|\.git$||')

if [ "$1" = --update ]; then
  tag=$2
  [ -n "$tag" ] || { echo "usage: tools/fetch-bend.sh --update <tag>" >&2; exit 1; }
  # an annotated tag is peeled to its commit (the ^{} line); a lightweight tag names it directly
  refs=$(git ls-remote "$repo" "refs/tags/$tag" "refs/tags/$tag^{}")
  commit=$(echo "$refs" | awk '$2 ~ /\^\{\}$/ {print $1}')
  [ -n "$commit" ] || commit=$(echo "$refs" | awk 'NR == 1 {print $1}')
  [ -n "$commit" ] || { echo "fetch-bend: $repo has no tag $tag" >&2; exit 1; }
  new=$MANIFEST.tmp.$$
  {
    sed -n '/^#/p' "$MANIFEST"
    echo "repo $repo"
    echo "tag $tag"
    echo "commit $commit"
    while read -r kind p _; do
      [ "$kind" = file ] || continue
      download "$commit" "$p"
      echo "file $p $(sha "$tmp")"
      mv "$tmp" "vendor/bend/$p"
      tmp=
    done < "$MANIFEST"
  } > "$new"
  mv "$new" "$MANIFEST"
  echo "${tag#v}" > BEND_VERSION.tmp.$$
  mv BEND_VERSION.tmp.$$ BEND_VERSION
  echo "fetch-bend: $MANIFEST is now $tag ($commit); BEND_VERSION is ${tag#v}"
elif [ -n "$1" ]; then
  echo "usage: tools/fetch-bend.sh [--update <tag>]" >&2
  exit 1
fi

commit=$(field commit)
[ -n "$commit" ] || { echo "fetch-bend: $MANIFEST names no commit" >&2; exit 1; }
while read -r kind p want; do
  [ "$kind" = file ] || continue
  if [ -f "vendor/bend/$p" ] && [ "$(sha "vendor/bend/$p")" = "$want" ]; then continue; fi
  download "$commit" "$p"
  got=$(sha "$tmp")
  [ "$got" = "$want" ] || { echo "fetch-bend: $p at $commit has sha256 $got, but $MANIFEST says $want" >&2; exit 1; }
  mv "$tmp" "vendor/bend/$p"
  tmp=
  echo "fetch-bend: $p at $commit"
done < "$MANIFEST"
