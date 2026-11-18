import Base

# Loops whose string also goes to other calls: peelCl's pass 3 carries it as a cursor
# (base, index, end) through callees that only read it, walk it or return a suffix of it,
# and makes a slice only where a use needs the string itself.

type Found is Data:
  Found{at: U32, rest: String}
  Missed{}

def bool_u32(b: Bool) -> U32:
  match b:
    case True{}:
      1
    case False{}:
      0

# Whether s's head is c: a reader of pass 1.
def head_is(s: String, +c: Char) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{x, t}:
      Char.is_eq(x, c)

# (a) A callee that only reads its string: how many chars of s in a row are c, walked by
# a loop of its own (hit: whether s's head is c, read in every arm so it is never a
# thunk), through a step that does not walk it.
def lead.go(s: String, hit: Bool, +c: Char, +n: U32) -> U32:
  match s:
    case SNil{}:
      Bool.pick(U32, hit, n, n)
    case SCon{x, +t}:
      match hit:
        case True{}:
          lead.go(t, head_is(t, c), c, (n + 1 : U32))
        case False{}:
          n

def lead(+s: String, +c: Char) -> U32:
  lead.go(s, head_is(s, c), c, 0)

# The longest run of c in s: at each char, the run that starts there.
def runs.go(s: String, +c: Char, +best: U32) -> U32:
  match s:
    case SNil{}:
      best
    case SCon{x, +t}:
      +r = lead(t, c)
      +here = (r + bool_u32(Char.is_eq(x, c)) : U32)
      runs.go(t, c, Bool.pick(U32, U32.is_lt(best, here), here, best))

def runs(s: String, c: Char) -> U32:
  runs.go(s, c, 0)

# (b) Callees that return a suffix of their string: past the chars equal to c, and past
# n chars; the loop goes on from the suffix they return.
# hit: whether s's head is c; fuel: at least the length of s.
def skip_eq.go(fuel: Nat, hit: Bool, +s: String, +c: Char) -> String:
  match fuel:
    case 0n:
      Bool.pick(String, hit, s, s)
    case 1n+f:
      match hit:
        case True{}:
          match s:
            case SNil{}:
              SNil{}
            case SCon{x, +t}:
              skip_eq.go(f, head_is(t, c), t, c)
        case False{}:
          s

def skip_eq(+s: String, +c: Char) -> String:
  skip_eq.go(String.length(s), head_is(s, c), s, c)

def skip_n(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          SNil{}
        case SCon{h, +t}:
          skip_n(p, t)

# Counts the chars other than c that each round starts on; a round passes k chars, then
# the c that follow. fuel: each round takes at least one char.
def words.go(fuel: Nat, s: String, +c: Char, +k: Nat, +n: U32) -> U32:
  match fuel:
    case 0n:
      n
    case 1n+f:
      match s:
        case SNil{}:
          n
        case SCon{x, +t}:
          +u = skip_n(k, t)
          +v = skip_eq(u, c)
          +n2 = (n + bool_u32(Bool.not(Char.is_eq(x, c))) : U32)
          words.go(f, v, c, k, n2)

def words(+s: String, c: Char, k: Nat) -> U32:
  words.go(String.length(s), s, c, k, 0)

# (c) Uses that need the string itself. The rest after the first c, stored in a record
# by a callee, which therefore takes no cursor; the rest after each c, kept in a list as
# the loop goes on; a rest returned; a rest put in a string by a thunk that only one arm
# forces.
def found_at(+i: U32, +t: String) -> Found:
  Found{i, t}

def find.go(s: String, hit: Bool, +c: Char, +i: U32) -> Found:
  match s:
    case SNil{}:
      Missed{}
    case SCon{x, +t}:
      match hit:
        case True{}:
          found_at(i, t)
        case False{}:
          find.go(t, head_is(t, c), c, (i + 1 : U32))

def find(+s: String, +c: Char) -> Found:
  find.go(s, head_is(s, c), c, 0)

def tails.go(fuel: Nat, s: String, hit: Bool, +c: Char, +acc: List<&2, String>) -> List<&2, String>:
  match fuel:
    case 0n:
      acc
    case 1n+f:
      match s:
        case SNil{}:
          acc
        case SCon{x, +t}:
          match hit:
            case True{}:
              +u = skip_eq(t, c)
              tails.go(f, u, head_is(u, c), c, Con{t, acc})
            case False{}:
              tails.go(f, t, head_is(t, c), c, acc)

def tails(+s: String, +c: Char) -> List<&2, String>:
  tails.go(String.length(s), s, head_is(s, c), c, Nil{})

def after.go(fuel: Nat, +s: String, hit: Bool, +c: Char) -> String:
  match fuel:
    case 0n:
      s
    case 1n+f:
      match s:
        case SNil{}:
          SNil{}
        case SCon{x, +t}:
          match hit:
            case True{}:
              t
            case False{}:
              +u = skip_n(1n, t)
              after.go(f, u, head_is(u, c), c)

def after(+s: String, +c: Char) -> String:
  after.go(String.length(s), s, head_is(s, c), c)

def choose(b: Bool, x: String, y: String) -> String:
  match b:
    case True{}:
      x
    case False{}:
      y

def flip.go(n: Nat, s: String, +c: Char) -> String:
  match n:
    case 0n:
      match s:
        case SNil{}:
          "-"
        case SCon{x, +t}:
          choose(Char.is_eq(x, c), String.append(String.reverse(t), t), "=")
    case 1n+p:
      match s:
        case SNil{}:
          "-"
        case SCon{x, +t}:
          +u = skip_eq(t, c)
          flip.go(p, u, c)

def flip(s: String, c: Char, n: Nat) -> String:
  flip.go(n, s, c)
