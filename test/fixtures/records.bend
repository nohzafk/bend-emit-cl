import Base

# Records kept in values: the Pair Values Pass takes an `is Data` record with one
# constructor apart as it does a pair, so a record made by one def and read by the
# next is no struct in between.

# A 64-bit word as two halves.
type W is Data:
  W{hi: U32, lo: U32}

def w.xor(a: W, b: W) -> W:
  match a b:
    case W{ah, al} W{bh, bl}:
      W{U32.xor(ah, bh), U32.xor(al, bl)}

def w.add.of(+ah: U32, +bh: U32, +al: U32, +lo: U32) -> W:
  W{(ah + bh + Bool.pick(U32, U32.is_lt(lo, al), 1, 0) : U32), lo}

def w.add(a: W, b: W) -> W:
  match a b:
    case W{+ah, +al} W{+bh, +bl}:
      w.add.of(ah, bh, al, (al + bl : U32))

def w.swap(a: W) -> W:
  match a:
    case W{h, l}:
      W{l, h}

def w.fold(o: W) -> U32:
  W{+hi, +lo} = o
  (hi + (lo * 3 : U32) : U32)

# A record made by one def and read by the next, three defs deep.
def chain(+a: U32, +b: U32, +c: U32) -> U32:
  w.fold(w.add(w.xor(W{a, b}, W{c, a}), w.swap(W{b, c})))

# One of two records, each made in its arm.
def pick(+c: Bool, +a: U32, +b: U32) -> U32:
  w.fold(Bool.pick(W, c, w.swap(W{a, b}), w.add(W{a, b}, W{b, b})))

# A record of records: four words, read and made again each round.
type Q is Data:
  Q{v0: W, v1: W, v2: W, v3: W}

def q.round(s: Q) -> Q:
  Q{v0, +v1, v2, +v3} = s
  +a0 = w.add(v0, v1)
  +a2 = w.add(v2, v3)
  Q{a0, w.xor(v1, a0), w.swap(a2), w.xor(v3, a2)}

def q.sum(s: Q) -> U32:
  Q{v0, v1, v2, v3} = s
  w.fold(w.xor(w.xor(v0, v1), w.xor(v2, v3)))

def rounds.go(n: Nat, s: Q) -> Q:
  match n:
    case 0n:
      s
    case 1n+p:
      rounds.go(p, q.round(s))

def rounds(n: Nat, +a: U32, +b: U32) -> U32:
  q.sum(rounds.go(n, Q{W{a, b}, W{b, a}, W{1, a}, W{b, 2}}))

# A record a loop carries, handed back in a pair beside a count.
def acc.go(n: Nat, +i: U32, h: W) -> U32 & W:
  match n:
    case 0n:
      (i, h)
    case 1n+p:
      acc.go(p, (i + 1 : U32), w.add(w.xor(h, W{0, i}), W{i, 7}))

def acc.out(r: U32 & W) -> U32:
  (i, h) = r
  (i + w.fold(h) : U32)

def acc(n: Nat, +a: U32) -> U32:
  acc.out(acc.go(n, 0, W{a, 1}))

# A record passed on whole: only the last def reads its fields, and no def on the
# way makes a struct.
def via.last(a: W, b: W) -> U32:
  w.fold(w.xor(a, b))

def via.mid(a: W, b: W) -> U32:
  via.last(b, a)

def via(+a: U32, +b: U32) -> U32:
  via.mid(W{a, b}, w.swap(W{b, 3}))

# A def that hands a record to itself whole and goes on with the answer: taken apart because it is.
def climb(n: Nat, +a: W) -> U32:
  match n:
    case 0n:
      w.fold(a)
    case 1n+p:
      (w.fold(a) + climb(p, a) : U32)

def climbs(n: Nat, +a: U32) -> U32:
  climb(n, W{a, 9})

# A loop that sets one record parameter to the other keeps both whole.
def spin(n: Nat, a: W, +b: W) -> U32:
  match n:
    case 0n:
      w.fold(w.xor(a, w.swap(b)))
    case 1n+p:
      spin(p, b, w.add(a, b))

def spins(n: Nat, +a: U32) -> U32:
  spin(n, W{a, 5}, W{7, a})

# A record whole as a field of a record made: where the def ends, and as an
# argument that is taken apart.
def q.set(s: Q, +w: W) -> Q:
  Q{v0, v1, v2, v3} = s
  Q{w, v1, w.xor(v2, v0), v3}

def q.of(+a: W, +b: W) -> U32:
  q.sum(q.set(Q{a, b, b, a}, w.swap(b)))

def fields(+a: U32, +b: U32) -> U32:
  q.of(W{a, b}, w.add(W{b, a}, W{1, 1}))

# A record with one field.
type One is Data:
  One{x: U32}

def one.inc(o: One) -> One:
  One{+x} = o
  One{(x + 1 : U32)}

def one.get(o: One) -> U32:
  One{x} = o
  x

def one(+a: U32) -> U32:
  one.get(one.inc(one.inc(One{a})))

# A record used whole stays a struct: in a list, and in the hands of the host.
def whole.sum(xs: List<&2, W>, +acc: U32) -> U32:
  match xs:
    case Nil{}:
      acc
    case Con{x, rest}:
      whole.sum(rest, (acc + w.fold(x) : U32))

def whole(+a: U32, +b: U32) -> U32:
  whole.sum(Con{w.swap(W{a, b}), Con{w.add(W{a, b}, W{b, a}), Nil{}}}, 0)

# A record passed on to a def that keeps it whole is a struct in both.
def kept.last(a: W, xs: List<&2, W>) -> List<&2, W>:
  Con{a, xs}

def kept.mid(a: W) -> List<&2, W>:
  kept.last(a, Nil{})

def kept(+a: U32, +b: U32) -> U32:
  whole.sum(kept.mid(w.swap(W{a, b})), 1)

def host(+a: U32, +b: U32) -> W:
  w.add(W{a, b}, W{b, 1})

# A mutual loop (@unsafe: Bend checks defs in file order) whose two defs take
# records of different types in the same argument slot: a slot is taken apart
# only as the record type it holds in every def of the loop.
type P is Data:
  P{x: U32}

@unsafe
def mixed.f(n: Nat, w: W) -> P & U32:
  match n:
    case 0n:
      W{h, l} = w
      (P{h}, l)
    case 1n+p:
      W{h, l} = w
      mixed.g(p, P{(h + l : U32)})

@unsafe
def mixed.g(n: Nat, q: P) -> P & U32:
  match n:
    case 0n:
      (q, 7)
    case 1n+p:
      mixed.f(p, W{3, 4})

def mixed.out(r: P & U32) -> U32:
  (p, l) = r
  P{x} = p
  (x + l : U32)

def mixed(n: Nat, +a: U32) -> U32:
  mixed.out(mixed.f(n, W{a, 1}))

# A record of more fields than the alphabet has letters, through a loop with frames.
type Wide is Data:
  Wide{x0: U32, x1: U32, x2: U32, x3: U32, x4: U32, x5: U32, x6: U32, x7: U32, x8: U32, x9: U32, x10: U32, x11: U32, x12: U32, x13: U32, x14: U32, x15: U32, x16: U32, x17: U32, x18: U32, x19: U32, x20: U32, x21: U32, x22: U32, x23: U32, x24: U32, x25: U32, x26: U32, x27: U32}

def wide.step(r: Wide) -> Wide:
  Wide{x0, x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12, x13, x14, x15, x16, x17, x18, x19, x20, x21, x22, x23, x24, x25, x26, x27} = r
  Wide{x0, x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12, x13, x14, x15, x16, x17, x18, x19, x20, x21, x22, x23, x24, x25, (x26 + 1 : U32), x27}

def wide.f(n: Nat) -> Wide:
  match n:
    case 0n:
      Wide{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27}
    case 1n+p:
      wide.step(wide.f(p))

def wide.sum(r: Wide) -> U32:
  Wide{x0, x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12, x13, x14, x15, x16, x17, x18, x19, x20, x21, x22, x23, x24, x25, x26, x27} = r
  (x26 + x27 : U32)

def wide(n: Nat) -> U32:
  wide.sum(wide.f(n))

# A record whose field's type is decided by an index: it is not taken apart.
def Idx.Field(n: Nat) -> Data:
  match n:
    case 0n: U32
    case 1n+p: +Sigma<U32, _ => U32>

type Idx<-n: Nat> is Data:
  Idx{x: Idx.Field(n)}

def idx.count(r: Idx<1n>) -> U32:
  Idx{p} = r
  (x, y) = p
  x

def idx.read(r: Idx<0n>) -> U32:
  Idx{x} = r
  x

def idx.mk(x: U32) -> Idx<0n>:
  Idx{x}

def idx.relay(x: U32) -> Idx<0n>:
  p = idx.mk(x)
  q = p
  q

def idx(+a: U32) -> U32:
  ((idx.count(Idx{(a, 0)}) + idx.read(idx.relay(20)) : U32) + idx.read(Idx{a}) : U32)
