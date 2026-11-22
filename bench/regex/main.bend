# Reads cases (pattern TAB text, one per line) from stdin and prints the four
# answers of rx.bend for each, tab-separated, one line per case.
import Base
import ./rx.bend as C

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

def answer.text(+pat: String, +txt: String) -> String:
  +o = octets(txt)
  C.scan(pat, txt) ++ "\t" ++ C.scanb(pat, o) ++ "\t" ++ C.hit(pat, txt) ++ "\t" ++ C.hitb(pat, o)

def answer.rest(+pat: String, rest: List<&2, String>) -> String:
  match rest:
    case Nil{}:
      answer.text(pat, "")
    case Con{t, more}:
      answer.text(pat, t)

def answer.parts(parts: List<&2, String>) -> String:
  match parts:
    case Nil{}:
      "E\tE\tE\tE"
    case Con{pat, rest}:
      answer.rest(pat, rest)

def answer.line(s: List<&2, String>) -> String:
  match s:
    case Nil{}:
      ""
    case Con{body, more}:
      answer.parts(String.split(body, '\t'))

# A line as read: the case, then "\n".
def answer(line: String) -> String:
  answer.line(String.split(line, '\n'))

# One case per step; fuel bounds the number of cases.
def go(fuel: Nat, r: File & Result<&1, &1, U32 & String, String>) -> IO(Unit):
  match fuel:
    case 0n:
      (f, x) = r
      do IO<Unit>:
        File.close(f)
        IO.die(Unit, 1, "more cases than the driver's fuel")
    case 1n+p:
      (f, x) = r
      match x:
        case Fail{e}:
          do IO<Unit>:
            File.close(f)
            IO.die(Unit, 1, "reading stdin failed")
        case Done{line}:
          match line:
            case SNil{}:
              File.close(f)
            case SCon{h, t}:
              do IO<Unit>:
                IO.print(answer(SCon{h, t}))
                r2 : File & Result<&1, &1, U32 & String, String> <- File.read_line(f, 2147483647)
                go(p, r2)

def main() -> IO(Unit):
  do IO<Unit>:
    f : File <- IO.try(File, File.open("/dev/stdin", "r"))
    r : File & Result<&1, &1, U32 & String, String> <- File.read_line(f, 2147483647)
    go(1000000000n, r)
