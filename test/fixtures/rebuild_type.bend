import Base

# A Type-kinded record, which the Cell Reuse Pass fills in where a function
# takes one apart and makes one.
type R is Type:
  R{n: U32, w: U32}

# Rebuilt as it was in one arm: o, an end the reuse pass takes as the record
# it would fill in with o's own slots. It fills in o in the other arm.
def r.step(o: R, c: Bool) -> R:
  R{+n, +w} = o
  match c:
    case True{}:
      R{n, w}
    case False{}:
      R{(n + 1 : U32), (w + n : U32)}

# Takes o apart and ends in a call of r.step, a maker: calls its twin, which
# fills in o where r.step makes a record and returns its own record otherwise.
def r.bump(o: R, +b: U32) -> R:
  R{+n, +w} = o
  r.step(R{(n + b : U32), w}, U32.is_eq((b .&. 1 : U32), 1))

# b alternates odd and even, so r.step takes each arm in turn.
def r.run(k: Nat, o: R, +b: U32) -> R:
  match k:
    case 0n:
      o
    case 1n+p:
      r.run(p, r.bump(o, b), (b + 1 : U32))

def r.sum(o: R) -> U32:
  R{+n, +w} = o
  (n + (w * 7 : U32) : U32)

# Made twice from its copyable fields: two records. r.inc fills in the one it
# is given, which must not show in the other.
def r.inc(o: R) -> R:
  R{+n, +w} = o
  R{(n + 1 : U32), w}

def r.both(a: R, b: R) -> U32:
  (r.sum(a) + (r.sum(b) * 1000 : U32) : U32)

def r.twice(o: R) -> U32:
  R{+n, +w} = o
  r.both(r.inc(R{n, w}), R{n, w})

def rtwice(+a: U32) -> U32:
  r.twice(R{a, a})

def rrun(k: Nat, +a: U32) -> U32:
  r.sum(r.run(k, {R{a, 1} : R}, a))

# Base's Bytes.concat.total in small: a Type-kinded record taken apart and
# made again in a hole of the Heap Frames Pass, whose frame then holds the
# record, one value, not its two fields.
type B is Type:
  B{l: U32, xs: List<&2, U32>}

def bt.con(x: B, r: List<&1, B> & U32) -> List<&1, B> & U32:
  (t, n) = r
  (Con{x, t}, n)

def bt(xs: List<&1, B>, +n: U32) -> List<&1, B> & U32:
  match xs:
    case Nil{}:
      (Nil{}, n)
    case Con{x, t}:
      B{+l, ys} = x
      bt.con(B{l, ys}, bt(t, (n + l : U32)))

def bs(xs: List<&2, U32>) -> List<&1, B>:
  match xs:
    case []:
      Nil{}
    case +x <> t:
      Con{B{x, [x, (x + 1 : U32)]}, bs(t)}

def ysum(xs: List<&2, U32>) -> U32:
  match xs:
    case []:
      0
    case +x <> t:
      (x + ysum(t) : U32)

def b.out(xs: List<&1, B>) -> List<&2, U32>:
  match xs:
    case Nil{}:
      []
    case Con{x, t}:
      B{+l, ys} = x
      l <> (ysum(ys) <> b.out(t))

def bt.ys(r: List<&1, B> & U32) -> List<&2, U32>:
  (ys, n) = r
  b.out(ys)

def bt.n(r: List<&1, B> & U32) -> U32:
  (ys, n) = r
  n

def bt_list(xs: List<&2, U32>) -> List<&2, U32>:
  bt.ys(bt(bs(xs), 0))

def bt_count(xs: List<&2, U32>) -> U32:
  bt.n(bt(bs(xs), 0))
