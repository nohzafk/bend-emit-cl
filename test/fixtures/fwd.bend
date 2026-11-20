import Base

# bend's interpreter overflows its stack on a count in the tens of thousands.
# conformance: nat-max 1000

# A character in front of the call on the rest: the emitter writes the
# characters forward into a buffer, in a loop, instead of a stack frame each.
def clean(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{Chr{+y}, t}:
      SCon{Chr{Bool.pick(U32, U32.is_eq(y, 0), 63, y)}, clean(t)}

# The call bound once and read in each arm, behind a different string or a
# character.
def esc(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{Chr{y}, t}:
      +c = {y : U32}
      +r = esc(t)
      Bool.pick(String, U32.is_eq(c, 38), "&amp;" ++ r,
        Bool.pick(String, U32.is_eq(c, 60), "&lt;" ++ r,
          Bool.pick(String, U32.is_eq(c, 62), "&gt;" ++ r, SCon{Chr{c}, r})))

# An arm with no call: the rest of the string after the first '|' is the
# base, a slice of the input.
def upto(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{+c, +t}:
      Bool.pick(String, Char.is_eq(c, '|'), t, SCon{c, upto(t)})

# A lazy parameter read only in the prefix: not evaluated when n is 0.
def pad(+fill: String, n: Nat) -> String:
  match n:
    case 0n:
      SNil{}
    case 1n+p:
      fill ++ pad(fill, p)

# pad's fill, computed only if n is not 0.
def pad_esc(s: String, n: Nat) -> String:
  pad(esc(s), n)

# Two pieces in front of the call, on a list.
def joinl(xs: List<&2, String>) -> String:
  match xs:
    case Nil{}:
      "."
    case Con{x, rest}:
      x ++ ";" ++ joinl(rest)

# A Unicode scalar for any U32: itself if it is one; a surrogate moved past the
# surrogates, a code past U+10FFFF into the planes 1 to 16. The Lisp has no
# character for a code that is not a scalar (bchar makes it U+FFFD) while bend
# keeps it, so the public functions build Chars only from what this returns.
def scalar(+k: U32) -> U32:
  Bool.pick(U32, U32.is_lt(k, 55296), k,
    Bool.pick(U32, U32.is_lt(k, 57344), (k + 2048 : U32),
      Bool.pick(U32, U32.is_lt(k, 1114112), k, (65536 + U32.and(k, 65535) : U32))))

# Code points k, k+1, .. made scalars: ASCII, two-byte, astral.
def codes(n: Nat, +k: U32) -> String:
  match n:
    case 0n:
      SNil{}
    case 1n+p:
      SCon{Char.from_u32(scalar(k)), codes(p, (k + 1 : U32))}

# A record in a parameter, made anew at the call of itself: Pairs would take it
# apart, and the loop must still be written.
def swap(a: Char, b: Char) -> Char & Char:
  (b, a)

def copies(n: Nat, r: Char & Char) -> String:
  match n:
    case 0n:
      ""
    case 1n+p:
      (+a, b) = r
      SCon{a, copies(p, swap(a, b))}

def copies_ab(n: Nat) -> String:
  copies(n, ('a', 'b'))


# The call bound with a thunk among its arguments (fill is lazy) and read in two ends: each end's
# Jump has the thunk, with variables of its own.
def source(n: Nat) -> String:
  match n:
    case 0n:
      "zero"
    case 1n+p:
      "some"

def bound(n: Nat, +fill: String, +c: Bool) -> String:
  match n:
    case 0n:
      ""
    case 1n+p:
      match p:
        case 0n:
          fill
        case 1n+q:
          +r = bound(q, source(0n) ++ "!", c)
          Bool.pick(String, c, SCon{'a', r}, SCon{'b', r})

# The call read twice: left as it is.
def twice(s: String) -> String:
  match s:
    case SNil{}:
      "!"
    case SCon{c, t}:
      +r = twice(t)
      SCon{c, r} ++ r
