# The four answers per case that the Go generator also writes: find on a
# String, find on Bytes, is_match on a String, is_match on Bytes. Spans print
# as "start:end," per group, "-," for a group that took no part, N for no
# match, E for a pattern compile rejects. scanb and hitb take the text as an
# octet String (one Char per UTF-8 byte), as Bytes.from_string reads it.
import Base
import bend-kit-regex@0.9.0.0/regex.bend as R
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes

def span.pair(s: R.Span) -> String:
  R.Span{a, b} = s
  U32.show(a) ++ ":" ++ U32.show(b)

def span.show(m: Maybe<&2, R.Span>) -> String:
  match m:
    case None{}:
      "-"
    case Some{s}:
      span.pair(s)

def spans.show(xs: List<&2, Maybe<&2, R.Span>>) -> String:
  match xs:
    case Nil{}:
      ""
    case Con{h, t}:
      span.show(h) ++ "," ++ spans.show(t)

def res.show(r: Maybe<&2, List<&2, Maybe<&2, R.Span>>>) -> String:
  match r:
    case None{}:
      "N"
    case Some{xs}:
      spans.show(xs)

def bool.show(b: Bool) -> String:
  match b:
    case True{}:
      "T"
    case False{}:
      "F"

def run.re(m: Maybe<&2, R.Regex>, s: String) -> String:
  match m:
    case None{}:
      "E"
    case Some{re}:
      res.show(R.find(re, s))

def scan(pat: String, s: String) -> String:
  run.re(R.compile(pat), s)

def bytes.fin(p: Bytes.Bytes & Maybe<&2, List<&2, Maybe<&2, R.Span>>>) -> String:
  (b, x) = p
  res.show(x)

def run.re.bytes(m: Maybe<&2, R.Regex>, s: String) -> String:
  match m:
    case None{}:
      "E"
    case Some{re}:
      bytes.fin(R.find.bytes(re, Bytes.from_string(s)))

def scanb(pat: String, s: String) -> String:
  run.re.bytes(R.compile(pat), s)

def hit.re(m: Maybe<&2, R.Regex>, s: String) -> String:
  match m:
    case None{}:
      "E"
    case Some{re}:
      bool.show(R.is_match(re, s))

def hit(pat: String, s: String) -> String:
  hit.re(R.compile(pat), s)

def hitb.fin(p: Bytes.Bytes & Bool) -> String:
  (b, x) = p
  bool.show(x)

def hitb.re(m: Maybe<&2, R.Regex>, s: String) -> String:
  match m:
    case None{}:
      "E"
    case Some{re}:
      hitb.fin(R.is_match.bytes(re, Bytes.from_string(s)))

def hitb(pat: String, s: String) -> String:
  hitb.re(R.compile(pat), s)

# The emitter wants an entry point; the Lisp driver calls scan, scanb, hit and hitb.
def main() -> IO(Unit):
  IO.print("ok")
