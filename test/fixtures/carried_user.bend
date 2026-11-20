import Base
import ./carried.bend as K

# A host that calls a public function builds its arguments: it needs every data type in them,
# also one of another module that this core only carries along.
type Wrap is Data:
  One{i: K.Inner, n: Nat}
  Two{i: K.Inner, j: K.Inner, n: Nat}

def count(w: Wrap) -> Nat:
  match w:
    case One{i, n}:
      n
    case Two{i, j, n}:
      (n + 1n : Nat)
