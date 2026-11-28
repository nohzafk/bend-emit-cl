import Base
import ./foreign.bend as X

type Hold is Data:
  Hold{d: X.Collect, k: Nat}

def walk(xs: List<&2, Hold>) -> List<&2, Nat>:
  match xs:
    case []: []
    case head <> tail:
      Hold{d, k} = head
      X.Collect{n} = d
      (n + k : Nat) <> walk(tail)

def start(n: Nat) -> List<&2, Nat>:
  walk(Hold{X.Collect{5n}, n} <> (Hold{X.Collect{1n}, 2n} <> []))
