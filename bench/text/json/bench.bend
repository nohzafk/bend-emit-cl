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

# Tail-recursive split so scanning the entire file does not grow the stack.
def split.parts(s: String, part: String, parts: List<String>) -> List<String>:
  match s:
    case SNil{}:
      List.reverse(&1, String, String.reverse(part) <> parts)
    case SCon{Chr{30}, t}:
      split.parts(t, SNil{}, String.reverse(part) <> parts)
    case SCon{h, t}:
      split.parts(t, SCon{h, part}, parts)

def part.bytes(s: String) -> List<Bytes.Bytes>:
  List.map(~String, ~Bytes.Bytes, ~C.input.bytes, split.parts(s, SNil{}, []))

def parsed.parts(bs: List<Bytes.Bytes>) -> Maybe<&1, List<Json.Val>>:
  match bs:
    case Nil{}:
      Some{[]}
    case b <> rest:
      Maybe.bind(&1, Json.Val, List<Json.Val>, C.parse.bytes(b), v =>
        Maybe.map(&1, List<Json.Val>, List<Json.Val>, vs => v <> vs, parsed.parts(rest)))

# Accumulate each result before advancing to the next input.
def pass.parts(~A: Type, ~R: Type, ~op: A -> R, inputs: List<A>, results: List<R>) -> List<R>:
  match inputs:
    case Nil{}:
      results
    case h <> t:
      pass.parts(~A, ~R, ~op, t, op(h) <> results)

def parse.parts(bs: List<Bytes.Bytes>) -> List<Maybe<&1, Json.Val>>:
  pass.parts(~Bytes.Bytes, ~Maybe<&1, Json.Val>, ~C.parse.bytes, bs, [])

def encode.parts(vs: List<Json.Val>) -> List<Bytes.Bytes>:
  pass.parts(~Json.Val, ~Bytes.Bytes, ~C.encode.bytes, vs, [])

# Restore input order outside the timer so the first failed check wins.
def check.parse.parts(rs: List<Maybe<&1, Json.Val>>) -> String:
  C.check.parts(~Maybe<&1, Json.Val>, ~C.check.parse, List.reverse(&1, Maybe<&1, Json.Val>, rs))

def check.encode.parts(rs: List<Bytes.Bytes>) -> String:
  C.check.parts(~Bytes.Bytes, ~C.check.encode, List.reverse(&1, Bytes.Bytes, rs))

def timed.encode.parts(parsed: Maybe<&1, List<Json.Val>>) -> IO(Unit):
  match parsed:
    case None{}:
      IO.die(Unit, 1, "JSON part did not parse")
    case Some{vs}:
      timed(List<Json.Val>, List<Bytes.Bytes>, "encode.parts", vs, encode.parts, check.encode.parts)

def calls(~call: String -> IO(Unit), n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        call(s)
        calls(~call, k, s)

def close.read(r: File & Result<&1, &1, U32 & String, String>) -> IO(String):
  (f, read) = r
  do IO<String>:
    File.close(f)
    IO.try(String, IO.pure(Result<&1, &1, U32 & String, String>, read))

def read.text(path: String) -> IO(String):
  do IO<String>:
    f : File <- IO.try(File, File.open(path, "r"))
    read : File & Result<&1, &1, U32 & String, String> <- File.read(f, 16777216)
    close.read(read)

def run(~call: String -> IO(Unit), n: Nat, path: String) -> IO(Unit):
  do IO<Unit>:
    s : String <- read.text(path)
    calls(~call, n, s)

def usage() -> IO(Unit):
  IO.die(Unit, 2, "usage: bench REPS INPUT")

def reps.of(m: Maybe<&2, Nat>) -> Nat:
  match m:
    case None{}:
      1n
    case Some{n}:
      n

def given(~op: Nat -> String -> IO(Unit), xs: List<String>) -> IO(Unit):
  match xs:
    case [_, n, path]:
      op(reps.of(Nat.read(n)), path)
    case _:
      usage()

# The program of one op: bench.sh writes a main that starts with that op and no other.
def start(~op: Nat -> String -> IO(Unit)) -> IO(Unit):
  do IO<Unit>:
    xs : List<String> <- IO.args()
    given(~op, xs)

def op.parse.bytes(n: Nat, path: String) -> IO(Unit):
  run(~(s => timed(Bytes.Bytes, Maybe<&1, Json.Val>, "parse.bytes", C.input.bytes(s), C.parse.bytes, C.check.parse)), n, path)

def op.unique.keys(n: Nat, path: String) -> IO(Unit):
  run(~(s => timed.val(Json.Val & Bool, "unique.keys", C.parse.bytes(C.input.bytes(s)), C.unique.keys, C.check.unique)), n, path)

def op.encode.bytes(n: Nat, path: String) -> IO(Unit):
  run(~(s => timed.val(Bytes.Bytes, "encode.bytes", C.parse.bytes(C.input.bytes(s)), C.encode.bytes, C.check.encode)), n, path)

def op.parse.parts(n: Nat, path: String) -> IO(Unit):
  run(~(s => timed(List<Bytes.Bytes>, List<Maybe<&1, Json.Val>>, "parse.parts", part.bytes(s), parse.parts, check.parse.parts)), n, path ++ ".parts")

def op.encode.parts(n: Nat, path: String) -> IO(Unit):
  run(~(s => timed.encode.parts(parsed.parts(part.bytes(s)))), n, path ++ ".parts")
