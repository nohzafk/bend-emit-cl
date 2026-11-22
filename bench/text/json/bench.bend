# Native JSON lane. Print OP, microseconds, and answer per call.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
import bend-kit-json@0.7.2.1/json.bend as Json
import ./core.bend as C
import bend-kit-bytes@0.3.3.1/bytes.bend as Bytes

# Bend is strict: invoking the op as an argument builds its result before stop.
def stop(-R: Type, name: String, t0: Nat, result: R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t1 : Nat <- Time.mono.us()
    IO.print(name ++ "\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ check(result))

def timed(-A: Type, -R: Type, name: String, input: A, op: A -> R, check: R -> String) -> IO(Unit):
  do IO<Unit>:
    t0 : Nat <- Time.mono.us()
    stop(R, name, t0, op(input), check)

def timed.val(-R: Type, name: String, parsed: Maybe<&1, Json.Val>, op: Json.Val -> R, check: R -> String) -> IO(Unit):
  match parsed:
    case None{}:
      IO.die(Unit, 1, "JSON input did not parse")
    case Some{v}:
      timed(Json.Val, R, name, v, op, check)

def calls(n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        timed(Bytes.Bytes, Maybe<&1, Json.Val>, "parse.bytes", C.input.bytes(s), C.parse.bytes, C.check.parse)
        timed.val(Json.Val & Bool, "unique.keys", C.parse.bytes(C.input.bytes(s)), C.unique.keys, C.check.unique)
        timed.val(Bytes.Bytes, "encode.bytes", C.parse.bytes(C.input.bytes(s)), C.encode.bytes, C.check.encode)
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
