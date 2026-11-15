import Base

# ADT named identically to one of two constructors, plus a slot named `p`
# (collides with predicate `<ctor>-p`).
type Node is Data:
  Node{p: Nat, next: Node}
  Empty{}

def replace(x: Nat) -> Nat:
  (x + 1n : Nat)

def length.go(xs: List<&2, Nat>, acc: Nat) -> Nat:
  match xs:
    case []:
      acc
    case _ <> tail:
      length.go(tail, (acc + 1n : Nat))

def length(xs: List<&2, Nat>) -> Nat:
  length.go(xs, 0n)

def step(n: Node, k: Nat) -> Node:
  Node{k, n}

def go(n: Node) -> Nat:
  match n:
    case Empty{}:
      0n
    case Node{p, next}:
      (p + go(next) : Nat)

# Unused pattern fields test ignorable declarations under strict SBCL compile.
def first(xs: List<&2, Nat>, unused_arg: Nat) -> Nat:
  match xs:
    case []:
      0n
    case h <> _:
      h
