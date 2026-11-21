import Base
import ./a.bend as A
import ./b.bend as B

def total(+n: Nat) -> Nat:
  (B.sum_halves(n) + B.read(B.both(n)) : Nat)

def or_zero(m: Maybe<Nat>) -> Nat:
  match m:
    case None{}:
      0n
    case Some{value}:
      value

def unwrap(n: Nat) -> Nat:
  or_zero(A.wrap(n))

# The instance b.bend has, called from here.
def has(n: Nat, +x: Nat) -> Bool:
  List.contains(~Nat, ~A.under, n <> Nil{}, x)
