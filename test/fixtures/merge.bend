import Base

# Match the prefix first so an exhausted prefix never inspects the tail.
@unsafe
def prefix.go(p: String, s: String) -> Bool:
  match p s:
    case SNil{} _:
      True{}
    case SCon{y, yt} SNil{}:
      False{}
    case SCon{y, yt} SCon{x, xt}:
      prefix.go.if(yt, xt, Char.is_eq(x, y))

@unsafe
def prefix.go.if(pt: String, t: String, same: Bool) -> Bool:
  match same:
    case False{}:
      False{}
    case True{}:
      prefix.go(pt, t)

def prefix(s: String, p: String) -> Bool:
  prefix.go(p, s)

def need.pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, need.pow2(p))

@unsafe
def need.go(n: Nat, k: Nat) -> Nat:
  match n:
    case 0n:
      k
    case 1n+p:
      need.step(p, need.pow2(k))

@unsafe
def need.step(n: Nat, pending: Nat) -> Nat:
  # Only the successor arm reads pending; the zero arm skips the overflow.
  match n:
    case 0n:
      7n
    case 1n+p:
      need.go(p, pending)

def need_skip(k: Nat) -> Nat:
  need.go(1n, k)

def main() -> Nat:
  need_skip(60n)

@unsafe
def both.even(n: Nat) -> Bool:
  match n:
    case 0n:
      True{}
    case 1n+p:
      both.odd(p)

@unsafe
def both.odd(n: Nat) -> Bool:
  match n:
    case 0n:
      False{}
    case 1n+p:
      both.even(p)

def even(n: Nat) -> Bool:
  both.even(n)

def odd(n: Nat) -> Bool:
  both.odd(n)

@unsafe
def twice.go(n: Nat, k: Nat) -> Nat:
  match n:
    case 0n:
      k
    case 1n+p:
      twice.step(p, Nat.add(k, 1n))

@unsafe
def twice.step(n: Nat, +x: Nat) -> Nat:
  match n:
    case 0n:
      Nat.add(x, x)
    case 1n+p:
      twice.go(p, x)

def twice(n: Nat) -> Nat:
  twice.go(n, 2n)

# The loop of two keeps a count nobody reads until the end. Run by late.go alone, the count is the
# round's accumulator and is computed every round; a thunk a round would be a million thunks deep.
@unsafe
def late.go(n: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n+p:
      match p:
        case 0n:
          acc
        case 1n+q:
          late.step(p, Nat.add(acc, 1n))

@unsafe
def late.step(n: Nat, acc: Nat) -> Nat:
  late.go(n, acc)

def late(n: Nat) -> Nat:
  late.go(n, 0n)

# Bound the generated recursion and keep the directly tested powers representable.
# main still tests skipping 2^60.
# conformance: nat-max 64
# conformance: nat-max 2 need.go need.step
# conformance: nat-max 12 need.pow2
