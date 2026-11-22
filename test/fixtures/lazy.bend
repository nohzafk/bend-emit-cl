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

# The unselected branch would overflow the 2^48-1 Nat immediate limit if
# evaluated strictly; lazy parameter inference skips it when flag is True.
def lazy_choice(flag: Bool, +n: Nat) -> Nat:
  pick_nat(flag, (n + 1n : Nat), pow2(n))

# `acc` is ignored on reject=True, so strictness analysis marks it lazy;
# accumulator optimization keeps self-referential tail updates eager so
# 50,000 iterations run in O(1) stack rather than building a 50k thunk chain.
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

# A def that calls itself in an argument its callee never reads. The call that goes round
# is delayed, and the analysis settles: again's own cost is not part of again's cost.
def unread_arg(x: U32) -> U32:
  7

def again(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      unread_arg(again(p))

# k is needed only when n is 0: the other arm adds it to an accumulator the result never
# reads, so k stays lazy.
def late_k.go(n: Nat, k: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      k
    case 1n+p:
      late_k.go(p, 0n, Nat.add(acc, k))

def late_k(n: Nat, k: Nat) -> Nat:
  late_k.go(n, k, 0n)

# The matched value read in an arm of a match on a lazy accumulator (Succ{q} is acc again) is
# a value at hand, not a read of the last round's thunk: the argument stays a thunk, and the
# next round, which stops, never computes 2^(200+acc).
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
              self_read.go(p, True{}, pow2(Nat.add(200n, Succ{q})))

def self_read(n: Nat, k: Nat) -> Nat:
  self_read.go(n, False{}, Nat.add(k, 1n))

# drop_x.keep reads x only when c is true, so x is lazy; its one caller passes a value that
# is cheap inside the arm of the match on p, so x never holds a thunk.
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

# The same with a record: the make of acc's field is acc's matched value, a value at hand.
type LR is Data:
  LR{n: Nat}

def rec_read.boom(r: LR) -> LR:
  LR{n} = r
  LR{pow2(Nat.add(200n, n))}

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

# The matched value passed on as it is to a parameter that never holds a thunk: it is the
# value, not the parameter the match is on.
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

# What a round computes from its own lazy parameter is computed in that round, so no round's
# thunk is on the last round's. round_j reads the count at the end of a million rounds, begun
# from a thunk. round_q's argument reads the count on one side of a choice only, and the side
# taken does not: the thunk the count began as is never forced.
# conformance: skip big -- from k = 48 on 2^k is past the Nat cap, and bend's runner does not compute it
def big.of(x: Nat) -> U32:
  match x:
    case 0n:
      1
    case 1n+p:
      2

def big(k: Nat) -> U32:
  big.of(pow2(k))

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

def round_q.go(n: Nat, i: U32) -> U32:
  match n:
    case 0n:
      i
    case 1n+p:
      round_q.go(p, Bool.pick(U32, U32.is_eq(1, 2), (i + 1 : U32), 5))

def round_q(n: Nat) -> U32:
  round_q.go(Succ{n}, big(60n))

# Two accumulators, each made from the other. round_x's rounds add one into the other and
# start that one again. round_y's give each the other's count: a thunk for one would hold the
# other's last one, so each is computed in the round. The first values are thunks.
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

# The accumulator goes on as it is to a lazy parameter of a call, which reads it at the
# end: the argument names it, and is computed in the round.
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

# d is made from a each round, and a from itself only: a thunk for d holds a value a round
# computed, not a thunk of a round before.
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

# Nat.sub, Nat.mul and Nat.min give 0n for a first operand of 0n and do not read the second:
# zero_first(0n) never computes 2^60, and round_s's accumulator never reads the one it began as.
def zero_first(+a: Nat) -> Nat:
  Nat.add(Nat.sub(a, pow2(60n)), Nat.add(Nat.mul(a, pow2(60n)), Nat.min(a, pow2(60n))))

def round_s.go(n: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      acc
    case 1n+p:
      round_s.go(p, Nat.sub(0n, acc))

def round_s(n: Nat) -> Nat:
  round_s.go(Succ{n}, pow2(60n))
