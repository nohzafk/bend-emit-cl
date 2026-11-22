# bend-kit's hashes as bench.sh times them: run is one call of one hash on a
# buffer, with the hash as hex beside the buffer. The native lane calls it from
# bench.bend; the Common Lisp lane is this file emitted by bend-emit-cl.
import Base
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes
import bend-kit-hash@0.3.2.0/hash.bend as Hash

def fill(n: Nat, b: Bytes.Bytes, +i: U32) -> Bytes.Bytes:
  match n:
    case 0n:
      b
    case 1n+p:
      fill(p, Bytes.set(b, i, (i % 251 : U32)), (i + 1 : U32))

# n bytes, byte i = i mod 251.
def input(+n: U32) -> Bytes.Bytes:
  fill(U32.to_nat(n), Bytes.new(n), 0)

def hex.go(n: Nat, +x: U32, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      +d = (x .&. 15 : U32)
      hex.go(p, (x >> 4n : U32), SCon{Chr{Bool.pick(U32, U32.is_lt(d, 10), (48 + d : U32), (87 + d : U32))}, acc})

def hex(+x: U32) -> String:
  hex.go(8n, x, "")

def out32(r: Bytes.Bytes & U32) -> Bytes.Bytes & String:
  (b, h) = r
  (b, hex(h))

def hex64(w: Hash.W64) -> String:
  match w:
    case Hash.W64{hi, lo}:
      hex(hi) ++ hex(lo)

def out64(r: Bytes.Bytes & Hash.W64) -> Bytes.Bytes & String:
  (b, h) = r
  (b, hex64(h))

# CRC-32 of the buffer n times over: with a short buffer, the cost of a call.
def short(n: Nat, r: Bytes.Bytes & U32) -> Bytes.Bytes & U32:
  match n:
    case 0n:
      r
    case 1n+p:
      (b, h) = r
      short(p, Hash.crc32(b))

# Seeds and SipHash keys are 0. Both lane drivers use these op numbers.
def run(+op: U32, b: Bytes.Bytes) -> Bytes.Bytes & String:
  match op:
    case 0: out32(Hash.crc32(b))
    case 1: out32(Hash.adler32(b))
    case 2: out32(Hash.fnv1a32(b))
    case 3: out64(Hash.fnv1a64(b))
    case 4: out32(Hash.xxh32(b, 0))
    case 5: out64(Hash.xxh64(b, Hash.W64{0, 0}))
    case 6: out64(Hash.siphash13(b, Hash.W64{0, 0}, Hash.W64{0, 0}))
    case 7: out64(Hash.siphash24(b, Hash.W64{0, 0}, Hash.W64{0, 0}))
    case _: out32(short(100000n, (b, 0)))
