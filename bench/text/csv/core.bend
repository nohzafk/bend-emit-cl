# Shared CSV operations, input preparation, and untimed checksums.
import Base
import bend-kit-csv@0.3.0.0/csv.bend as Csv
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes

def input.bytes(s: String) -> Bytes.Bytes:
  Bytes.from_string(s)

def parse(b: Bytes.Bytes) -> Result<&1, &1, U32, List<&1, List<&1, Bytes.Bytes>>>:
  Csv.parse(b)

def encode(rs: List<&1, List<&1, Bytes.Bytes>>) -> Bytes.Bytes:
  Csv.encode(rs)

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

def check.parse(r: Result<&1, &1, U32, List<&1, List<&1, Bytes.Bytes>>>) -> String:
  match r:
    case Fail{at}:
      "failed at " ++ U32.show(at)
    case Done{rs}:
      check.encode(encode(rs))
