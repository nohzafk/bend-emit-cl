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

def loop_tail(n: Nat) -> Nat:
  match n:
    case 0n: 7n
    case 1n+p: loop_tail(p)

def loop_collect(n: Nat) -> List<&2, Nat>:
  match n:
    case 0n: []
    case 1n+p: 3n <> loop_collect(p)

def loop_buffer(n: Nat) -> String:
  match n:
    case 0n: "!"
    case 1n+p: "x" ++ loop_buffer(p)

def loop_frame(n: Nat) -> Nat:
  match n:
    case 0n: 1n
    case 1n+p: (2n + loop_frame(p) : Nat)
