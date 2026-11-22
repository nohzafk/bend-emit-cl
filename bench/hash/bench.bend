# The native lane of bench.sh: each op of hx.bend REPS times on one buffer,
# a line "OP TAB MICROSECONDS TAB HASH" per call.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes
import ./hx.bend as C

# Bend evaluates strictly: the hash is done before t1 is read.
def stop(+name: String, +t0: Nat, r: Bytes.Bytes & String) -> IO(Bytes.Bytes):
  (b, h) = r
  do IO<Bytes.Bytes>:
    t1 : Nat <- Time.mono.us()
    IO.print(name ++ "\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ h)
    return b

def loop(n: Nat, +name: String, +op: U32, b: Bytes.Bytes) -> IO(Bytes.Bytes):
  match n:
    case 0n:
      IO.pure(Bytes.Bytes, b)
    case 1n+p:
      do IO<Bytes.Bytes>:
        t0 : Nat <- Time.mono.us()
        b1 : Bytes.Bytes <- stop(name, t0, C.run(op, b))
        loop(p, name, op, b1)

def reps.of(m: Maybe<&2, Nat>) -> Nat:
  match m:
    case None{}:
      1n
    case Some{n}:
      n

def main.go(+n: Nat) -> IO(Unit):
  do IO<Unit>:
    b0 : Bytes.Bytes = C.input(16777213)
    b1 : Bytes.Bytes <- loop(n, "crc32", 0, b0)
    b2 : Bytes.Bytes <- loop(n, "adler32", 1, b1)
    b3 : Bytes.Bytes <- loop(n, "fnv1a32", 2, b2)
    b4 : Bytes.Bytes <- loop(n, "fnv1a64", 3, b3)
    b5 : Bytes.Bytes <- loop(n, "xxh32", 4, b4)
    b6 : Bytes.Bytes <- loop(n, "xxh64", 5, b5)
    b7 : Bytes.Bytes <- loop(n, "siphash13", 6, b6)
    b8 : Bytes.Bytes <- loop(n, "siphash24", 7, b7)
    s0 : Bytes.Bytes = C.input(16)
    s1 : Bytes.Bytes <- loop(n, "crc32_short", 8, s0)
    return Unit{}

def main.args(xs: List<String>) -> IO(Unit):
  match xs:
    case [_, n]:
      main.go(reps.of(Nat.read(n)))
    case _:
      IO.die(Unit, 2, "usage: bench REPS")

def main() -> IO(Unit):
  do IO<Unit>:
    xs : List<String> <- IO.args()
    main.args(xs)
