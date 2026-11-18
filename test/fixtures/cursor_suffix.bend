import Base

# peelCl pass 3 on a loop that steps its string only through a callee that returns a
# suffix of it: only_step has no bstr-tail of its own, and still carries its string as
# a cursor through ddrop's variant.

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

def only_step(n: Nat, +s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+p:
      +t = ddrop(1n, s)
      only_step(p, t)

def echo_step(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          SNil{}
        case SCon{x, +t}:
          +u = ddrop(1n, t)
          echo_step(p, u)

# A head-only reader whose computed cursor argument is between strict Nat arguments.
def read_order(+before: Nat, +s: String, +after: Nat) -> Nat:
  match s:
    case SNil{}:
      (before + after : Nat)
    case SCon{x, t}:
      (before + Bool.pick(Nat, Char.is_eq(x, 'x'), after, (after + 1n : Nat)) : Nat)

def ordered_read(fuel: Nat, +s: String, +n: Nat, +m: Nat, +a: Nat) -> Nat:
  match fuel:
    case 0n:
      a
    case 1n+p:
      match s:
        case SNil{}:
          a
        case SCon{x, +t}:
          +v = read_order((n + 1n : Nat), ddrop((n + 2n : Nat), t), (m + 3n : Nat))
          ordered_read(p, t, n, m, (a + v : Nat))
