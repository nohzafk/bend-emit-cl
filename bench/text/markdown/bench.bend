# Native Markdown lane. Print OP, microseconds, and answer per call.
import Base
import bend-kit-time@0.3.0.0/time.bend as Time
import ./core.bend as C

# Bend evaluates the render before entering stop.
def stop(t0: Nat, result: String) -> IO(Unit):
  do IO<Unit>:
    t1 : Nat <- Time.mono.us()
    IO.print("to_html\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ C.check.html(result))

def timed(input: String) -> IO(Unit):
  do IO<Unit>:
    t0 : Nat <- Time.mono.us()
    stop(t0, C.to_html(input))

def calls(n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        timed(s)
        calls(k, s)

# Tail-recursive scan: String.split would recurse once per byte of the fixture.
def split.parts(s: String, rev_part: String, rev_parts: List<&2, String>) -> List<&2, String>:
  match s:
    case SNil{}:
      List.reverse(&2, String, String.reverse(rev_part) <> rev_parts)
    case SCon{Chr{30}, t}:
      split.parts(t, SNil{}, String.reverse(rev_part) <> rev_parts)
    case SCon{c, t}:
      split.parts(t, SCon{c, rev_part}, rev_parts)

def render.parts(parts: List<&2, String>) -> List<&2, String>:
  match parts:
    case Nil{}:
      Nil{}
    case Con{part, rest}:
      C.to_html(part) <> render.parts(rest)

def add.check(+answer: String, number: Maybe<&2, U32>, sum: U32) -> Result<&2, &2, String, U32>:
  match number:
    case Some{n}:
      Done{U32.add(sum, n)}
    case None{}:
      Fail{answer}

def add.html(html: String, sum: U32) -> Result<&2, &2, String, U32>:
  +answer = C.check.html(html)
  add.check(answer, U32.read(answer), sum)

def check.parts(results: List<&2, String>, state: Result<&2, &2, String, U32>) -> String:
  match results state:
    case _ Fail{answer}:
      answer
    case Nil{} Done{sum}:
      U32.show(sum)
    case Con{html, rest} Done{sum}:
      check.parts(rest, add.html(html, sum))

# The strict native call constructs every HTML result before stop.parts reads the clock.
def stop.parts(t0: Nat, results: List<&2, String>) -> IO(Unit):
  do IO<Unit>:
    t1 : Nat <- Time.mono.us()
    IO.print("to_html.parts\t" ++ Nat.show(Nat.sub(t1, t0)) ++ "\t" ++ check.parts(results, Done{0}))

def timed.parts(parts: List<&2, String>) -> IO(Unit):
  do IO<Unit>:
    t0 : Nat <- Time.mono.us()
    stop.parts(t0, render.parts(parts))

def calls.parts(n: Nat, +s: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+k:
      do IO<Unit>:
        timed.parts(split.parts(s, SNil{}, Nil{}))
        calls.parts(k, s)

def read.close(r: File & Result<&1, &1, U32 & String, String>) -> IO(String):
  (f, read) = r
  do IO<String>:
    File.close(f)
    IO.try(String, IO.pure(Result<&1, &1, U32 & String, String>, read))

def read.doc(path: String) -> IO(String):
  do IO<String>:
    f : File <- IO.try(File, File.open(path, "r"))
    read : File & Result<&1, &1, U32 & String, String> <- File.read(f, 16777216)
    read.close(read)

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

def op.to_html(n: Nat, path: String) -> IO(Unit):
  do IO<Unit>:
    s : String <- read.doc(path)
    calls(n, s)

def op.to_html.parts(n: Nat, path: String) -> IO(Unit):
  do IO<Unit>:
    s : String <- read.doc(path ++ ".parts")
    calls.parts(n, s)
