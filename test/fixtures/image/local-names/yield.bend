import Base
import ./foreign.bend as X

type Chain is Data:
  End{d: X.Yield}
  More{d: X.Yield, rest: Chain}

def add(d: X.Yield, acc: Nat) -> Nat:
  X.Yield{n} = d
  (n + acc : Nat)

def walk(xs: Chain) -> Nat:
  match xs:
    case End{d}:
      X.Yield{n} = d
      n
    case More{d, rest}: add(d, walk(rest))

def start(n: Nat) -> Nat:
  walk(More{X.Yield{5n}, More{X.Yield{n}, End{X.Yield{3n}}}})
