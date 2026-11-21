import Base

# A data type for carried_user.bend, which neither makes one nor reads one.
type Inner is Data:
  Inner{a: Nat, b: Bool}

def first(i: Inner) -> Nat:
  match i:
    case Inner{a, b}:
      a

# A data type that carried_user.bend names only under a function type.
type Only is Data:
  Only{a: Nat}

def only(o: Only) -> Nat:
  match o:
    case Only{a}:
      a
