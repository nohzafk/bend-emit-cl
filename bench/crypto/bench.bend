# The native lane of bench.sh: one op of cx.bend REPS times on SIZE bytes, a
# line "OP TAB MICROSECONDS TAB DIGEST" per call. bench.sh writes a main that
# starts one op and no other.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
import ./cx.bend as C

# Bend is strict: the op, an argument here, has run before t1 is read.
def stop(-R: Type, name: String, t0: Nat, result: R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t1 : Nat <- Time.mono.us()
    IO.print(name ++ "\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ check(result))

# The input, an argument here, is built before t0 is read.
def timed(-A: Type, -R: Type, name: String, input: A, op: A -> R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t0 : Nat <- Time.mono.us()
    stop(R, name, t0, op(input), check)

def calls(~call: U32 -> IO(Unit), n: Nat, +size: U32) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        call(size)
        calls(~call, k, size)

def reps.of(m: Maybe<&2, Nat>) -> Nat:
  match m:
    case None{}:
      1n
    case Some{n}:
      n

def size.of(m: Maybe<&2, Nat>) -> U32:
  match m:
    case None{}:
      0
    case Some{n}:
      U32.from_nat(n)

def given(~op: Nat -> U32 -> IO(Unit), xs: List<String>) -> IO(Unit):
  match xs:
    case [_, n, size]:
      op(reps.of(Nat.read(n)), size.of(Nat.read(size)))
    case _:
      IO.die(Unit, 2, "usage: bench REPS SIZE")

def start(~op: Nat -> U32 -> IO(Unit)) -> IO(Unit):
  do IO<Unit>:
    xs : List<String> <- IO.args()
    given(~op, xs)

def op.sha256(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(List<&2, U32>, List<&2, U32>, "sha256", C.input.list(s), C.op.sha256, C.check.bytes)), n, size)

def op.sha256.packed(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(Array<U32> & Nat, Maybe<&1, Array<U32>>, "sha256.packed", C.input.be(s), C.op.sha256.packed, C.check.be8)), n, size)

def op.sha512(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(List<&2, U32>, List<&2, U32>, "sha512", C.input.list(s), C.op.sha512, C.check.bytes)), n, size)

def op.sha3_256(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(List<&2, U32>, List<&2, U32>, "sha3_256", C.input.list(s), C.op.sha3_256, C.check.bytes)), n, size)

def op.blake2b(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(Array<U32> & Nat, Maybe<&1, Array<U32>>, "blake2b", C.input.le(s), C.op.blake2b, C.check.le16)), n, size)

def op.blake2s(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(Array<U32> & Nat, Maybe<&1, Array<U32>>, "blake2s", C.input.le(s), C.op.blake2s, C.check.le8)), n, size)

def op.blake3(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(Array<U32> & Nat, Maybe<&1, Array<U32>>, "blake3", C.input.le(s), C.op.blake3, C.check.le8)), n, size)

def op.chacha20(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Args, Maybe<&2, List<&2, U32>>, "chacha20", C.input.args(s), C.op.chacha20, C.check.cipher)), n, size)

def op.poly1305(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Args, Maybe<&2, List<&2, U32>>, "poly1305", C.input.args(s), C.op.poly1305, C.check.mac)), n, size)

def op.chacha20poly1305(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Args, Maybe<&2, List<&2, U32>>, "chacha20poly1305", C.input.args(s), C.op.chacha20poly1305, C.check.aead)), n, size)

def op.aes256(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Blocks, Maybe<&2, List<&2, List<&2, U32>>>, "aes256", C.input.blocks(s), C.op.aes256, C.check.aes)), n, size)

def op.aes256gcm(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Args, Maybe<&2, List<&2, U32>>, "aes256gcm", C.input.args(s), C.op.aes256gcm, C.check.aead)), n, size)

def op.hmac_sha256(n: Nat, size: U32) -> IO(Unit):
  calls(~(s => timed(C.Args, List<&2, U32>, "hmac_sha256", C.input.args(s), C.op.hmac_sha256, C.check.bytes)), n, size)
