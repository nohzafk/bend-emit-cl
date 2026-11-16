import Base

# Pairs a function returns and its caller takes apart at once: the Pair Values
# Pass keeps them in two values, so the loops below allocate nothing per step.

def fill.go(n: Nat, a: Array<U32>, +i: U32) -> Array<U32>:
  match n:
    case 0n:
      a
    case 1n+p:
      fill.go(p, Array.set(U32, a, i, (i * 3 : U32)), (i + 1 : U32))

# An array of 2^(3 + depth mod 3) slots: 8 to 32 whatever depth a caller
# passes, so index 7 (swap_sum's highest) is always in range.
def bound.of(r: Nat & Nat) -> Nat:
  (q, m) = r
  (3n + m : Nat)

def fill(depth: Nat, n: Nat) -> Array<U32>:
  fill.go(n, Array.new(U32, bound.of(Nat.divmod(depth, 3n)), 0), 0)

# Array.get returns the array with the element; the loop carries the pair.
def sum.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, v) = r
      (acc + v : U32)
    case 1n+p:
      (a, v) = r
      sum.go(p, Array.get(U32, a, (i + 1 : U32)), (i + 1 : U32), (acc + v : U32))

def array_sum(depth: Nat, n: Nat, k: Nat) -> U32:
  sum.go(k, Array.get(U32, fill(depth, n), 0), 0, 0)

# A pair parameter only read apart, fed by a function that returns a pair.
def peek.of(k: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (a, w) = r
  (a, (w + k : U32))

def peek(a: Array<U32>, +i: U32) -> Array<U32> & U32:
  peek.of(i, Array.get(U32, a, i))

def peek_sum.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, v) = r
      (acc + v : U32)
    case 1n+p:
      (a, v) = r
      peek_sum.go(p, peek(a, (i + 1 : U32)), (i + 1 : U32), (acc + v : U32))

def peek_sum(depth: Nat, n: Nat, k: Nat) -> U32:
  peek_sum.go(k, peek(fill(depth, n), 0), 0, 0)

# A pair carried round a loop in a parameter that only some steps read.
def lazy.go(n: Nat, read: Bool, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      match read:
        case True{}:
          (a, v) = r
          r2 = Array.get(U32, a, (i + 1 : U32))
          lazy.go(p, False{}, r2, (i + 1 : U32), (acc + v : U32))
        case False{}:
          lazy.go(p, True{}, r, i, acc)

def lazy_sum(depth: Nat, n: Nat, k: Nat) -> U32:
  lazy.go(k, True{}, Array.get(U32, fill(depth, n), 0), 0, 0)

# A public function that returns a pair keeps returning one.
def min_max.of(lt: Bool, a: U32, b: U32) -> U32 & U32:
  match lt:
    case True{}:
      (a, b)
    case False{}:
      (b, a)

def min_max(+a: U32, +b: U32) -> U32 & U32:
  min_max.of(U32.is_lt(a, b), a, b)

def spread.of(r: U32 & U32) -> U32:
  (lo, hi) = r
  (hi - lo : U32)

def spread(a: U32, b: U32) -> U32:
  spread.of(min_max(a, b))

def div_sum.of(r: Nat & Nat) -> Nat:
  (q, m) = r
  (q + m : Nat)

def div_sum(a: Nat, b: Nat) -> Nat:
  div_sum.of(Nat.divmod(a, b))

# An element read from an Array<U32>, by get, get_unchecked or swap.
def swap_sum.of3(old: U32, v: U32, r: Array<U32> & U32) -> U32:
  (c, w) = r
  (old + (v + w : U32) : U32)

def swap_sum.of2(old: U32, r: Array<U32> & U32) -> U32:
  (b, v) = r
  swap_sum.of3(old, v, Array.get_unchecked(U32, b, 3))

def swap_sum.of(r: Array<U32> & U32) -> U32:
  (a, old) = r
  swap_sum.of2(old, Array.get(U32, a, 2))

def swap_sum(depth: Nat, n: Nat) -> U32:
  swap_sum.of(Array.swap(U32, fill(depth, n), 2, 7))
