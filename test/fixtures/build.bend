import Base

# bend's interpreter overflows its stack or runs for minutes on counts in the
# tens of thousands, and tree(n) doubles its string n times.
# conformance: nat-max 1000
# conformance: nat-max 7 tree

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

# A Unicode scalar for any U32: itself if it is one; a surrogate moved past the
# surrogates, a code past U+10FFFF into the planes 1 to 16. The Lisp has no
# character for a code that is not a scalar (bchar makes it U+FFFD) while bend
# keeps it, so the public functions build Chars only from what this returns.
def scalar(+k: U32) -> U32:
  Bool.pick(U32, U32.is_lt(k, 55296), k,
    Bool.pick(U32, U32.is_lt(k, 57344), (k + 2048 : U32),
      Bool.pick(U32, U32.is_lt(k, 1114112), k, (65536 + U32.and(k, 65535) : U32))))

# Code points k, k+1, .. made scalars: ASCII, two-byte, astral.
def codes.go(n: Nat, +k: U32, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      codes.go(p, (k + 1 : U32), SCon{Char.from_u32(scalar(k)), acc})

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

# The accumulator decides whether to go on: a round matches on it and repeats
# its first character, an empty one stops. Left as it is.
def pad.go(n: Nat, +acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      match acc:
        case SNil{}:
          acc
        case SCon{h, t}:
          pad.go(p, SCon{h, acc})

def pad(n: Nat, s: String) -> String:
  pad.go(n, s)

# The loop goes on while the accumulator is shorter than n: its length
# decides. Left as it is.
def upto.go(fuel: Nat, +n: Nat, more: Bool, +acc: String) -> String:
  match fuel:
    case 0n:
      acc
    case 1n+f:
      match more:
        case True{}:
          upto.go(f, n, Nat.is_lt((String.length(acc) + 1n : Nat), n), SCon{'u', acc})
        case False{}:
          acc

def upto(+n: Nat, +s: String) -> String:
  upto.go(n, n, Nat.is_lt(String.length(s), n), s)

# A lambda in the return captures the accumulator: left as it is. Here the
# accumulator is lazy (the base case does not force it) and a round reads it
# through bforce.
def wrap.go(n: Nat, +acc: String) -> String -> String:
  match n:
    case 0n:
      (s: String) => String.append(acc, s)
    case 1n+p:
      wrap.go(p, SCon{'w', acc})

def wrap(n: Nat, s: String) -> String:
  wrap.go(n, "")(s)

# The base case forces the accumulator, so it is strict, and returns a lambda
# that captures it: left as it is.
def hold.go(n: Nat, +acc: String) -> String & (String -> String):
  match n:
    case 0n:
      (acc, (t: String) => String.append(t, acc))
    case 1n+p:
      hold.go(p, SCon{'v', acc})

def hold.of(s: String, r: String & (String -> String)) -> String:
  (a, f) = r
  String.append(a, f(s))

def hold(n: Nat, s: String) -> String:
  hold.of(s, hold.go(n, ""))

# A pair parameter read apart and a pair result beside the accumulator: the
# Pair Values Pass makes the twins, and the twins build the string. The
# start is "." because the pass skips a def whose text holds a "|".
def alt.go(n: Nat, r: Char & Char, acc: String) -> String & Char:
  match n:
    case 0n:
      (a, b) = r
      (acc, a)
    case 1n+p:
      (+a, b) = r
      alt.go(p, (b, a), SCon{a, acc})

def alt.of(r: String & Char) -> String:
  (s, c) = r
  SCon{c, s}

def alt(n: Nat, a: Char, b: Char) -> String:
  alt.of(alt.go(n, (a, b), "."))
