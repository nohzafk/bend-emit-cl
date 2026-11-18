import Base

# peelCl pass 3 under its cap of CUR_VARIANTS (8) cursor variants per def: out0_0 to
# out0_7 each take a different variant of to0, which returns a suffix of its first
# string. out0_8 steps through wr18, which reaches to0 through wr17 ... wr0, and asks
# for a ninth variant of to0, which the cap refuses. wr0 to wr18 then return a string,
# not an index into theirs, and out0_8 keeps its string; out0_0 to out0_7 keep their
# cursors.

def ddrop(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          SNil{}
        case SCon{h, +t}:
          ddrop(p, t)

def to0(+a: String, +b: String, +c: String, +d: String, +e: String) -> String:
  match a:
    case SNil{}:
      SNil{}
    case SCon{x, +t}:
      +u = ddrop(1n, t)
      Bool.pick(String, Nat.is_eq((String.length(b) + (String.length(c) + (String.length(d) + String.length(e) : Nat) : Nat) : Nat), 0n), t, u)

def out0_0(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, "x", "x", "x", "x")
          out0_0(p, u)

def out0_1(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, t, "x", "x", "x")
          out0_1(p, u)

def out0_2(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, "x", t, "x", "x")
          out0_2(p, u)

def out0_3(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, t, t, "x", "x")
          out0_3(p, u)

def out0_4(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, "x", "x", t, "x")
          out0_4(p, u)

def out0_5(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, t, "x", t, "x")
          out0_5(p, u)

def out0_6(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, "x", t, t, "x")
          out0_6(p, u)

def out0_7(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = to0(t, t, t, t, "x")
          out0_7(p, u)

def wr0(+t: String) -> String:
  to0(t, "x", "x", "x", t)

def wr1(+t: String) -> String:
  wr0(t)

def wr2(+t: String) -> String:
  wr1(t)

def wr3(+t: String) -> String:
  wr2(t)

def wr4(+t: String) -> String:
  wr3(t)

def wr5(+t: String) -> String:
  wr4(t)

def wr6(+t: String) -> String:
  wr5(t)

def wr7(+t: String) -> String:
  wr6(t)

def wr8(+t: String) -> String:
  wr7(t)

def wr9(+t: String) -> String:
  wr8(t)

def wr10(+t: String) -> String:
  wr9(t)

def wr11(+t: String) -> String:
  wr10(t)

def wr12(+t: String) -> String:
  wr11(t)

def wr13(+t: String) -> String:
  wr12(t)

def wr14(+t: String) -> String:
  wr13(t)

def wr15(+t: String) -> String:
  wr14(t)

def wr16(+t: String) -> String:
  wr15(t)

def wr17(+t: String) -> String:
  wr16(t)

def wr18(+t: String) -> String:
  wr17(t)

def out0_8(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      match s:
        case SNil{}:
          0n
        case SCon{x, +t}:
          +u = wr18(t)
          out0_8(p, u)
