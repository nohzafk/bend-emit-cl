# Native Markdown lane. Print OP, microseconds, and answer per call.
import Base
import bend-kit-markdown@0.3.9.0/markdown.bend as M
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

