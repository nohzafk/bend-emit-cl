# Shared JSON operations, input preparation, and untimed checksums.
import Base
import bend-kit-json@0.7.2.1/json.bend as Json
import bend-kit-bytes@0.3.3.1/bytes.bend as Bytes

def input.bytes(s: String) -> Bytes.Bytes:
  Bytes.from_string(s)

def parse.bytes(b: Bytes.Bytes) -> Maybe<&1, Json.Val>:
  Json.parse.bytes(b)

def unique.keys(v: Json.Val) -> Json.Val & Bool:
  Json.unique.keys(v)

def encode.bytes(v: Json.Val) -> Bytes.Bytes:
  Json.encode.bytes(v)

# The package benchmark's checksum: wrapping h*31 + byte, then add the length.
# The pending byte starts at zero, which leaves the initial hash unchanged.
def hash.go(n: Nat, +i: U32, pending: Array<U32> & U32, h: U32) -> U32:
  match n:
    case 0n:
      (a, c) = pending
      (h * 31 + c + i : U32)
    case 1n+k:
      (a, c) = pending
      hash.go(k, (i + 1 : U32), Bytes.peek(a, i), (h * 31 + c : U32))

def check.encode(b: Bytes.Bytes) -> String:
  Bytes.Bytes{len, buf} = b
  U32.show(hash.go(U32.to_nat(len), 0, (buf, 0), 0))

def check.parse(m: Maybe<&1, Json.Val>) -> String:
  match m:
    case None{}:
      "invalid"
    case Some{v}:
      check.encode(encode.bytes(v))

def check.unique(r: Json.Val & Bool) -> String:
  (v, ok) = r
  match ok:
    case False{}:
      "duplicate"
    case True{}:
      check.encode(encode.bytes(v))

# Fold the base check's decimal answers with U32 wraparound.
def check.parts.go(~R: Type, ~check: R -> String, rs: List<R>, sum: U32, answer: String, number: Maybe<&2, U32>) -> String:
  match rs number:
    case _ None{}:
      answer
    case Nil{} Some{n}:
      U32.show((sum + n : U32))
    case r <> rest Some{n}:
      +next = check(r)
      check.parts.go(~R, ~check, rest, (sum + n : U32), next, U32.read(next))

def check.parts(~R: Type, ~check: R -> String, rs: List<R>) -> String:
  check.parts.go(~R, ~check, rs, 0, "", Some{0})
