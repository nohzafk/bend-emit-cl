import Base

# x is used only when c holds: a lazy parameter.
def keep(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# A body that is cheap, so a call of it is cheap too.
def inc(x: U32) -> U32:
  (x + 1 : U32)

# The only caller of keep passes a cheap argument, computed before the call:
# keep's x never holds a thunk.
def sum_keep(n: Nat, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      sum_keep(p, (acc + keep(U32.is_eq((acc .&. 1 : U32), 0), inc((acc * 3 : U32))) : U32))

# n rounds of recursion that is not a tail call.
def deep(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (deep(p) + 1 : U32)

def keep2(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# deep(n) is not cheap: keep2's x gets a thunk here, so it may hold one.
def guard(c: Bool, n: Nat) -> U32:
  keep2(c, deep(n))

def guard2(c: Bool, k: U32) -> U32:
  keep2(c, (k + 1 : U32))

def keep3(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      0

# y is read only in an argument computed before the call: that is no use of
# y, so y stays lazy and guard3's deep(n) is not run when c fails.
def pass(c: Bool, y: U32) -> U32:
  keep3(c, (y + 1 : U32))

def guard3(c: Bool, n: Nat) -> U32:
  pass(c, deep(n))

# bump's body is cheap while its x is read as a value. g passes x a thunk, so
# x is read through bforce and a call of bump is no longer cheap: keep4's
# argument stays a thunk, and deep(n) does not run when d fails.
def bump(c: Bool, x: U32) -> U32:
  match c:
    case True{}:
      (x + 1 : U32)
    case False{}:
      0

def keep4(d: Bool, x: U32) -> U32:
  match d:
    case True{}:
      x
    case False{}:
      0

def g(c: Bool, d: Bool, n: Nat) -> U32:
  keep4(d, bump(c, deep(n)))

# acc is lazy (unused when c fails). Its round argument passes acc on to acc_h's
# lazy x: it names acc, so it is computed in the round, and deep(m) runs each
# round that c fails, read or not.
def acc_h(c: Bool, x: U32, m: Nat) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      deep(m)

def acc_lp(n: Nat, +c: Bool, +m: Nat, acc: U32) -> U32:
  match n:
    case 0n:
      match c:
        case True{}:
          acc
        case False{}:
          0
    case 1n+p:
      acc_lp(p, c, m, acc_h(c, acc, m))

def acc_h5(c: Bool, x: U32, k: U32) -> U32:
  match c:
    case True{}:
      (x + k : U32)
    case False{}:
      k

# k is unused when n is 0 and c fails: lazy. The round's argument for acc names acc and is
# computed in the round; with c failing it reads k, and acc_main's deep(m) runs.
def acc_lp2(n: Nat, +c: Bool, +k: U32, acc: U32) -> U32:
  match n:
    case 0n:
      match c:
        case True{}:
          (acc + k : U32)
        case False{}:
          0
    case 1n+p:
      acc_lp2(p, c, 0, acc_h5(c, acc, k))

def acc_main(n: Nat, m: Nat) -> U32:
  acc_lp2(n, False{}, deep(m), 0)

def keepb(c: Bool, x: Bool) -> Bool:
  match c:
    case True{}:
      x
    case False{}:
      False{}

# An F32 comparison is no cheap argument: with a NaN it signals, so it waits
# until keepb needs it.
def fcmp(c: Bool, f: F32) -> Bool:
  keepb(c, F32.is_lt(f, 1.0))

# Byte i of the words in a, handed back with a, as Bytes.peek does. An array
# read always ends without an error, so a call of peekb is cheap.
def peekb.of(+i: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (b, +w) = r
  (b, ((w >> U32.to_nat(((i .&. 3) * 8 : U32))) .&. 255 : U32))

def peekb(a: Array<U32>, +i: U32) -> Array<U32> & U32:
  peekb.of(i, Array.get(U32, a, (i >> 2n : U32)))

# r is unused when n is 0, so it is a lazy parameter. Its argument is a cheap
# call, computed before the call (the last one reads past the end, unneeded),
# so r never holds a thunk and the loop takes the pair apart.
def sumb.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+k:
      (a, +c) = r
      sumb.go(k, peekb(a, (i + 1 : U32)), (i + 1 : U32), (acc + c : U32))

# The Lisp array of Array.new(depth) is 2^depth words; bend shares its subtrees.
# conformance: nat-max 3 sumb sumw
# n is taken mod 256, so a loop ends in 255 rounds at most.

# The sum of the first n mod 256 bytes of 2^depth words that each hold bytes 1, 2, 3, 4.
def sumb(+depth: Nat, +n: U32) -> U32:
  sumb.go(U32.to_nat((n .&. 255 : U32)), peekb(Array.new(U32, depth, 67305985), 0), 0, 0)

# The argument for r is an array read at a computed index: a let* that ends
# in the read, computed before the call. The loop still takes r apart.
def sumw.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+k:
      (a, +w) = r
      sumw.go(k, Array.get(U32, a, ((i + 4 : U32) >> 2n : U32)), (i + 4 : U32), (acc + w : U32))

# The sum of the first n mod 256 of 2^depth words that each hold 7.
def sumw(+depth: Nat, +n: U32) -> U32:
  sumw.go(U32.to_nat((n .&. 255 : U32)), Array.get(U32, Array.new(U32, depth, 7), 0), 0, 0)
