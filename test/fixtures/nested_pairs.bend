import Base

# Pairs nested in pairs: A & B & C is (A, (B, C)). The Pair Values Pass takes a
# pair apart to every depth its uses allow, so the loops below make no tuple per
# round.

def fill.go(n: Nat, a: Array<U32>, +i: U32) -> Array<U32>:
  match n:
    case 0n:
      a
    case 1n+p:
      fill.go(p, Array.set(U32, a, i, (i * 3 : U32)), (i + 1 : U32))

def fill(n: Nat) -> Array<U32>:
  fill.go(n, Array.new(U32, 4n, 0), 0)

# A loop whose parameter is a triple, refilled each round by a function that
# returns a triple: the array, the element and whether to go on.
def cls(r: Array<U32> & U32) -> Array<U32> & U32 & Bool:
  (a, +c) = r
  (a, c, U32.is_lt(c, 40))

def scan.go(g: Nat, r: Array<U32> & U32 & Bool, +i: U32, +acc: U32) -> Array<U32> & U32 & U32:
  match g:
    case 0n:
      (a, c, more) = r
      (a, i, (acc + c : U32))
    case 1n+h:
      (a, c, more) = r
      match more:
        case True{}:
          scan.go(h, cls(Array.get(U32, a, (i + 1 : U32))), (i + 1 : U32), (acc + c : U32))
        case False{}:
          (a, i, acc)

def scan.sum(r: Array<U32> & U32 & U32) -> U32:
  (a, i, s) = r
  (i + s : U32)

def scan(n: Nat, k: Nat) -> U32:
  scan.sum(scan.go(k, cls(Array.get(U32, fill(n), 0)), 0, 0))

# A triple returned and taken apart by the caller, and handed back whole to the
# public function.
def sort3.of(lt: Bool, +a: U32, +b: U32) -> U32 & U32 & U32:
  match lt:
    case True{}:
      (a, b, (b - a : U32))
    case False{}:
      (b, a, (a - b : U32))

def sort3(+a: U32, +b: U32) -> U32 & U32 & U32:
  sort3.of(U32.is_lt(a, b), a, b)

def spread3.of(r: U32 & U32 & U32) -> U32:
  (lo, hi, d) = r
  ((hi - lo : U32) + d : U32)

def spread3(a: U32, b: U32) -> U32:
  spread3.of(sort3(a, b))

# A & B & C & D, carried round a loop.
def quad.next(+i: U32, a: U32, +b: U32, c: U32, d: U32) -> U32 & U32 & U32 & U32:
  (b, c, d, ((a + b : U32) + i : U32))

def quad.go(n: Nat, q: U32 & U32 & U32 & U32, +i: U32) -> U32:
  match n:
    case 0n:
      (a, b, c, d) = q
      (((a + b : U32) + c : U32) + d : U32)
    case 1n+p:
      (a, b, c, d) = q
      quad.go(p, quad.next(i, a, b, c, d), (i + 1 : U32))

def quad(n: Nat, +x: U32) -> U32:
  quad.go(n, quad.next(0, x, 1, 2, 3), 1)

# A pair whose first component is a pair.
def left.next(x: U32, y: U32, +c: U32) -> (U32 & U32) & U32:
  ((y, (x + c : U32)), (c + 1 : U32))

def left.go(n: Nat, r: (U32 & U32) & U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (ab, c) = r
      (x, y) = ab
      ((acc + x : U32) + (y + c : U32) : U32)
    case 1n+p:
      (ab, c) = r
      (+x, y) = ab
      left.go(p, left.next(x, y, c), (acc + x : U32))

def left(n: Nat, +x: U32) -> U32:
  left.go(n, left.next(x, 1, 2), 0)

# A triple carried round a loop in a parameter that only some rounds read, and
# the base case never does: the first round may hold a thunk.
def tri.mk(k: Nat, x: U32) -> U32 & U32 & U32:
  match k:
    case 0n:
      (x, 1, 2)
    case 1n+p:
      tri.mk(p, (x + 1 : U32))

def lazy3.go(n: Nat, read: Bool, r: U32 & U32 & U32, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      match read:
        case True{}:
          (+a, +b, c) = r
          lazy3.go(p, False{}, (b, c, (a + b : U32)), (acc + a : U32))
        case False{}:
          lazy3.go(p, True{}, r, acc)

def lazy3(+n: Nat, +x: U32) -> U32:
  lazy3.go(n, True{}, tri.mk(n, x), 0)

# A mutual loop (@unsafe: Bend checks defs in file order): both arms hold a
# triple in the same slot.
def tri.next(a: U32, b: U32, c: U32) -> U32 & U32 & U32:
  (c, a, (b + 1 : U32))

@unsafe
def ping(n: Nat, r: U32 & U32 & U32) -> U32:
  match n:
    case 0n:
      (a, b, c) = r
      ((a + b : U32) + c : U32)
    case 1n+p:
      (a, b, c) = r
      pong(p, tri.next(a, b, c))

@unsafe
def pong(n: Nat, s: U32 & U32 & U32) -> U32:
  match n:
    case 0n:
      (a, b, c) = s
      ((a * b : U32) + c : U32)
    case 1n+p:
      (a, +b, c) = s
      ping(p, tri.next(c, (a + b : U32), b))

def mutual(n: Nat, +x: U32) -> U32:
  ping(n, tri.next(x, 1, 2))

# A mutual loop whose arms hold a triple and a pair in the same slot: its
# component is no pair in one arm, so the slot is taken apart one level only.
@unsafe
def mixa(n: Nat, r: U32 & U32 & U32) -> U32:
  match n:
    case 0n:
      (a, b, c) = r
      ((a + b : U32) + c : U32)
    case 1n+p:
      (a, b, c) = r
      mixb(p, ((a + c : U32), b))

@unsafe
def mixb(n: Nat, s: U32 & U32) -> U32:
  match n:
    case 0n:
      (a, b) = s
      (a * b : U32)
    case 1n+p:
      (a, b) = s
      mixa(p, tri.next(a, b, 3))

def mixed(n: Nat, +x: U32) -> U32:
  mixa(n, tri.next(x, 1, 2))

# A nested pair kept whole in one branch and taken apart in another: its second
# component is passed on whole, so it stays a tuple.
def keep.sum(t: U32 & U32) -> U32:
  (x, y) = t
  (x + y : U32)

def keep.go(n: Nat, r: U32 & U32 & U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, t) = r
      (acc + keep.sum(t) : U32)
    case 1n+p:
      (+a, b, c) = r
      keep.go(p, tri.next(a, b, c), (acc + a : U32))

def keep(n: Nat, +x: U32) -> U32:
  keep.go(n, tri.next(x, 1, 2), 0)

# A nested pair's component handed back whole: the loop returns it, and the
# public function returns it as it is.
def tail.go(n: Nat, r: U32 & U32 & U32) -> U32 & U32:
  match n:
    case 0n:
      (a, t) = r
      t
    case 1n+p:
      (a, b, c) = r
      tail.go(p, tri.next(a, b, c))

def tail(n: Nat, +x: U32) -> U32 & U32:
  tail.go(n, tri.next(x, 1, 2))

def tail.add(t: U32 & U32) -> U32:
  (u, v) = t
  (u + v : U32)

def tail_sum(n: Nat, +x: U32) -> U32:
  tail.add(tail.go(n, tri.next(x, 1, 2)))
# A loop entered with one pair made at the call and one held whole: the round that makes the
# second goes on in the twin that takes both apart.
def hop.go(n: Nat, a: U32 & U32, b: U32 & U32) -> U32:
  match n:
    case 0n:
      (x, y) = a
      (z, w) = b
      ((x + y : U32) + (z * w : U32) : U32)
    case 1n+p:
      (x, y) = a
      (z, w) = b
      hop.go(p, (y, (x + 1 : U32)), (w, (z + 2 : U32)))

def hop.with(n: Nat, +x: U32, b: U32 & U32) -> U32:
  hop.go(n, (x, 1), b)

def hop.pair(+x: U32) -> U32 & U32:
  match x:
    case 0:
      (1, 2)
    case _:
      (x, 3)

def hop(n: Nat, +x: U32) -> U32:
  hop.with(n, x, hop.pair(x))

# Keep this a loop of several defs.
def keep_ping_pong_mutual(n: Nat, x: U32) -> U32:
  pong(n, tri.next(x, 1, 2))

# Keep this a loop of several defs.
def keep_mixa_mixb_mutual(n: Nat, x: U32) -> U32:
  mixb(n, (x, 2))

# conformance: nat-max 64 keep_ping_pong_mutual keep_mixa_mixb_mutual
