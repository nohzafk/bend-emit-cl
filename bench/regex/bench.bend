# Times rx.bend's calls inside one process, IO.now (whole ms) before and after
# each repetition, on input already in memory. Prints "result R" and "ms T" per
# repetition.
#   bench one KIND PATTERN FILE REPS   KIND = scan | scanb | hit; the file's
#                                      text (as octets for scanb) is read first
#   bench cases SET FILE REPS          FILE holds cases (pattern TAB text), read
#                                      line by line before the timer starts;
#                                      SET = str: scan and hit per case,
#                                      all: scan, scanb, hit and hitb; R is the
#                                      total length of the answers
import Base
import ./rx.bend as C

type Case is Data:
  Case{pat: String, txt: String, oct: String}

# The UTF-8 octets of c, last first.
def utf8.rev(+c: U32) -> String:
  +b0 = (128 .|. (c .&. 63) : U32)
  +b1 = (128 .|. ((c >> 6n) .&. 63) : U32)
  +b2 = (128 .|. ((c >> 12n) .&. 63) : U32)
  Bool.pick(String, U32.is_lt(c, 128), SCon{Chr{c}, SNil{}},
    Bool.pick(String, U32.is_lt(c, 2048), SCon{Chr{b0}, SCon{Chr{(192 .|. (c >> 6n) : U32)}, SNil{}}},
      Bool.pick(String, U32.is_lt(c, 65536), SCon{Chr{b0}, SCon{Chr{b1}, SCon{Chr{(224 .|. (c >> 12n) : U32)}, SNil{}}}},
        SCon{Chr{b0}, SCon{Chr{b1}, SCon{Chr{b2}, SCon{Chr{(240 .|. (c >> 18n) : U32)}, SNil{}}}}})))

def utf8.go(s: String, acc: String) -> String:
  match s:
    case SNil{}:
      String.reverse(acc)
    case SCon{Chr{+c}, t}:
      utf8.go(t, utf8.rev(c) ++ acc)

# The text as an octet String: one Char per UTF-8 byte.
def octets(s: String) -> String:
  utf8.go(s, "")

# One call of the "one" mode.
def run.hit(b: Bool, +pat: String, +txt: String) -> String:
  match b:
    case True{}:
      C.hit(pat, txt)
    case False{}:
      "?"

def run.scanb(b: Bool, +kind: String, +pat: String, +txt: String) -> String:
  match b:
    case True{}:
      C.scanb(pat, txt)
    case False{}:
      run.hit(String.eq(kind, "hit"), pat, txt)

def run.scan(b: Bool, +kind: String, +pat: String, +txt: String) -> String:
  match b:
    case True{}:
      C.scan(pat, txt)
    case False{}:
      run.scanb(String.eq(kind, "scanb"), kind, pat, txt)

def run1(+kind: String, +pat: String, +txt: String) -> String:
  run.scan(String.eq(kind, "scan"), kind, pat, txt)

# A case line, cut at its first tab with tail calls only, so a long line
# needs no deep recursion (String.split recurses once per char).
def chomp.at(nl: Bool, c: Char, t: String) -> String:
  match nl:
    case True{}:
      String.reverse(t)
    case False{}:
      String.reverse(SCon{c, t})

# The reversed line without its leading "\n", put back in order.
def chomp.rev(r: String) -> String:
  match r:
    case SNil{}:
      SNil{}
    case SCon{+c, t}:
      chomp.at(Char.is_eq(c, '\n'), c, t)

def case.mk(pat: String, +txt: String) -> Case:
  Case{pat, txt, octets(txt)}

def cut.go(s: String, acc: String) -> Case:
  match s:
    case SNil{}:
      case.mk(chomp.rev(acc), "")
    case SCon{'\t', t}:
      case.mk(String.reverse(acc), chomp.rev(String.reverse(t)))
    case SCon{c, t}:
      cut.go(t, SCon{c, acc})

def calls.all(+pat: String, +txt: String, +oct: String) -> Nat:
  String.length(C.scan(pat, txt) ++ C.scanb(pat, oct) ++ C.hit(pat, txt) ++ C.hitb(pat, oct))

def calls.str(+pat: String, +txt: String) -> Nat:
  String.length(C.scan(pat, txt) ++ C.hit(pat, txt))

def calls.pick(all: Bool, +pat: String, +txt: String, +oct: String) -> Nat:
  match all:
    case True{}:
      calls.all(pat, txt, oct)
    case False{}:
      calls.str(pat, txt)

def calls(all: Bool, c: Case) -> Nat:
  Case{pat, txt, oct} = c
  calls.pick(all, pat, txt, oct)

def cases.sum(+all: Bool, xs: List<&2, Case>, acc: Nat) -> Nat:
  match xs:
    case Nil{}:
      acc
    case Con{c, t}:
      cases.sum(all, t, Nat.add(acc, calls(all, c)))

def loop1(n: Nat, +kind: String, +pat: String, +txt: String) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+p:
      do IO<Unit>:
        t0 : Nat <- IO.now()
        IO.print("result " ++ run1(kind, pat, txt))
        t1 : Nat <- IO.now()
        IO.print("ms " ++ Nat.show(Nat.sub(t1, t0)))
        loop1(p, kind, pat, txt)

def loopc(n: Nat, +all: Bool, +xs: List<&2, Case>) -> IO(Unit):
  match n:
    case 0n:
      IO.pure(Unit, Unit{})
    case 1n+p:
      do IO<Unit>:
        t0 : Nat <- IO.now()
        IO.print("result " ++ Nat.show(cases.sum(all, xs, 0n)))
        t1 : Nat <- IO.now()
        IO.print("ms " ++ Nat.show(Nat.sub(t1, t0)))
        loopc(p, all, xs)

def readall.fin(r: File & Result<&1, &1, U32 & String, String>) -> IO(String):
  (f, x) = r
  do IO<String>:
    File.close(f)
    IO.pass(String, x)

def readall(path: String) -> IO(String):
  do IO<String>:
    f : File <- IO.try(File, File.open(path, "r"))
    r : File & Result<&1, &1, U32 & String, String> <- File.read(f, 2147483647)
    readall.fin(r)

# The cases of a file, one File.read_line each, last first; fuel bounds
# the number of cases.
def readcases(fuel: Nat, r: File & Result<&1, &1, U32 & String, String>, acc: List<&2, Case>) -> IO(List<&2, Case>):
  match fuel:
    case 0n:
      (f, x) = r
      do IO<List<&2, Case>>:
        File.close(f)
        IO.die(List<&2, Case>, 1, "more cases than the driver's fuel")
    case 1n+p:
      (f, x) = r
      match x:
        case Fail{e}:
          do IO<List<&2, Case>>:
            File.close(f)
            IO.die(List<&2, Case>, 1, "reading the cases failed")
        case Done{line}:
          match line:
            case SNil{}:
              do IO<List<&2, Case>>:
                File.close(f)
                IO.pure(List<&2, Case>, acc)
            case SCon{h, t}:
              do IO<List<&2, Case>>:
                r2 : File & Result<&1, &1, U32 & String, String> <- File.read_line(f, 2147483647)
                readcases(p, r2, cut.go(SCon{h, t}, "") <> acc)

def reps.of(m: Maybe<&2, Nat>) -> Nat:
  match m:
    case None{}:
      1n
    case Some{n}:
      n

def reps(s: String) -> Nat:
  reps.of(Nat.read(s))

def text.if(b: Bool, s: String) -> String:
  match b:
    case True{}:
      octets(s)
    case False{}:
      s

def text.for(+kind: String, s: String) -> String:
  text.if(String.eq(kind, "scanb"), s)

def main.one(+kind: String, pat: String, path: String, n: String) -> IO(Unit):
  do IO<Unit>:
    raw : String <- readall(path)
    loop1(reps(n), kind, pat, text.for(kind, raw))

def main.cases(set: String, path: String, n: String) -> IO(Unit):
  do IO<Unit>:
    f : File <- IO.try(File, File.open(path, "r"))
    r : File & Result<&1, &1, U32 & String, String> <- File.read_line(f, 2147483647)
    xs : List<&2, Case> <- readcases(1000000000n, r, [])
    loopc(reps(n), String.eq(set, "all"), xs)

def main.args(xs: List<String>) -> IO(Unit):
  match xs:
    case [_, "one", kind, pat, path, n]:
      main.one(kind, pat, path, n)
    case [_, "cases", set, path, n]:
      main.cases(set, path, n)
    case _:
      IO.die(Unit, 2, "usage: bench one KIND PAT FILE REPS | bench cases SET FILE REPS")

def main() -> IO(Unit):
  do IO<Unit>:
    xs : List<String> <- IO.args()
    main.args(xs)
