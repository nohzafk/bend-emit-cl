# Native CSV lane. Print OP, microseconds, and answer per call.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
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

def timed.rows(parsed: C.Parsed) -> IO(Unit):
  match parsed:
    case Fail{at}:
      IO.die(Unit, 1, "CSV input did not parse at " ++ U32.show(at))
    case Done{rs}:
      timed(C.Rows, Bytes.Bytes, "encode", rs, C.encode, C.check.encode)

def calls(~op: String -> IO(Unit), n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        op(s)
        calls(~op, k, s)

# Scan in tail position: the depth of the stack does not grow with file size.
def split.parts(s: String, part: String, parts: List<String>) -> List<String>:
  match s:
    case SNil{}:
      List.reverse(&1, String, String.reverse(part) <> parts)
    case SCon{Chr{30}, t}:
      split.parts(t, SNil{}, String.reverse(part) <> parts)
    case SCon{h, t}:
      split.parts(t, SCon{h, part}, parts)

def pack.parts(s: String) -> List<Bytes.Bytes>:
  List.map(~String, ~Bytes.Bytes, ~C.input.bytes, split.parts(s, SNil{}, Nil{}))

def prepend.rows(r: C.Parsed, rest: IO(List<C.Rows>)) -> IO(List<C.Rows>):
  match r:
    case Fail{at}:
      IO.die(List<C.Rows>, 1, "CSV input did not parse at " ++ U32.show(at))
    case Done{rs}:
      do IO<List<C.Rows>>:
        tail : List<C.Rows> <- rest
        return rs <> tail

def rows.parts(bs: List<Bytes.Bytes>) -> IO(List<C.Rows>):
  match bs:
    case Nil{}:
      IO.pure(List<C.Rows>, Nil{})
    case h <> t:
      prepend.rows(C.parse(h), rows.parts(t))

def check.part(number: Maybe<&2, U32>, answer: String, sum: U32, next: U32 -> String) -> String:
  match number:
    case None{}:
      answer
    case Some{n}:
      next((sum + n : U32))

def check.parts.go(~R: Type, ~check: R -> String, rs: List<R>, sum: U32) -> String:
  match rs:
    case Nil{}:
      U32.show(sum)
    case h <> t:
      +answer = check(h)
      check.part(U32.read(answer), answer, sum, n => check.parts.go(~R, ~check, t, n))

def timed.parts(~A: Type, ~R: Type, ~op: A -> R, ~check: R -> String, name: String, input: List<A>) -> IO(Unit):
  timed(List<A>, List<R>, name, input, xs => List.map(~A, ~R, ~op, xs), rs => check.parts.go(~R, ~check, rs, 0))

def timed.encode.parts(s: String) -> IO(Unit):
  do IO<Unit>:
    rs : List<C.Rows> <- rows.parts(pack.parts(s))
    timed.parts(~C.Rows, ~Bytes.Bytes, ~C.encode, ~C.check.encode, "encode.parts", rs)

def close.doc(r: File & Result<&1, &1, U32 & String, String>) -> IO(String):
  (f, read) = r
  do IO<String>:
    File.close(f)
    IO.try(String, IO.pure(Result<&1, &1, U32 & String, String>, read))

def read.doc(path: String) -> IO(String):
  do IO<String>:
    f : File <- IO.try(File, File.open(path, "r"))
    read : File & Result<&1, &1, U32 & String, String> <- File.read(f, 16777216)
    close.doc(read)

def run.path(~op: String -> IO(Unit), n: Nat, path: String) -> IO(Unit):
  do IO<Unit>:
    s : String <- read.doc(path)
    calls(~op, n, s)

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

def op.parse(n: Nat, path: String) -> IO(Unit):
  run.path(~s => timed(Bytes.Bytes, C.Parsed, "parse", C.input.bytes(s), C.parse, C.check.parse), n, path)

def op.encode(n: Nat, path: String) -> IO(Unit):
  run.path(~s => timed.rows(C.parse(C.input.bytes(s))), n, path)

def op.parse.parts(n: Nat, path: String) -> IO(Unit):
  run.path(~s => timed.parts(~Bytes.Bytes, ~C.Parsed, ~C.parse, ~C.check.parse, "parse.parts", pack.parts(s)), n, path ++ ".parts")

def op.encode.parts(n: Nat, path: String) -> IO(Unit):
  run.path(~timed.encode.parts, n, path ++ ".parts")
