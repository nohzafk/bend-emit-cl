import Base

# A loop that puts one character in front of its accumulator each round and
# reads it only when it returns: the emitter keeps the characters in a buffer.
def fill.go(n: Nat, +c: Char, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      fill.go(p, c, SCon{c, acc})

def fill(n: Nat, tail: String) -> String:
  fill.go(n, 'x', tail)

# Code points k, k+1, ..: ASCII, two-byte, surrogates, astral, out of range.
def codes.go(n: Nat, +k: U32, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      codes.go(p, (k + 1 : U32), SCon{Char.from_u32(k), acc})

def codes(n: Nat, k: U32) -> String:
  codes.go(n, k, "")

# The return reads the accumulator inside an expression.
def lenof.go(n: Nat, acc: String) -> Nat:
  match n:
    case 0n:
      String.length(acc)
    case 1n+p:
      lenof.go(p, SCon{'z', acc})

def lenof(n: Nat, tail: String) -> Nat:
  lenof.go(n, tail)

# Two accumulators in one loop.
def two.go(n: Nat, a: String, b: String) -> String:
  match n:
    case 0n:
      String.append(a, b)
    case 1n+p:
      two.go(p, SCon{'a', a}, SCon{'b', b})

def two(n: Nat) -> String:
  two.go(n, "", "|")

def starts(s: String, ch: Char) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{c, _}:
      Char.is_eq(c, ch)

# The return reads the accumulator twice: one join, bound once.
def twice.go(n: Nat, +acc: String) -> String:
  match n:
    case 0n:
      String.append(acc, acc)
    case 1n+p:
      twice.go(p, SCon{'t', acc})

def twice(n: Nat) -> String:
  twice.go(n, "|")

# The second accumulator copies the first: the first is left as it is.
def dup.go(n: Nat, +a: String, b: String) -> String:
  match n:
    case 0n:
      String.append(a, b)
    case 1n+p:
      dup.go(p, SCon{'a', a}, a)

def dup(n: Nat) -> String:
  dup.go(n, "", "")

def flip(b: Bool) -> Char:
  match b:
    case True{}:
      'y'
    case False{}:
      'x'

# A round reads the accumulator: left as it is.
def mark.go(n: Nat, +acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      mark.go(p, SCon{flip(starts(acc, 'x')), acc})

def mark(n: Nat) -> String:
  mark.go(n, "")

# Ropes of each shape for flattening: built on the left, on the right, and
# a tree whose two halves are one shared rope.
def left.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      left.go(p, String.append(acc, "<abc>"))

def left(n: Nat) -> String:
  left.go(n, "")

def right.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      right.go(p, String.append("<abc>", acc))

def right(n: Nat) -> String:
  right.go(n, "")

def tree(n: Nat) -> String:
  match n:
    case 0n:
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef!"
    case 1n+p:
      +t = tree(p)
      String.append(String.append(t, "("), t)
