import Base

# A def whose result type depends on an argument, whose recursive arm puts a list cell in
# front of its call of itself and whose other arm gives no List: a frame loop, not a cell
# loop, since a cell loop gives a List on every arm.

def Out(b: Bool) -> Data:
  match b:
    case True{}:
      List<&2, U32>
    case False{}:
      U32

# The other arm a U32.
def bad(b: Bool, n: Nat) -> Out(b):
  match b:
    case False{}:
      42
    case True{}:
      match n:
        case 0n:
          []
        case 1n+p:
          1 <> bad(True{}, p)

def OutPoly(b: Bool, A: Data) -> Data:
  match b:
    case True{}:
      List<&2, U32>
    case False{}:
      A

# The other arm of a type given as an argument.
def bad_poly(b: Bool, A: Data, x: A, n: Nat) -> OutPoly(b, A):
  match b:
    case False{}:
      x
    case True{}:
      match n:
        case 0n:
          []
        case 1n+p:
          2 <> bad_poly(True{}, A, x, p)

def OutCur(b: Bool) -> Data:
  match b:
    case True{}:
      List<&2, Char>
    case False{}:
      U32

# Over a String: the cursor pass makes a twin of it.
def bad_cur(b: Bool, s: String) -> OutCur(b):
  match b:
    case False{}:
      7
    case True{}:
      match s:
        case SNil{}:
          []
        case SCon{c, t}:
          c <> bad_cur(True{}, t)

def sum(xs: List<&2, U32>) -> U32:
  match xs:
    case []:
      0
    case x <> t:
      (x + sum(t) : U32)

def count(xs: List<&2, Char>) -> U32:
  match xs:
    case []:
      0
    case x <> t:
      (1 + count(t) : U32)

def main() -> U32:
  a = bad(False{}, 3n)
  b = sum(bad(True{}, 3n))
  c = bad_poly(False{}, U32, 100, 3n)
  d = sum(bad_poly(True{}, U32, 100, 4n))
  e = bad_cur(False{}, "abc")
  f = count(bad_cur(True{}, "abcde"))
  (a + (b * 10) + (c * 100) + (d * 1000) + (e * 100000) + (f * 1000000) : U32)
