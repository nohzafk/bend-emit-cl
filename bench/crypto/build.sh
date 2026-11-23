# Shared operation selection and emitted-Lisp build for bench.sh and census.sh.
# Each op and the bytes of its message. Byte i of every message is i mod 251.
all_ops="sha256 sha256.packed sha512 sha3_256 blake2b blake2s blake3"
all_ops="$all_ops chacha20 poly1305 chacha20poly1305 aes256 aes256gcm hmac_sha256"

size=1048576

fail() { echo "$*" >&2; exit 2; }

select_ops() {
  local op name
  ops=""
  for op in "$@"; do
    for name in $all_ops; do
      [ "$op" != "$name" ] || break
    done
    [ "$op" = "$name" ] || fail "no op $op; valid ops: $all_ops"
    case " $ops " in
      *" $op "*) ;;
      *) ops="${ops:+$ops }$op" ;;
    esac
  done
  ops=${ops:-$all_ops}
}

setup_build() {
  collections=${COLLECTIONS:-}
  emit=${BEND_EMIT_CL:-$ROOT}
  if [ -n "$collections" ] && [ ! -f "$collections/src/crypto/sha/sha256.bend" ]; then
    fail "no $collections/src/crypto/sha/sha256.bend: COLLECTIONS is not a copy of bend-collections"
  fi
  [ -f "$emit/src/cli.js" ] || fail "no $emit/src/cli.js: BEND_EMIT_CL is not a bend-emit-cl checkout"
  emit=$(cd "$emit" && pwd)
}

stage_core() {
  mkdir -p "$OUT/src"
  cp "$HERE/cx.bend" "$OUT/src/"
  if [ -n "$collections" ]; then
    # The copy's sources take the place of the package: the imports name them.
    mkdir -p "$OUT/src/collections"
    cp -R "$collections/src" "$OUT/src/collections/"
    sed 's|^import bend-collections@[0-9.]*/|import ./collections/|' "$HERE/cx.bend" > "$OUT/src/cx.bend"
  fi
}

build_core() {
  (cd "$OUT/src" && bun "$emit/src/cli.js" cx.bend "$OUT/cl" --package bend.cx > "$OUT/emit.log" 2>&1) \
    || { tail -20 "$OUT/emit.log" >&2; fail "lane cl: emit failed"; }
  (cd "$OUT/cl" && sbcl --non-interactive --eval '(compile-file "cx.lisp")') > "$OUT/compile.log" 2>&1 || true
  if [ ! -f "$OUT/cl/cx.fasl" ] || grep -a -q 'caught ERROR' "$OUT/compile.log"; then
    tail -40 "$OUT/compile.log" >&2
    fail "lane cl: compile failed, see $OUT/compile.log"
  fi
}
