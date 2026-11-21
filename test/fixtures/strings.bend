import Base

type SplitResult is Data:
  Split{head: Char, rest: String}
  EmptyStr{}

# Head-only inspection can use a cursor reader twin.
def starts_with(s: String, ch: Char) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{c, _}:
      Char.is_eq(c, ch)

# Single-arg head-only reader whose call has no inner s-exp args, triggering
# Tail-walking loops advance a cursor instead of making tail strings.
def head_is_a(s: String) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{c, _}:
      Char.is_eq(c, 'a')

def bool_nat(b: Bool) -> Nat:
  match b:
    case True{}:
      1n
    case False{}:
      0n

# The tail-walking counter advances the cursor index.
def count_a.go(s: String, acc: Nat) -> Nat:
  match s:
    case SNil{}:
      acc
    case SCon{c, +rest}:
      hit = Bool.and(Char.is_eq(c, 'a'), head_is_a(rest))
      count_a.go(rest, (acc + bool_nat(hit) : Nat))

def count_a(s: String) -> Nat:
  count_a.go(s, 0n)

# Tail-walking counter calling a head-only String reader (`starts_with`)
# on the tail variable inside the loop step.
def count_char.go(s: String, +target: Char, acc: Nat) -> Nat:
  match s:
    case SNil{}:
      acc
    case SCon{c, +rest}:
      hit = Bool.or(Char.is_eq(c, target), starts_with(rest, target))
      count_char.go(rest, target, (acc + bool_nat(hit) : Nat))

def count_char(s: String, target: Char) -> Nat:
  count_char.go(s, target, 0n)

# Stores a tail slice into a constructor field (bstr-store copies slice out).
def split_first(s: String) -> SplitResult:
  match s:
    case SNil{}:
      EmptyStr{}
    case SCon{c, rest}:
      Split{c, rest}

def repeat_chunk.go(n: Nat, +chunk: String, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      repeat_chunk.go(p, chunk, String.append(chunk, acc))

def repeat_chunk(n: Nat, chunk: String) -> String:
  repeat_chunk.go(n, chunk, "")

def is_char(m: Maybe<&2, Char>, ch: Char) -> Bool:
  match m:
    case None{}:
      False{}
    case Some{c}:
      Char.is_eq(c, ch)

# Reads the next char with String.get at every step, on the tail slice: the
# A cursor reader for String.get avoids copying each suffix, so this walk stays linear.
def count_pairs.go(s: String, +target: Char, acc: Nat) -> Nat:
  match s:
    case SNil{}:
      acc
    case SCon{c, +rest}:
      hit = Bool.and(Char.is_eq(c, target), is_char(String.get(rest, 0n), target))
      count_pairs.go(rest, target, (acc + bool_nat(hit) : Nat))

def count_pairs(s: String, target: Char) -> Nat:
  count_pairs.go(s, target, 0n)

# Whether the head of s lies in lo..hi; the end counts as in it. lo and hi go unread at
# the end, so they are lazy and a caller passes them wrapped: (bpass ...).
def head_in(s: String, +lo: U32, +hi: U32) -> Bool:
  match s:
    case SNil{}:
      True{}
    case SCon{Chr{+c}, t}:
      U32.is_le(lo, c) && U32.is_le(c, hi)

# Counts the chars of s before the first one in lo..hi; hit is whether s's head is in it.
# The walker passes a cursor to the reader alongside the wrapped arguments.
def skip_range.go(s: String, hit: Bool, +lo: U32, +hi: U32, +n: U32) -> U32:
  match s:
    case SNil{}:
      Bool.pick(U32, hit, n, n)
    case SCon{c, +t}:
      match hit:
        case True{}:
          n
        case False{}:
          skip_range.go(t, head_in(t, lo, hi), lo, hi, (n + 1 : U32))

def skip_range(+s: String, +lo: U32, +hi: U32) -> U32:
  skip_range.go(s, head_in(s, lo, hi), lo, hi, 0)

# The suffix twin returns an index after n steps; its entry makes the slice.
def drop_n(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          SNil{}
        case SCon{h, +t}:
          drop_n(p, t)

def drop_len(n: Nat, +s: String) -> Nat:
  String.length(drop_n(n, s))

# Stores the rest of s after n chars into a field: bstr-store copies it out
# only when it is under a quarter of s.
def store_rest(n: Nat, +s: String) -> SplitResult:
  Split{'x', drop_n(n, s)}

# Prepends each char of s to acc and reads acc's head at every step, as an
# output built in reverse does: the head of a long concatenation is read
# without flattening it.
def rev_heads.go(s: String, +acc: String, +n: U32) -> U32:
  match s:
    case SNil{}:
      n
    case SCon{c, +t}:
      rev_heads.go(t, SCon{c, acc}, Bool.pick(U32, starts_with(acc, 'a'), (n + 1 : U32), n))

def rev_heads(s: String) -> U32:
  rev_heads.go(s, "", 0)

# Puts c in front of what is left of s after n characters, as a reader does that looks at
# a character and hands the string on with it: where c is the character s holds there,
# the result is the slice one longer and nothing is linked.
def put_back(n: Nat, +c: Char, +s: String) -> String:
  SCon{c, drop_n(n, s)}
