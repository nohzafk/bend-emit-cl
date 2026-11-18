import Base

# peelCl pass 3, a variant whose body cannot keep its string a cursor: out0_0 to out0_7
# take the CUR_VARIANTS (8) variants of to0 the cap allows. top walks its string and
# passes its tail to middle, a loop that steps its own string through to0 with it at
# two places, a ninth variant of to0, which the cap refuses. middle$cur1 would then set
# its index from a string, so there is no such variant: top passes middle the slice,
# and middle, which cannot step through to0 as a cursor, keeps its string.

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

def middle(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      +u = to0(s, "x", "x", "x", s)
      middle(p, u)

def top(n: Nat, +s: String, +a: Nat) -> Nat:
  match n:
    case 0n:
      a
    case 1n+p:
      match s:
        case SNil{}:
          a
        case SCon{x, +t}:
          +v = middle(1n, t)
          top(p, t, (v + a : Nat))
