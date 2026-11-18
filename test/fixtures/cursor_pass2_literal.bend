import Base

def read(s: String) -> String:
  match s:
    case SNil{}:
      "reader mentions _s_0"
    case SCon{x, t}:
      Bool.pick(String, Char.is_eq(x, 'x'), "hit", "miss")

def walk(+s: String, fuel: Nat) -> String:
  match s:
    case SNil{}:
      "(bstr-head _s_0)"
    case SCon{x, +t}:
      match fuel:
        case 0n:
          read(t)
        case 1n+p:
          walk(t, p)
