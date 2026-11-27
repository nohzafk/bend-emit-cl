import Base

# Erased type parameters preceding a runtime function return type (exercises ty_erased_wnf).
def compose(-A: Type, -B: Type, -C: Type, f: B -> C, g: A -> B) -> A -> C:
  (x: A) => f(g(x))

def apply_inc(x: Nat) -> Nat:
  compose(Nat, Nat, Nat, (a: Nat) => (a + 1n : Nat), (b: Nat) => (b * 2n : Nat))(x)

def make_adder(k: Nat) -> Nat -> Nat:
  (x: Nat) => (x + k : Nat)

def quad_inc(x: Nat) -> Nat:
  add2 = make_adder(2n)
  compose(Nat, Nat, Nat, add2, make_adder(2n))(x)

# Non-tail recursion and deep tail-recursive parity check.
def odd_even.go(n: Nat, flip: Bool) -> Bool:
  match n:
    case 0n:
      flip
    case 1n+p:
      odd_even.go(p, Bool.not(flip))

def is_even(n: Nat) -> Bool:
  odd_even.go(n, True{})

def sum_non_tail(+n: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+p:
      (sum_non_tail(p) + (1n + p : Nat) : Nat)

def capture_rounds(n: Nat, +value: Nat) -> List<&1, (Nat -> Nat)>:
  match n:
    case 0n:
      []
    case 1n+p:
      ((x: Nat) => (value + x : Nat)) <> capture_rounds(p, (value + 1n : Nat))
