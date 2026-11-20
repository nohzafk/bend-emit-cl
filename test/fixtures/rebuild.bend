import Base
import ./rebuild_type.bend as T

# A record made from its own fields, in order, is the record itself: the
# Rebuild Pass hands it back instead of a copy.

type P is Data:
  P{a: U32, b: U32}

# Rebuilt as it was, its fields read again besides: o.
def p.keep(o: P, +k: U32) -> P:
  P{+a, +b} = o
  Bool.pick(P, U32.is_eq((a + k : U32), b), P{a, b}, P{(a + k : U32), b})

# Its fields in another order: a new record.
def p.swap(o: P) -> P:
  P{+a, +b} = o
  P{b, a}

# One field changed: a new record.
def p.inc(o: P) -> P:
  P{+a, +b} = o
  P{a, (b + 1 : U32)}

# Fields of two records: a new record.
def p.mix(x: P, y: P) -> P:
  P{+a, +b} = x
  P{+c, +d} = y
  P{a, d}

def p.sum(o: P) -> U32:
  P{+a, +b} = o
  (a + (b * 1000 : U32) : U32)

def keep(+a: U32, +b: U32, +k: U32) -> U32:
  p.sum(p.keep(P{a, b}, k))

def swap(+a: U32, +b: U32) -> U32:
  p.sum(p.swap(P{a, b}))

def inc(+a: U32, +b: U32) -> U32:
  p.sum(p.inc(P{a, b}))

def mix(+a: U32, +b: U32, +c: U32, +d: U32) -> U32:
  p.sum(p.mix(P{a, b}, P{c, d}))

# Two constructors with the same fields: SA's fields made into an SB are a new
# record; SB's made into an SB are the record.
type S is Data:
  SA{x: U32, y: U32}
  SB{x: U32, y: U32}

def s.flip(s: S) -> S:
  match s:
    case SA{+x, +y}:
      SB{x, y}
    case SB{+x, +y}:
      SB{x, y}

def s.code(s: S) -> U32:
  match s:
    case SA{+x, +y}:
      ((x + (y * 10 : U32) : U32) + 100000 : U32)
    case SB{+x, +y}:
      ((x + (y * 10 : U32) : U32) + 200000 : U32)

def flip(+a: Bool, +x: U32, +y: U32) -> U32:
  s.code(s.flip(Bool.pick(S, a, SA{x, y}, SB{x, y})))

# A record in a record, both taken apart and made again as they were: the outer
# record itself, the inner one read out of it nowhere.
type Box is Data:
  Box{p: P, n: U32}

def box.keep(o: Box, +k: U32) -> Box:
  Box{P{+a, +b}, +n} = o
  Bool.pick(Box, U32.is_eq(k, n), Box{P{a, b}, n}, Box{P{b, a}, n})

def box.sum(o: Box) -> U32:
  Box{P{+a, +b}, +n} = o
  ((a + (b * 1000 : U32) : U32) + (n * 1000000 : U32) : U32)

# Both made again and nothing else read: the record, and no field read out.
def box.same(o: Box) -> Box:
  Box{P{+a, +b}, +n} = o
  Box{P{a, b}, n}

def boxed(+a: U32, +b: U32, +n: U32, +k: U32) -> U32:
  box.sum(box.keep(box.same(Box{P{a, b}, n}), k))

# The Type-kinded records live in rebuild_type.bend: every def of this file is
# public, and bend cannot take a Type value from the conformance driver.
def rrun(k: Nat, +a: U32) -> U32:
  T.rrun(k, a)

def rtwice(+a: U32) -> U32:
  T.rtwice(a)

def bt_list(xs: List<&2, U32>) -> List<&2, U32>:
  T.bt_list(xs)

def bt_count(xs: List<&2, U32>) -> U32:
  T.bt_count(xs)

# A record in a record, taken apart together; the inner one made again is the field.
type Leaf is Data:
  L{n: U32}

type Outer is Data:
  O{l: Leaf}

def leaf.of(o: Outer) -> Leaf:
  O{L{x}} = o
  L{x}

def leaf.n(l: Leaf) -> U32:
  L{x} = l
  x

def leaf(n: U32) -> U32:
  leaf.n(leaf.of(O{L{n}}))
