import Base

type SplitResult is Data:
  Split{head: Char, rest: String}
  EmptyStr{}

# Head-only inspection eligible for peelCl Pass 1 ($peel inline helper).
def starts_with(s: String, ch: Char) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{c, _}:
      Char.is_eq(c, ch)

# Single-arg head-only reader whose call has no inner s-exp args, triggering
# peelCl Pass 2 register peeling in tail-walking loops.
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

# Tail-walking counter eligible for Pass 2 index/len register peeling.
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
# peeled String.get reads a slice in place, so this walk stays linear.
def count_pairs.go(s: String, +target: Char, acc: Nat) -> Nat:
  match s:
    case SNil{}:
      acc
    case SCon{c, +rest}:
      hit = Bool.and(Char.is_eq(c, target), is_char(String.get(rest, 0n), target))
      count_pairs.go(rest, target, (acc + bool_nat(hit) : Nat))

def count_pairs(s: String, target: Char) -> Nat:
  count_pairs.go(s, target, 0n)
