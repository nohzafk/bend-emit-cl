import Base

# Mutual tail calls share one loop, its slots and its local names, between
# functions whose parameters differ. The Pair Values Pass must split a slot only
# where every arm puts a pair there, and follow each arm's names in that arm.

# Slot 1 holds a pair in first.a and a Nat in second.a: it is never split.
@unsafe
def first.a(n: Nat, r: Nat & Nat) -> Nat:
  match n:
    case 0n:
      (a, b) = r
      (a + b : Nat)
    case 1n+p:
      (a, b) = r
      second.a(p, 0n, (b, a))

@unsafe
def second.a(n: Nat, unused: Nat, s: Nat & Nat) -> Nat:
  (a, b) = s
  first.a(n, ((a + 1n : Nat), b))

def slot_scalar(n: Nat) -> Nat:
  first.a(n, (2n, 3n))

# Slot 1 holds a pair in both arms and is split; r is slot 1 in first.b and
# slot 2 in second.b, which is not split: each arm's r is its own.
@unsafe
def first.b(n: Nat, r: Nat & Nat) -> Nat:
  match n:
    case 0n:
      (a, b) = r
      (a + b : Nat)
    case 1n+p:
      (a, b) = r
      second.b(p, (0n, 0n), (b, a))

@unsafe
def second.b(n: Nat, +unused: Nat & Nat, r: Nat & Nat) -> Nat:
  (a, b) = r
  first.b(n, ((a + 1n : Nat), b))

def slot_shadow(n: Nat) -> Nat:
  first.b(n, (2n, 3n))

# Keep this a loop of several defs.
def keep_slot_scalar_mutual(n: Nat) -> Nat:
  second.a(n, 0n, (2n, 3n))

# Keep this a loop of several defs.
def keep_slot_shadow_mutual(n: Nat) -> Nat:
  second.b(n, (0n, 0n), (2n, 3n))

# conformance: nat-max 64 keep_slot_scalar_mutual keep_slot_shadow_mutual
