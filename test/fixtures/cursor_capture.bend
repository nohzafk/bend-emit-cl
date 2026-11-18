import Base

# peelCl pass 3, a string a closure or a thunk captures: walk's loop carries s as a
# cursor, and each closure it returns, and the thunk it gives hit, holds the slice made
# where it is made, as before the pass: "" at the end of the string, never the string's
# characters with an index into them, which would keep them alive as long as the closure.

def head_is(s: String, +c: Char) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{x, t}:
      Char.is_eq(x, c)

def walk(n: Nat, +s: String, hit: Bool, +mark: Char) -> Nat -> String:
  match n:
    case 0n:
      match s:
        case SNil{}:
          (k: Nat) => "miss"
        case SCon{x, +t}:
          (k: Nat) => t
    case 1n+p:
      match s:
        case SNil{}:
          (k: Nat) => "miss"
        case SCon{x, +t}:
          match hit:
            case True{}:
              (k: Nat) => t
            case False{}:
              walk(p, t, head_is(t, mark), mark)

def walk_at(n: Nat, s: String, mark: Char) -> String:
  walk(n, s, False{}, mark)(0n)
