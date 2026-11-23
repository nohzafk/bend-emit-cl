import Base

# Functions whose call of themselves is the tail of a list cell, x <> f(t). The Heap
# Frames Pass makes each a loop with no frames: a round makes its cell, with x, and
# links it behind the last cell made; the round after it fills that cell's tail, and
# the value a round ends in is the last cell's tail.
# conformance: nat-max 40 pow2 pows

# A map: the cell's value reads a parameter the round hands on.
def scale(+c: U32, a: List<&2, U32>) -> List<&2, U32>:
  match a:
    case []:
      []
    case x <> t:
      (x * c : U32) <> scale(c, t)

# A zip that ends in a list: what is left of the longer one is the last cell's tail.
def add(a: List<&2, U32>, b: List<&2, U32>) -> List<&2, U32>:
  match a:
    case []:
      b
    case x <> at:
      match b:
        case []:
          x <> at
        case y <> bt:
          (x + y : U32) <> add(at, bt)

# A take, with a counter that ends it.
def take(n: Nat, xs: List<&2, U32>) -> List<&2, U32>:
  match n:
    case 0n:
      []
    case 1n+p:
      match xs:
        case []:
          []
        case x <> t:
          x <> take(p, t)

# Two sites, each with a cell of its own.
def bump(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      match x:
        case 0:
          100 <> bump(t)
        case _:
          ((x * 3 : U32) + 1 : U32) <> bump(t)

# A site with a cell and a site that goes round without one.
def nonzero(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      match x:
        case 0:
          nonzero(t)
        case _:
          x <> nonzero(t)

# The cell's value is a call that meets the Lisp Nat cap from 2^48 on.
def pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, pow2(p))

def pows(xs: List<&2, Nat>) -> List<&2, Nat>:
  match xs:
    case []:
      []
    case x <> t:
      pow2(x) <> pows(t)

def main() -> List<&2, U32>:
  add(scale(3, take(4n, [1, 2, 3, 4, 5, 6])), bump(nonzero([7, 0, 8, 0, 5])))
