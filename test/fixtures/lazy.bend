import Base

def pick_nat(cond: Bool, a: Nat, b: Nat) -> Nat:
  match cond:
    case True{}:
      a
    case False{}:
      b

def pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, pow2(p))

# The sink pass places each argument to pick_nat in the arm that reads it.
def lazy_choice(flag: Bool, +n: Nat) -> Nat:
  pick_nat(flag, (n + 1n : Nat), pow2(n))

# The reject arm returns zero; the other arm increments acc in a constant-stack loop.
def tail_acc(reject: Bool, n: Nat, acc: Nat) -> Nat:
  match reject:
    case True{}:
      0n
    case False{}:
      match n:
        case 0n:
          acc
        case 1n+p:
          tail_acc(False{}, p, (acc + 1n : Nat))

# A recursive call in an argument to a helper that returns a constant.
def unread_arg(x: U32) -> U32:
  7

def again(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      unread_arg(again(p))

# The base case returns k; each round adds k to an accumulator.
def late_k.go(n: Nat, k: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      k
    case 1n+p:
      late_k.go(p, 0n, Nat.add(acc, k))

def late_k(n: Nat, k: Nat) -> Nat:
  late_k.go(n, k, 0n)

# The successor arm reconstructs the matched Nat to compute the next round's accumulator.
def self_read.go(n: Nat, stop: Bool, acc: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+p:
      match stop:
        case True{}:
          0n
        case False{}:
          match acc:
            case 0n:
              self_read.go(p, True{}, 0n)
            case 1n+q:
              self_read.go(p, True{}, pow2(Nat.min(Succ{q}, 47n)))

def self_read(n: Nat, k: Nat) -> Nat:
  self_read.go(n, False{}, Nat.add(k, 1n))

# An arm passes a matched value to drop_x.keep, which selects it when c is true.
def drop_x.keep(c: Bool, x: Bool) -> Bool:
  match c:
    case True{}:
      x
    case False{}:
      False{}

def drop_x(c: Bool, p: Nat, d: Bool) -> Bool:
  match c:
    case False{}:
      False{}
    case True{}:
      match p:
        case 0n:
          False{}
        case 1n+q:
          drop_x.keep(d, Nat.is_lt(Succ{q}, 8n))

# A def that takes a pair's grade as a parameter, called at a grade: the pair fits.
def grade_same(a, -A: Kind(a), p: Sigma<a, a, A, _ => A>) -> Sigma<a, a, A, _ => A>:
  p

def grade_sum(p: Sigma<&2, &2, U32, _ => U32>) -> U32:
  Tuple{a, b} = p
  (a + b : U32)

def grade_use(x: U32, y: U32) -> U32:
  grade_sum(grade_same(&2, U32, Tuple{x, y}))

# A round takes a record apart and uses its field to compute the next record.
type LR is Data:
  LR{n: Nat}

def rec_read.boom(r: LR) -> LR:
  LR{n} = r
  LR{pow2(Nat.min(n, 47n))}

def rec_read.go(n: Nat, stop: Bool, acc: LR) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+p:
      match stop:
        case True{}:
          0n
        case False{}:
          LR{x} = acc
          rec_read.go(p, True{}, rec_read.boom(LR{x}))

def rec_read(n: Nat, x: Nat) -> Nat:
  rec_read.go(n, False{}, LR{Nat.add(x, 1n)})

# The match reconstructs a record and passes it to a helper that selects by c.
def self_pass.get(x: LR) -> Nat:
  LR{n} = x
  n

def self_pass.keep(c: Bool, x: LR) -> Nat:
  match c:
    case False{}:
      0n
    case True{}:
      self_pass.get(x)

def self_pass.go(c: Bool, d: Bool, acc: LR) -> Nat:
  match c:
    case False{}:
      0n
    case True{}:
      LR{n} = acc
      self_pass.keep(d, LR{n})

def self_pass(c: Bool, d: Bool, k: Nat) -> Nat:
  self_pass.go(c, d, LR{Nat.add(k, 1n)})

# Half of an Array is a copy: it is made in the one arm that reads it, after the test of c.
def late_half.first(a: Array<U32>) -> U32:
  match a:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      late_half.first(l)

def late_half.choose(a: Array<U32>, c: Bool) -> U32:
  match a:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      match c:
        case False{}:
          0
        case True{}:
          late_half.first(l)

def late_half(v: U32, c: Bool) -> U32:
  late_half.choose(Array.new(U32, 2n, v), c)

# conformance: skip big -- Bend can return 2 from big.of when 2^k exceeds the Lisp Nat cap
def big.of(x: Nat) -> U32:
  match x:
    case 0n:
      1
    case 1n+p:
      2

def big(k: Nat) -> U32:
  big.of(pow2(k))

# The result reads the count after a million successive increments.
def round_j.go(n: Nat, stop: Bool, i: U32) -> U32:
  match n:
    case 0n:
      i
    case 1n+p:
      match stop:
        case True{}:
          0
        case False{}:
          round_j.go(p, False{}, (i + 1 : U32))

def round_j(n: Nat) -> U32:
  round_j.go(n, False{}, big(3n))

# The choice that supplies the next count refers to the current count in one arm only.
def round_q.go(n: Nat, i: U32) -> U32:
  match n:
    case 0n:
      i
    case 1n+p:
      round_q.go(p, Bool.pick(U32, U32.is_eq(1, 2), (i + 1 : U32), 5))

def round_q(n: Nat) -> U32:
  round_q.go(Succ{n}, big(3n))

# Two accumulators: round_x adds one into the other and resets it; round_y builds each from the other.
def one(n: Nat) -> U32:
  match n:
    case 0n:
      1
    case 1n+p:
      one(p)

def round_x.go(n: Nat, f: Bool, a: U32, b: U32) -> U32:
  match n:
    case 0n:
      match f:
        case True{}:
          a
        case False{}:
          b
    case 1n+p:
      match f:
        case True{}:
          round_x.go(p, False{}, 1, (b + a : U32))
        case False{}:
          round_x.go(p, True{}, (a + b : U32), 1)

def round_x(n: Nat) -> U32:
  round_x.go(n, True{}, one(1n), one(1n))

def round_y.go(n: Nat, f: Bool, a: U32, b: U32) -> U32:
  match n:
    case 0n:
      match f:
        case True{}:
          a
        case False{}:
          b
    case 1n+p:
      round_y.go(p, f, (b + 1 : U32), (a + 1 : U32))

def round_y(n: Nat) -> U32:
  round_y.go(n, True{}, one(1n), one(1n))

# Three: a from b, b is c as it is, c from a.
def round_w.go(n: Nat, f: Bool, a: U32, b: U32, c: U32) -> U32:
  match n:
    case 0n:
      match f:
        case True{}:
          a
        case False{}:
          c
    case 1n+p:
      round_w.go(p, f, (b + 1 : U32), c, (a + 1 : U32))

def round_w(n: Nat) -> U32:
  round_w.go(n, True{}, one(1n), one(1n), one(1n))

# A round passes the accumulator unchanged to a helper that reads it.
def round_keep(x: U32, n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      match p:
        case 0n:
          (x + 1 : U32)
        case 1n+q:
          round_keep(x, p)

def round_z.go(n: Nat, stop: Bool, acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      match stop:
        case True{}:
          0
        case False{}:
          round_z.go(p, stop, round_keep(acc, 2n))

def round_z(n: Nat) -> U32:
  round_z.go(n, False{}, one(1n))

def round_of_fields.next(a: Nat, b: Nat, k: Nat) -> Nat:
  match k:
    case 0n:
      Nat.add(a, b)
    case 1n+p:
      round_of_fields.next(a, b, p)

# Fuel can run out without a read of the pair. Each live round takes the pair apart,
# adds its count to the sum, and computes the next count from its fields.
def round_of_fields.go(n: Nat, r: Nat & Nat, sum: Nat) -> Nat:
  match n:
    case 0n:
      sum
    case 1n+p:
      (+a, +b) = r
      round_of_fields.go(p, (round_of_fields.next(a, b, 2n), b), Nat.add(sum, a))

def round_of_fields(n: Nat) -> Nat:
  round_of_fields.go(n, (1n, 1n), 0n)

# Each round computes both a and d from the current a.
def round_v.go(n: Nat, f: Bool, +a: U32, d: U32) -> U32:
  match n:
    case 0n:
      match f:
        case True{}:
          a
        case False{}:
          d
    case 1n+p:
      round_v.go(p, f, (a + 1 : U32), (a + 2 : U32))

def round_v(n: Nat) -> U32:
  round_v.go(n, False{}, one(1n), one(1n))

# The emitter lowers Nat.sub, Nat.mul and Nat.min with a zero-first branch.
def zero_first(+a: Nat) -> Nat:
  Nat.add(Nat.sub(a, pow2(60n)), Nat.add(Nat.mul(a, pow2(60n)), Nat.min(a, pow2(60n))))

def round_s.go(n: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      acc
    case 1n+p:
      round_s.go(p, Nat.sub(0n, acc))

def round_s(n: Nat) -> Nat:
  round_s.go(Succ{n}, pow2(3n))
