import Base

# Which fields under a parameter describe() marks (counts or size): the def takes the parameter
# apart and the field flows as a parameter's would; or hands the record on whole to a parameter
# that has marks.

def zeros(n: Nat, acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      zeros(p, (acc + 1 : U32))

type Cfg is Data:
  Cfg{width: U32, rounds: Nat, tag: U32}

type Shape is Data:
  Box{w: U32, h: U32}
  Disc{r: U32}

# size: the second field of a tuple.
def tup(p: List<U32> & U32) -> U32:
  (xs, n) = p
  zeros(U32.to_nat(n), 0)

# size: a field of a record (width).
def rec(c: Cfg) -> U32:
  Cfg{width, rounds, tag} = c
  zeros(U32.to_nat(width), tag)

# counts: rounds is handed on as it is to a parameter that counts.
def hand(c: Cfg) -> U32:
  Cfg{width, rounds, tag} = c
  zeros(rounds, tag)

# counts: rounds is matched with 0n / 1n+p and the predecessor goes to a parameter that counts.
def cnt(c: Cfg) -> U32:
  Cfg{width, rounds, tag} = c
  match rounds:
    case 0n:
      tag
    case 1n+p:
      zeros(p, tag)

# the record handed on whole to a def that takes it apart: the same marks.
def outer(c: Cfg) -> U32:
  rec(c)

# a field of a tuple holds the record: the marks of rec, two steps down.
def nest(x: Cfg & U32) -> U32:
  (c, k) = x
  rec(c)

# a type of several constructors: the path names the constructor.
def area(s: Shape) -> U32:
  match s:
    case Box{w, h}:
      zeros(U32.to_nat(w), h)
    case Disc{r}:
      r

# not marked: a field only compared.
def cmp(c: Cfg) -> U32:
  Cfg{width, rounds, tag} = c
  Bool.pick(U32, U32.is_lt(width, 5), zeros(3n, 0), zeros(2n, 0))

# not marked: a field of a list element.
def elem(xs: List<Cfg>) -> U32:
  match xs:
    case Nil{}:
      0
    case Con{h, t}:
      rec(h)

# not marked: the record goes to a def that does not take it apart.
def keep(c: Cfg) -> U32:
  0

def pass(c: Cfg) -> U32:
  keep(c)
