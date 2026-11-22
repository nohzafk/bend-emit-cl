import Base

# Defs for --report: for each of the passes it covers (eager arguments, pair
# splitting, record reuse), a def where the pass applies and one for each
# condition that stops it. test/emit-cl.test.ts holds the lines each gives.
# conformance: nat-max 1000

# ---- eager arguments ----

def deep(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (deep(p) + 1 : U32)

def keep.ok(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# A cheap argument: computed before the call, so keep.ok's x is never a thunk.
def e.ok(c: Bool, +k: U32) -> U32:
  keep.ok(c, (k + 1 : U32))

def keep.call(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

def e.call(c: Bool, n: Nat) -> U32:
  keep.call(c, deep(n))

def keep.nat(c: Bool, x: Nat) -> Nat:
  match c:
    case True{}:
      x
    case False{}:
      0n

def e.nat(c: Bool, +n: Nat) -> Nat:
  keep.nat(c, (n + 1n : Nat))

def keep.str(c: Bool, x: String) -> String:
  match c:
    case True{}:
      x
    case False{}:
      ""

def e.str(c: Bool, s: String) -> String:
  keep.str(c, String.append(s, "!"))

def keep.arr(c: Bool, x: Array<U32>) -> Array<U32>:
  match c:
    case True{}:
      x
    case False{}:
      Array.new(U32, 1n, 0)

def e.arr(c: Bool, +k: U32) -> Array<U32>:
  keep.arr(c, Array.new(U32, 2n, k))

def keep.f32(c: Bool, x: Bool) -> Bool:
  match c:
    case True{}:
      x
    case False{}:
      False{}

def e.f32(c: Bool, f: F32) -> Bool:
  keep.f32(c, F32.is_lt(f, 1.0))

def keep.force(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# y gets a thunk (deep(n)), so (y + 1) forces one: no cheap argument.
def pass.force(c: Bool, y: U32) -> U32:
  keep.force(c, (y + 1 : U32))

def e.force(c: Bool, n: Nat) -> U32:
  pass.force(c, deep(n))

def keep.var(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# y may hold a thunk and is passed on as it is.
def pass.var(c: Bool, y: U32) -> U32:
  keep.var(c, y)

def e.var(c: Bool, n: Nat) -> U32:
  pass.var(c, deep(n))

def keep.big(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

def e.big(c: Bool, +k: U32) -> U32:
  keep.big(c, ((((((((((((((((((((((((((((((k * 2 : U32) + (k * 3 : U32) : U32) + (k * 4 : U32) : U32) + (k * 5 : U32) : U32) + (k * 6 : U32) : U32) + (k * 7 : U32) : U32) + (k * 8 : U32) : U32) + (k * 9 : U32) : U32) + (k * 10 : U32) : U32) + (k * 11 : U32) : U32) + (k * 12 : U32) : U32) + (k * 13 : U32) : U32) + (k * 14 : U32) : U32) + (k * 15 : U32) : U32) + (k * 16 : U32) : U32) + (k * 17 : U32) : U32) + (k * 18 : U32) : U32) + (k * 19 : U32) : U32) + (k * 20 : U32) : U32) + (k * 21 : U32) : U32) + (k * 22 : U32) : U32) + (k * 23 : U32) : U32) + (k * 24 : U32) : U32) + (k * 25 : U32) : U32) + (k * 26 : U32) : U32) + (k * 27 : U32) : U32) + (k * 28 : U32) : U32) + (k * 29 : U32) : U32) + (k * 30 : U32) : U32) + (k * 31 : U32) : U32))

def keep.div(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

def e.div(c: Bool, +k: U32) -> U32:
  keep.div(c, (k / 3 : U32))

def keep.clo(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

def e.clo.of(c: Bool, f: U32 -> U32, +k: U32) -> U32:
  keep.clo(c, f(k))

def e.clo(c: Bool, +k: U32) -> U32:
  e.clo.of(c, (x: U32) => (x + 1 : U32), k)

# ---- pair splitting ----

def p.sum(r: U32 & U32) -> U32:
  (a, b) = r
  (a + b : U32)

def p.mk(+a: U32, +b: U32) -> U32 & U32:
  ((a + 1 : U32), b)

# p.sum takes the pair p.mk makes apart, and p.mk hands it back as two values.
def p.use(+a: U32) -> U32:
  p.sum(p.mk(a, a))

# r is passed on whole.
def p.whole(r: U32 & U32) -> U32:
  p.sum(r)

def p.wholeuse(+a: U32) -> U32:
  p.whole(p.mk(a, 2))

# r is put into a pair.
def p.nest(r: U32 & U32, +k: U32) -> U32 & U32 & U32:
  (k, r)

def p.nest.sum(t: U32 & U32 & U32) -> U32:
  (x, y) = t
  (u, v) = y
  ((x + u : U32) + v : U32)

def p.nestuse(+a: U32) -> U32:
  p.nest.sum(p.nest(p.mk(a, a), a))

# Called only from outside: no call passes it a pair made at the call.
def p.outer(r: U32 & U32) -> U32:
  (a, b) = r
  (a * b : U32)

# Hands back the pair it was given: no end makes a pair.
def p.pass(r: U32 & U32) -> U32 & U32:
  r

# Returns a pair to the caller from outside only.
def p.mkpub(+a: U32) -> U32 & U32:
  (a, (a * 2 : U32))

# A loop whose pair parameter r is unused when n is 0: a lazy parameter, whose
# argument (a call of deep) is no cheap one, so the loop sets it to a thunk.
def p.lz.go(n: Nat, r: U32 & U32, +m: Nat, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+k:
      (a, b) = r
      p.lz.go(k, (deep(m), 0), m, (acc + a : U32))

def p.lz(n: Nat, +x: U32) -> U32:
  p.lz.go(n, (x, x), 3n, 0)

type PH is Type:
  PH{p: U32 & U32}

# r is stored in a record.
def p.rec(r: U32 & U32) -> PH:
  PH{r}

def p.rec.sum(h: PH) -> U32:
  PH{r} = h
  p.sum(r)

def p.recuse(+a: U32) -> U32:
  p.rec.sum(p.rec(p.mk(a, a)))

# Twins of p.cap are made for the calls below in turn, each taking apart the
# pairs made at its call: after 8, the last call's twin is refused.
def p.cap(r0: U32 & U32, r1: U32 & U32, r2: U32 & U32, r3: U32 & U32, r4: U32 & U32) -> U32:
  (a, b) = r0
  (c, d) = r1
  (e, f) = r2
  (g, h) = r3
  (i, j) = r4
  ((((a + c : U32) + e : U32) + g : U32) + i : U32)

def p.cap1(+x: U32, s1: U32 & U32, s2: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap((x, x), s1, s2, s3, s4)

def p.cap2(+x: U32, s0: U32 & U32, s2: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap(s0, (x, x), s2, s3, s4)

def p.cap3(+x: U32, s0: U32 & U32, s1: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap(s0, s1, (x, x), s3, s4)

def p.cap4(+x: U32, s0: U32 & U32, s1: U32 & U32, s2: U32 & U32, s4: U32 & U32) -> U32:
  p.cap(s0, s1, s2, (x, x), s4)

def p.cap5(+x: U32, s2: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap((x, x), (x, x), s2, s3, s4)

def p.cap6(+x: U32, s1: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap((x, x), s1, (x, x), s3, s4)

def p.cap7(+x: U32, s1: U32 & U32, s2: U32 & U32, s4: U32 & U32) -> U32:
  p.cap((x, x), s1, s2, (x, x), s4)

def p.cap8(+x: U32, s0: U32 & U32, s3: U32 & U32, s4: U32 & U32) -> U32:
  p.cap(s0, (x, x), (x, x), s3, s4)

def p.cap9(+x: U32, s0: U32 & U32, s1: U32 & U32, s2: U32 & U32, s3: U32 & U32) -> U32:
  p.cap(s0, s1, s2, s3, (x, x))

# ---- record reuse ----

type W is Type:
  W{n: U32, w: U32}

# Takes o apart and makes a W: fills in o.
def w.bump(o: W) -> W:
  W{+n, +w} = o
  W{n, (w + 1 : U32)}

def w.mk(+n: U32, +w: U32) -> W:
  W{w, n}

# Ends in a call of a maker: hands o to its twin.
def w.via(o: W) -> W:
  W{+n, +w} = o
  w.mk(n, (w + 2 : U32))

# Reads o's fields only in one arm of a match.
def w.arm(c: Bool, o: W) -> W:
  match c:
    case True{}:
      W{+n, +w} = o
      W{w, n}
    case False{}:
      o

# Two records taken apart: only the first is filled in.
def w.two(o: W, q: W) -> W:
  W{+n, +w} = o
  W{+m, +v} = q
  W{(n + m : U32), (w + v : U32)}

def w.loop(k: Nat, o: W) -> W:
  match k:
    case 0n:
      o
    case 1n+p:
      w.loop(p, w.bump(o))

# Makes a W, but hands it to a loop, which makes none: no end makes one.
def w.toloop(k: Nat, o: W) -> W:
  W{+n, +w} = o
  w.loop(k, W{w, n})

def w.sum(o: W) -> U32:
  W{+n, +w} = o
  (n + w : U32)

def w.run(k: Nat, +a: U32, c: Bool) -> U32:
  w.sum(w.toloop(k, w.two(w.arm(c, w.via({W{a, 1} : W})), {W{2, a} : W})))
