import Base
import ./foreign.bend as X

type Hold is Data:
  Hold{d: X.Save, k: Nat}

def walk(xs: List<&2, Hold>) -> Nat:
  match xs:
    case []: 0n
    case head <> tail:
      Hold{d, k} = head
      X.Save{n} = d
      (n + (k + walk(tail) : Nat) : Nat)

def start(n: Nat) -> Nat:
  walk(Hold{X.Save{5n}, n} <> (Hold{X.Save{1n}, 2n} <> []))
