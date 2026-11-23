# bend-collections' hashes, ciphers and MACs as bench.sh times them. For each
# op: the input it takes, built from a byte count; op.<name>, which calls the
# package's function and nothing else; and the check that turns the result
# into lowercase hex.
# The native lane calls these from bench.bend; the Common Lisp lane is this
# file emitted by bend-emit-cl.
import Base
import bend-collections@1.0.0.0/src/crypto/sha/sha256.bend as SHA256
import bend-collections@1.0.0.0/src/crypto/sha/packed/sha256.bend as SHA256Packed
import bend-collections@1.0.0.0/src/crypto/sha512/sha512.bend as SHA512
import bend-collections@1.0.0.0/src/crypto/sha3/sha3_256.bend as SHA3
import bend-collections@1.0.0.0/src/crypto/blake/blake2b/blake2b.bend as BLAKE2b
import bend-collections@1.0.0.0/src/crypto/blake/blake2s/blake2s.bend as BLAKE2s
import bend-collections@1.0.0.0/src/crypto/blake/blake3/blake3.bend as BLAKE3
import bend-collections@1.0.0.0/src/crypto/chacha/chacha20.bend as ChaCha20
import bend-collections@1.0.0.0/src/crypto/poly1305/poly1305.bend as Poly1305
import bend-collections@1.0.0.0/src/crypto/aead/chacha20poly1305.bend as ChaCha20Poly1305
import bend-collections@1.0.0.0/src/crypto/aes/aes.bend as AES
import bend-collections@1.0.0.0/src/crypto/aesgcm.bend as AESGCM
import bend-collections@1.0.0.0/src/crypto/mac.bend as MAC

# ---------------------------------------------------------------- input

# Byte i of every input is i mod 251.
def byte(+i: U32) -> U32:
  (i % 251 : U32)

def list.go(k: Nat, +i: U32, acc: List<&2, U32>) -> List<&2, U32>:
  match k:
    case 0n:
      acc
    case 1n+p:
      +j = (i - 1 : U32)
      list.go(p, j, byte(j) <> acc)

# The n bytes as a list of U32 values, each < 256.
def input.list(+n: U32) -> List<&2, U32>:
  list.go(U32.to_nat(n), n, Nil{})

# Byte i of the input, 0 past its end.
def at(+i: U32, +n: U32) -> U32:
  Bool.pick(U32, U32.is_lt(i, n), byte(i), 0)

def word.be(+i: U32, +n: U32) -> U32:
  U32.or(U32.or(U32.shln(at(i, n), 24n), U32.shln(at((i + 1 : U32), n), 16n)),
    U32.or(U32.shln(at((i + 2 : U32), n), 8n), at((i + 3 : U32), n)))

def word.le(+i: U32, +n: U32) -> U32:
  U32.or(U32.or(at(i, n), U32.shln(at((i + 1 : U32), n), 8n)),
    U32.or(U32.shln(at((i + 2 : U32), n), 16n), U32.shln(at((i + 3 : U32), n), 24n)))

def word(+big: Bool, +j: U32, +n: U32) -> U32:
  +i = (j * 4 : U32)
  Bool.pick(U32, big, word.be(i, n), word.le(i, n))

def fill(k: Nat, +j: U32, +n: U32, +big: Bool, a: Array<U32>) -> Array<U32>:
  match k:
    case 0n:
      a
    case 1n+p:
      fill(p, (j + 1 : U32), n, big, Array.set(U32, a, j, word(big, j, n)))

# The least d, up to k, with words <= cap * 2^d.
def depth(k: Nat, +words: U32, +cap: U32) -> Nat:
  match k:
    case 0n:
      0n
    case 1n+p:
      Bool.pick(Nat, U32.is_le(words, cap), 0n, 1n+depth(p, words, (cap * 2 : U32)))

# The n bytes packed four to a word, most significant byte first when big,
# in an array of 2^d words, and the byte count.
def input.words(+big: Bool, +n: U32) -> Array<U32> & Nat:
  +words = ((n + 3) / 4 : U32)
  (fill(U32.to_nat(words), 0, n, big, Array.new(U32, depth(31n, words, 1), 0)), U32.to_nat(n))

def input.be(+n: U32) -> Array<U32> & Nat:
  input.words(True{}, n)

def input.le(+n: U32) -> Array<U32> & Nat:
  input.words(False{}, n)

def count.go(k: Nat, +i: U32, acc: List<&2, U32>) -> List<&2, U32>:
  match k:
    case 0n:
      acc
    case 1n+p:
      +j = (i - 1 : U32)
      count.go(p, j, j <> acc)

# The n bytes 0, 1, ..., n - 1: byte i is i.
def counting(+n: U32) -> List<&2, U32>:
  count.go(U32.to_nat(n), n, Nil{})

# The inputs of the cipher and MAC ops: a 32-byte key, a 12-byte nonce and
# 13 bytes of associated data, byte i of each being i, and the n message
# bytes. An op takes what its algorithm needs.
type Args is Data:
  Args{key: List<&2, U32>, nonce: List<&2, U32>, aad: List<&2, U32>, msg: List<&2, U32>}

def input.args(+n: U32) -> Args:
  Args{counting(32), counting(12), counting(13), input.list(n)}

def block.go(k: Nat, +i: U32, acc: List<&2, U32>) -> List<&2, U32>:
  match k:
    case 0n:
      acc
    case 1n+p:
      +j = (i - 1 : U32)
      block.go(p, j, byte(j) <> acc)

# Bytes 16j to 16j + 15 of the message.
def block(+j: U32) -> List<&2, U32>:
  block.go(16n, ((j + 1) * 16 : U32), Nil{})

def blocks.go(k: Nat, +j: U32, acc: List<&2, List<&2, U32>>) -> List<&2, List<&2, U32>>:
  match k:
    case 0n:
      acc
    case 1n+p:
      +i = (j - 1 : U32)
      blocks.go(p, i, block(i) <> acc)

# The 32-byte key of input.args and the n message bytes as 16-byte blocks
# (n a multiple of 16).
type Blocks is Data:
  Blocks{key: List<&2, U32>, blocks: List<&2, List<&2, U32>>}

def input.blocks(+n: U32) -> Blocks:
  +k = (n / 16 : U32)
  Blocks{counting(32), blocks.go(U32.to_nat(k), k, Nil{})}

# ---------------------------------------------------------------- ops

def op.sha256(bytes: List<&2, U32>) -> List<&2, U32>:
  SHA256.sha256_bytes(bytes)

def op.sha256.packed(x: Array<U32> & Nat) -> Maybe<&1, Array<U32>>:
  (a, n) = x
  SHA256Packed.sha256(a, n)

def op.sha512(bytes: List<&2, U32>) -> List<&2, U32>:
  SHA512.sha512(bytes)

def op.sha3_256(bytes: List<&2, U32>) -> List<&2, U32>:
  SHA3.sha3_256(bytes)

def op.blake2b(x: Array<U32> & Nat) -> Maybe<&1, Array<U32>>:
  (a, n) = x
  BLAKE2b.blake2b(a, n)

def op.blake2s(x: Array<U32> & Nat) -> Maybe<&1, Array<U32>>:
  (a, n) = x
  BLAKE2s.blake2s(a, n)

def op.blake3(x: Array<U32> & Nat) -> Maybe<&1, Array<U32>>:
  (a, n) = x
  BLAKE3.blake3(a, n)

# ChaCha20 of RFC 8439 with block counter 1, the counter its AEAD starts the
# message at.
def op.chacha20(x: Args) -> Maybe<&2, List<&2, U32>>:
  match x:
    case Args{k, n, a, m}:
      ChaCha20.chacha20(k, 1, n, m)

def op.poly1305(x: Args) -> Maybe<&2, List<&2, U32>>:
  match x:
    case Args{k, n, a, m}:
      Poly1305.poly1305(k, m)

def op.chacha20poly1305(x: Args) -> Maybe<&2, List<&2, U32>>:
  match x:
    case Args{k, n, a, m}:
      ChaCha20Poly1305.encrypt(k, n, a, m)

def block.of(m: Maybe<&2, List<&2, U32>>) -> List<&2, U32>:
  match m:
    case None{}:
      Nil{}
    case Some{c}:
      c

# Each block encrypted with AES.encrypt_block, onto acc: the ciphertext
# blocks, the last first.
def aes.go(+sched: AES.Schedule, xs: List<&2, List<&2, U32>>, acc: List<&2, List<&2, U32>>) -> List<&2, List<&2, U32>>:
  match xs:
    case Nil{}:
      acc
    case b <> rest:
      aes.go(sched, rest, block.of(AES.encrypt_block(sched, b)) <> acc)

def aes.with(m: Maybe<&2, AES.Schedule>, xs: List<&2, List<&2, U32>>) -> Maybe<&2, List<&2, List<&2, U32>>>:
  match m:
    case None{}:
      None{}
    case Some{sched}:
      Some{aes.go(sched, xs, Nil{})}

# The package has AES as a block cipher and in GCM, no other mode: this op
# is the key expansion and the block primitive over consecutive blocks, ECB.
def op.aes256(x: Blocks) -> Maybe<&2, List<&2, List<&2, U32>>>:
  match x:
    case Blocks{k, bs}:
      aes.with(AES.expand_key(k), bs)

def op.aes256gcm(x: Args) -> Maybe<&2, List<&2, U32>>:
  match x:
    case Args{k, n, a, m}:
      AESGCM.aes256_gcm_encrypt(k, n, a, m)

def op.hmac_sha256(x: Args) -> List<&2, U32>:
  match x:
    case Args{k, n, a, m}:
      MAC.sign(k, m)

# ---------------------------------------------------------------- checks

def hex.digit(+x: U32) -> Char:
  Chr{Bool.pick(U32, U32.is_lt(x, 10), (48 + x : U32), (87 + x : U32))}

def hex.byte(+b: U32) -> String:
  SCon{hex.digit(U32.and(U32.shrn(b, 4n), 15)), SCon{hex.digit(U32.and(b, 15)), SNil{}}}

def hex.word(+big: Bool, +w: U32) -> String:
  +b0 = U32.and(w, 255)
  +b1 = U32.and(U32.shrn(w, 8n), 255)
  +b2 = U32.and(U32.shrn(w, 16n), 255)
  +b3 = U32.shrn(w, 24n)
  Bool.pick(String, big, hex.byte(b3) ++ hex.byte(b2) ++ hex.byte(b1) ++ hex.byte(b0),
    hex.byte(b0) ++ hex.byte(b1) ++ hex.byte(b2) ++ hex.byte(b3))

# A digest given as a list of bytes.
def check.bytes(bytes: List<&2, U32>) -> String:
  match bytes:
    case Nil{}:
      ""
    case +b <> rest:
      hex.byte(b) ++ check.bytes(rest)

def words.go(k: Nat, +big: Bool, +i: U32, pair: Array<U32> & U32) -> String:
  match k pair:
    case 0n Tuple{a, w}:
      hex.word(big, w)
    case 1n+p Tuple{a, w}:
      hex.word(big, w) ++ words.go(p, big, (i + 1 : U32), Array.get(U32, a, i))

# A digest given as count words of an array, each word's bytes most
# significant first when big.
def check.words(k: Nat, +big: Bool, m: Maybe<&1, Array<U32>>) -> String:
  match k m:
    case _ None{}:
      "none"
    case 0n Some{a}:
      ""
    case 1n+p Some{a}:
      words.go(p, big, 1, Array.get(U32, a, 0))

def check.be8(m: Maybe<&1, Array<U32>>) -> String:
  check.words(8n, True{}, m)

def check.le8(m: Maybe<&1, Array<U32>>) -> String:
  check.words(8n, False{}, m)

def check.le16(m: Maybe<&1, Array<U32>>) -> String:
  check.words(16n, False{}, m)

# The first 16 and the last 16 bytes of a ciphertext, as FIRST:LAST.
def ends(+xs: List<&2, U32>) -> String:
  +n = List.length(&2, U32, xs)
  check.bytes(List.take(&2, U32, xs, 16n)) ++ ":" ++ check.bytes(List.drop(&2, U32, xs, Nat.sub(n, 16n)))

def check.cipher(m: Maybe<&2, List<&2, U32>>) -> String:
  match m:
    case None{}:
      "none"
    case Some{xs}:
      ends(xs)

# ciphertext || tag as FIRST:LAST:TAG.
def check.aead(m: Maybe<&2, List<&2, U32>>) -> String:
  match m:
    case None{}:
      "none"
    case Some{+xs}:
      +n = Nat.sub(List.length(&2, U32, xs), 16n)
      ends(List.take(&2, U32, xs, n)) ++ ":" ++ check.bytes(List.drop(&2, U32, xs, n))

# A tag.
def check.mac(m: Maybe<&2, List<&2, U32>>) -> String:
  match m:
    case None{}:
      "none"
    case Some{xs}:
      check.bytes(xs)

def last(xs: List<&2, List<&2, U32>>, cur: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case Nil{}:
      cur
    case b <> rest:
      last(rest, b)

# The ciphertext blocks of op.aes256, the last first, as FIRST:LAST.
def check.aes(m: Maybe<&2, List<&2, List<&2, U32>>>) -> String:
  match m:
    case None{}:
      "none"
    case Some{rev}:
      match rev:
        case Nil{}:
          ""
        case +b <> rest:
          check.bytes(last(rest, b)) ++ ":" ++ check.bytes(b)
