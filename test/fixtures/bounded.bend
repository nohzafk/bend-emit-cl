import Base

# a/b. The same tree builder is called with a literal and a parameter.
type Tree is Data:
  Leaf{v: U32}
  Fork{lo: Tree, hi: Tree}

def tree.grow(+fuel: Nat, +x: U32) -> Tree:
  match fuel:
    case 0n:
      Leaf{x}
    case 1n+f:
      Fork{tree.grow(f, (x + 1 : U32)), tree.grow(f, (x * 2 : U32))}

def tree.sum(t: Tree) -> U32:
  match t:
    case Leaf{+v}:
      v
    case Fork{lo, hi}:
      (tree.sum(lo) + tree.sum(hi) : U32)

def case_a(+x: U32) -> U32:
  tree.sum(tree.grow(4n, x))

def case_b(+x: U32, +fuel: Nat) -> U32:
  tree.sum(tree.grow(fuel, x))

# c. There is one eligible call and one just past the limit.
def edge.go(+fuel: Nat, +x: U32) -> U32:
  match fuel:
    case 0n:
      x
    case 1n+f:
      (edge.go(f, x) + 1 : U32)

def case_c(+x: U32, high: Bool) -> U32:
  match high:
    case False{}:
      edge.go(256n, x)
    case True{}:
      edge.go(257n, x)

# d. One call skips the predecessor of fuel and uses its predecessor instead.
def stride.go(+fuel: Nat, again: Bool, +x: U32) -> U32:
  match fuel:
    case 0n:
      x
    case 1n+f:
      match f:
        case 0n:
          x
        case 1n+p:
          match again:
            case True{}:
              (stride.go(p, False{}, x) + 7 : U32)
            case False{}:
              (stride.go(f, True{}, x) + 1 : U32)

def case_d(+x: U32, again: Bool) -> U32:
  stride.go(3n, again, x)

# e. The predecessor is passed, but the result of the call is returned as is.
def tail.go(+fuel: Nat, +x: U32) -> U32:
  match fuel:
    case 0n:
      x
    case 1n+f:
      tail.go(f, (x * 2 + 1 : U32))

def case_e(+x: U32) -> U32:
  tail.go(5n, x)

# f. Matching fuel selects the second Nat parameter, not the first one.
# Both branches decrease fuel; the termination checker cannot see through Nat.sub.
@unsafe
def second.go(+n: Nat, +fuel: Nat, step: Bool, +x: U32) -> Nat:
  match fuel:
    case 0n:
      Nat.add(U32.to_nat(x), n)
    case 1n+f:
      match step:
        case True{}:
          Nat.add(second.go(n, f, False{}, x), 2n)
        case False{}:
          Nat.add(second.go(Nat.sub(n, 1n), f, True{}, x), 3n)

def case_f(+n: Nat, +x: U32) -> Nat:
  second.go(n, 4n, False{}, x)

# g. Both components must survive the recursive call and its caller.
def pair.bump(r: U32 & U32) -> U32 & U32:
  (+lo, +hi) = r
  ((hi + 2 : U32), (lo * 3 : U32))

def pair.go(+fuel: Nat, +x: U32) -> U32 & U32:
  match fuel:
    case 0n:
      (x, (x + 1 : U32))
    case 1n+f:
      pair.bump(pair.go(f, x))

def case_g(+x: U32) -> U32 & U32:
  pair.go(5n, x)

# h. Either non-tail call can fail. Reverse their order without changing the limits.
def order.value(r: Array<Nat> & Nat) -> Nat:
  (arr, +x) = r
  x

def order.get(+depth: Nat) -> Nat:
  order.value(Array.get(Nat, Array.new(Nat, depth, 5n), 0))

def order.go(+fuel: Nat, +mode: U32, +k: Nat, +depth: Nat, reverse: Bool) -> Nat:
  match fuel:
    case 0n:
      match mode:
        case 0:
          Nat.mul(k, k)
        case _:
          order.get(depth)
    case 1n+f:
      match reverse:
        case False{}:
          Nat.add(order.go(f, 0, k, depth, reverse), order.go(f, 1, k, depth, reverse))
        case True{}:
          Nat.add(order.go(f, 1, k, depth, reverse), order.go(f, 0, k, depth, reverse))

def case_h(+k: Nat, +depth: Nat, reverse: Bool) -> Nat:
  order.go(1n, 0, k, depth, reverse)

# i. The non-tail branch saves several distinct values at each level. The other branch
# is a self jump in the original and must become a call in the twin.
def deep.go(+fuel: Nat, skip: Bool, +a: U32, +b: U32, +c: U32, +d: U32, +e: U32, +g: U32) -> U32:
  match fuel:
    case 0n:
      (a + b * c + d * e + g : U32)
    case 1n+f:
      match skip:
        case True{}:
          deep.go(f, False{}, (a + 1 : U32), b, c, d, e, g)
        case False{}:
          +r = deep.go(f, False{}, (g + 1 : U32), a, b, c, d, e)
          (r * a + b * r + c * d + r * e + g : U32)

def case_i(skip: Bool, +x: U32) -> U32:
  deep.go(256n, skip, x, (x + 1 : U32), (x + 2 : U32), (x + 3 : U32), (x + 4 : U32), (x + 5 : U32))

# Keep the generated tree small and the randomized allocations in the safe range.
# conformance: nat-max 6

def mix(r: U32 & U32) -> Nat:
  (+lo, +hi) = r
  +words = (case_a(2) + case_b(3, 5n) + case_c(4, True{}) + case_d(5, True{}) + case_e(6) + lo + hi + case_i(False{}, 8) : U32)
  Nat.add(U32.to_nat(words), Nat.add(case_f(2n, 7), case_h(11n, 2n, False{})))

def main() -> Nat:
  mix(case_g(9))
