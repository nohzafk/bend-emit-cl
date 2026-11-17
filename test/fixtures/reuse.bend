import Base

# A loop to a count of 65535 takes bend's interpreter seconds per case.
# conformance: nat-max 1000 c.run crun f.run frun

# A Type-kinded record is never copied: a function that takes one apart
# holds the only reference to it.
type C is Type:
  C{buf: Array<U32>, n: U32, w: U32}

# Each arm makes a C: a maker, whose twin fills in a given cell.
def c.store(full: Bool, buf: Array<U32>, +n: U32, +w: U32) -> C:
  match full:
    case True{}:
      C{Array.set(U32, buf, n, w), (n + 1 : U32), 0}
    case False{}:
      C{buf, (n + 1 : U32), w}

# Takes o apart and ends in a call of the maker: calls its twin with o.
def c.put(o: C, +b: U32) -> C:
  C{buf, +n, +w} = o
  c.store(U32.is_eq((n .&. 1 : U32), 1), buf, n, (w + b : U32))

# Takes o apart and makes a C itself: fills in o, buf and n unchanged.
def c.bump(o: C) -> C:
  C{buf, +n, +w} = o
  C{buf, n, (w + 1 : U32)}

def c.run(k: Nat, o: C) -> C:
  match k:
    case 0n:
      o
    case 1n+p:
      c.run(p, c.bump(c.put(o, 3)))

def c.fin(+n: U32, +w: U32, r: Array<U32> & U32) -> U32:
  (a, +x) = r
  ((n + (w * 1000 : U32) : U32) + (x * 7 : U32) : U32)

# Takes o apart but makes no C: left as it is.
def c.out(o: C) -> U32:
  C{buf, +n, +w} = o
  c.fin(n, w, Array.get(U32, buf, 3))

# k rounds of put and bump on a record over 8 slots.
def crun(k: Nat) -> U32:
  c.out(c.run(k, C{Array.new(U32, 3n, 0), 0, 0}))

# A Data-kinded record may be copied: never filled in.
type D is Data:
  D{n: U32, w: U32}

def d.put(o: D, +b: U32) -> D:
  D{+n, +w} = o
  D{(n + 1 : U32), (w + b : U32)}

def d.sum(o: D) -> U32:
  D{+n, +w} = o
  (n + w : U32)

# o is used twice: filling in o for the first put would change the second.
def dtwice(+n: U32) -> U32:
  +o = {D{n, 0} : D}
  (d.sum(d.put(o, 5)) + (d.sum(d.put(o, 7)) * 1000 : U32) : U32)

# Two values with the same text are two values: x and y are each taken
# apart once, and bumping x must not bump y.
type E is Type:
  E{n: U32, w: U32}

def mk(+n: U32) -> E:
  E{n, 0}

def e.bump(o: E) -> E:
  E{+n, +w} = o
  E{n, (w + 1 : U32)}

def e.w(o: E) -> U32:
  E{+n, +w} = o
  w

def e.w2(x: E, y: E) -> U32:
  (e.w(x) + (e.w(y) * 10 : U32) : U32)

def eg(a: E, b: E) -> U32:
  e.w2(e.bump(a), b)

def two(+k: U32) -> U32:
  x = mk(k)
  y = mk(k)
  eg(x, y)

def two_ctr(+k: U32) -> U32:
  x = {E{k, 0} : E}
  y = {E{k, 0} : E}
  eg(x, y)

# The same for arrays, which Array.set updates in place.
def ag3(+v: U32, r: Array<U32> & U32) -> U32:
  (y, +u) = r
  (v + (u * 10 : U32) : U32)

def ag2(r: Array<U32> & U32, b: Array<U32>) -> U32:
  (x, +v) = r
  ag3(v, Array.get(U32, b, 0))

def ag(a: Array<U32>, b: Array<U32>) -> U32:
  ag2(Array.get(U32, Array.set(U32, a, 0, 7), 0), b)

def two_arr(+k: U32) -> U32:
  x = Array.new(U32, 2n, k)
  y = Array.new(U32, 2n, k)
  ag(x, y)

# A maker that fills in its own parameter: its twin fills in the cell it is given.
def e.add(o: E, +x: U32) -> E:
  E{+n, +w} = o
  E{n, (w + x : U32)}

def e.mv(o: E, q: E) -> E:
  E{+n, +w} = o
  e.add(q, (n + w : U32))

def mvw(+k: U32) -> U32:
  e.w(e.mv({E{k, 3} : E}, mk(1)))

# A type whose constructor has another name.
type F is Type:
  Mk{n: U32, w: U32}

def f.bump(o: F) -> F:
  Mk{+n, +w} = o
  Mk{n, (w + 2 : U32)}

def f.run(k: Nat, o: F) -> F:
  match k:
    case 0n:
      o
    case 1n+p:
      f.run(p, f.bump(o))

def f.sum(o: F) -> U32:
  Mk{+n, +w} = o
  (n + w : U32)

def frun(k: Nat) -> U32:
  f.sum(f.run(k, {Mk{1, 0} : F}))
