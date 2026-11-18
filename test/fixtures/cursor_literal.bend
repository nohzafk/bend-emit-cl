import Base

def read(+s: String) -> String:
  match s:
    case SNil{}:
      "(bstr-head _s_0)"
    case SCon{x, t}:
      Bool.pick(String, Char.is_eq(x, 'x'), "(bstr-head _s_0)", "other")

def skip(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          ""
        case SCon{x, t}:
          t

def walk(fuel: Nat, +s: String) -> String:
  match fuel:
    case 0n:
      read(skip(0n, s))
    case 1n+p:
      match s:
        case SNil{}:
          read(skip(1n, s))
        case SCon{x, +t}:
          walk(p, t)
