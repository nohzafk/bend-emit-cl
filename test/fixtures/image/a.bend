import Base

# The first module of an image: a record, and defs the other modules call.
type Out is Data:
  Out{n: Nat, ok: Bool}

def halve(n: Nat) -> Nat & Nat:
  Nat.divmod(n, 2n)

def pick(yes: Bool, x: Nat, y: Nat) -> Nat:
  Bool.pick(Nat, yes, x, y)

def out(n: Nat) -> Out:
  Out{n, True{}}

# A record its consumer fills in place.
type Box is Type:
  Box{v: Nat, w: Nat}

def bump(b: Box) -> Box:
  match b:
    case Box{v, w}:
      Box{(v + 1n : Nat), w}

def under(a: Nat, b: Nat) -> Bool:
  Nat.is_le(a, b)

def wrap(n: Nat) -> Maybe<Nat>:
  Some{n}
