import Base
import ./foreign.bend as X

type Hold is Data:
  Hold{d: X.Again, k: Nat}

def walk(xs: List<&2, Hold>, acc: Nat) -> Nat:
  match xs:
    case []: acc
    case head <> tail:
      match head:
        case Hold{d, k}:
          X.Again{n} = d
          walk(tail, (acc + (n + k : Nat) : Nat))

def start(n: Nat) -> Nat:
  walk(Hold{X.Again{5n}, n} <> (Hold{X.Again{1n}, 2n} <> []), 0n)
