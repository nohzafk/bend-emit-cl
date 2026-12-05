import Base

# Strings taken apart where a call or a Jump needs a cursor of them.

# skip walks two strings and gives a rest of the second. esc_walk holds a cursor of a only:
# b is taken apart for the call, and the slice of what skip gives is made there.
def skip(n: Nat, +a: String, +b: String) -> String:
  match n:
    case 0n:
      b
    case 1n+k:
      match a b:
        case SCon{x, t} SCon{y, u}:
          skip(k, t, u)
        case _ _:
          b

def esc_walk(n: Nat, +a: String, +b: String) -> Nat:
  match n:
    case 0n:
      String.length(a)
    case 1n+k:
      match a:
        case SNil{}:
          0n
        case SCon{x, t}:
          +s = skip(1n, t, b)
          (String.length(s) + esc_walk(k, t, b) : Nat)

def esc_direct(n: Nat, +a: String, +b: String) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+k:
      match a:
        case SNil{}:
          0n
        case SCon{x, t}:
          (String.length(skip(2n, t, b)) + esc_direct(k, t, b) : Nat)

def sq(+n: Nat) -> Nat:
  (n * n : Nat)

def text.of(+n: Nat) -> String:
  match n:
    case 0n:
      ""
    case 1n+k:
      "xyz"

def text(+n: Nat) -> String:
  text.of((n * n : Nat))

# The Jump of the SNil arm gives the loop a new string: sq(m) is evaluated before text(m)
# is taken apart. Each such round squares m, so m drawn up to 1000 over 12 rounds passes
# the Nat cap on both lanes, and every case of the def is then built alone.
# conformance: nat-max 3 jump_walk
def jump_walk(n: Nat, +m: Nat, s: String) -> Nat:
  match n:
    case 0n:
      (m + String.length(s) : Nat)
    case 1n+k:
      match s:
        case SNil{}:
          jump_walk(k, sq(m), text(m))
        case SCon{x, t}:
          jump_walk(k, m, t)

def both(+m: Nat, +a: String, +b: String) -> Nat:
  match a b:
    case SCon{x, t} SCon{y, u}:
      both(m, t, u)
    case _ _:
      (m + String.length(b) : Nat)

# The call of both holds a cursor of a and takes b apart: sq(m) is evaluated before that.
def call_walk(n: Nat, +a: String, +b: String, +m: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+k:
      match a:
        case SNil{}:
          0n
        case SCon{x, t}:
          +v = both(sq(m), t, b)
          (v + call_walk(k, t, b, m) : Nat)

# m is lazy, and the Jump of the SNil arm reads it: sq(m) is evaluated in that round, before
# text(m) is taken apart.
def round_walk(n: Nat, +m: Nat, s: String) -> Nat:
  match n:
    case 0n:
      String.length(s)
    case 1n+k:
      match s:
        case SNil{}:
          round_walk(k, sq(m), text(m))
        case SCon{x, t}:
          round_walk(k, m, t)

def sq2(+n: Nat) -> Nat:
  (n * n + 1n : Nat)

def combine(+a: Nat, +b: Nat) -> Nat:
  (a + b : Nat)

# The call that takes b apart is itself an argument: sq(m), before it in the call around,
# is evaluated before its own first argument sq2(m).
def nest_walk(n: Nat, +a: String, +b: String, +m: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+k:
      match a:
        case SNil{}:
          0n
        case SCon{x, t}:
          +v = combine(sq(m), both(sq2(m), t, b))
          (v + nest_walk(k, t, b, m) : Nat)

# Read as a reader, osc gives a rest of b, which makes b a walker's string; read as a
# walker of b, the call no longer gives that rest. b is carried as a string.
def osc(n: Nat, +a: String, +b: String) -> String:
  match n:
    case 0n:
      a
    case 1n+k:
      +j = k
      +r = osc(j, b, b)
      osc(j, a, r)

def main() -> Nat:
  (esc_walk(2n, "abc", "wxyz") + esc_direct(2n, "ab", "wxyz") + jump_walk(3n, 2n, "a") + call_walk(2n, "abc", "wx", 3n) + nest_walk(2n, "abc", "wx", 3n) + String.length(osc(2n, "abc", "abcde")) + round_walk(3n, sq(2n), "a") : Nat)
