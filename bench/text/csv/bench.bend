# Native CSV lane. Print OP, microseconds, and answer per call.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
import bend-kit-csv@0.3.0.0/csv.bend as Csv
import ./core.bend as C
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes

# Bend is strict: invoking the op as an argument builds its result before stop.
def stop(-R: Type, name: String, t0: Nat, result: R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t1 : Nat <- Time.mono.us()
    IO.print(name ++ "\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ check(result))

def timed(-A: Type, -R: Type, name: String, input: A, op: A -> R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t0 : Nat <- Time.mono.us()
    stop(R, name, t0, op(input), check)

def timed.rows(parsed: Result<&1, &1, U32, List<&1, List<&1, Bytes.Bytes>>>) -> IO(Unit):
  match parsed:
    case Fail{at}:
      IO.die(Unit, 1, "CSV input did not parse at " ++ U32.show(at))
    case Done{rs}:
      timed(List<&1, List<&1, Bytes.Bytes>>, Bytes.Bytes, "encode", rs, C.encode, C.check.encode)

def calls(n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        timed(Bytes.Bytes, Result<&1, &1, U32, List<&1, List<&1, Bytes.Bytes>>>, "parse", C.input.bytes(s), C.parse, C.check.parse)
        timed.rows(C.parse(C.input.bytes(s)))
        calls(k, s)

def read.doc(n: Nat, r: File & Result<&1, &1, U32 & String, String>) -> IO(Unit):
  (f, read) = r
  do IO<Unit>:
    File.close(f)
    s : String <- IO.try(String, IO.pure(Result<&1, &1, U32 & String, String>, read))
    calls(n, s)

def run(n: Nat, path: String) -> IO(Unit):
  do IO<Unit>:
    f : File <- IO.try(File, File.open(path, "r"))
    read : File & Result<&1, &1, U32 & String, String> <- File.read(f, 16777216)
    read.doc(n, read)

def reps.of(m: Maybe<&2, Nat>) -> Nat:
  match m:
    case None{}:
      1n
    case Some{n}:
      n

def args(xs: List<String>) -> IO(Unit):
  match xs:
    case [_, n, path]:
      run(reps.of(Nat.read(n)), path)
    case _:
      IO.die(Unit, 2, "usage: bench REPS INPUT")

def main() -> IO(Unit):
  do IO<Unit>:
    xs : List<String> <- IO.args()
    args(xs)
