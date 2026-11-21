import Base

# A module that reaches an @unsafe def of Base: no record of its image is filled in place.
type Box is Type:
  Box{v: Nat, w: Nat}

def bump(b: Box) -> Box:
  match b:
    case Box{v, w}:
      Box{(v + 1n : Nat), w}

def twice(a: Array<U32>) -> Array<U32> & Array<U32>:
  Array.fork(U32, a)
