import Base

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

# Code points k, k+1, ..: ASCII, two-byte, surrogates, astral, out of range.
def codes(n: Nat, +k: U32) -> String:
  match n:
    case 0n:
      SNil{}
    case 1n+p:
      SCon{Char.from_u32(k), codes(p, (k + 1 : U32))}

# The call read twice: left as it is.
def twice(s: String) -> String:
  match s:
    case SNil{}:
      "!"
    case SCon{c, t}:
      +r = twice(t)
      SCon{c, r} ++ r
