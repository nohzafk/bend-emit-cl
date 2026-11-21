import Base
import ./a.bend as A

# A record with the name a record of a.bend has, which holds one of those.
type Out is Data:
  Out{a: A.Out, k: Nat}

# A pair another module returns, taken apart at once: its twin is that module's.
def sum.of(r: Nat & Nat) -> Nat:
  (q, m) = r
  (q + m : Nat)

def sum_halves(n: Nat) -> Nat:
  sum.of(A.halve(n))

# An argument another module's def reads on one path only.
def lazy(yes: Bool, +n: Nat) -> Nat:
  A.pick(yes, n, (n * n : Nat))

def both(+n: Nat) -> Out:
  Out{A.out(n), (n + 1n : Nat)}

def read(o: Out) -> Nat:
  match o:
    case Out{a, k}:
      match a:
        case A.Out{n, ok}:
          (n + k : Nat)

# An instance of a template of Base, made for a def of a.bend: this module reaches it first.
def has(n: Nat, +x: Nat) -> Bool:
  List.contains(~Nat, ~A.under, n <> (0n <> Nil{}), x)
