import Base

# Defs for --report, the passes report.bend does not cover: for each of the
# string builder (build), forward strings (fwd), rebuilt records (rebuild),
# heap frames (frames) and Bool.pick as an if (pick), a def where the pass
# applies and one for each condition that stops it. test/report.test.ts holds
# the lines each gives.
# conformance: nat-max 1000
# conformance: skip fw.inf -- it never ends

# ---- build: a loop that puts a character in front of its accumulator ----

def bd.fill.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      bd.fill.go(p, SCon{'x', acc})

# One round passes acc on as it is.
def bd.keep.go(n: Nat, c: Bool, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      match c:
        case True{}:
          bd.keep.go(p, c, acc)
        case False{}:
          bd.keep.go(p, c, SCon{'k', acc})

# One round puts a string in front of acc.
def bd.str.go(n: Nat, c: Bool, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      match c:
        case True{}:
          bd.str.go(p, c, String.append("ab", acc))
        case False{}:
          bd.str.go(p, c, SCon{'s', acc})

# A round takes acc apart and puts a character in front of the parts.
def bd.pad.go(n: Nat, +acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      match acc:
        case SNil{}:
          acc
        case SCon{h, t}:
          bd.pad.go(p, SCon{h, acc})

# acc is lazy: the base case returns a lambda and does not force it.
def bd.wrap.go(n: Nat, +acc: String) -> String -> String:
  match n:
    case 0n:
      (s: String) => String.append(acc, s)
    case 1n+p:
      bd.wrap.go(p, SCon{'w', acc})

def bd.flip(b: Bool) -> Char:
  match b:
    case True{}:
      'y'
    case False{}:
      'x'

def bd.starts(s: String) -> Bool:
  match s:
    case SNil{}:
      False{}
    case SCon{c, _}:
      Char.is_eq(c, 'x')

# The character put in front is computed from acc.
def bd.mark.go(n: Nat, +acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      bd.mark.go(p, SCon{bd.flip(bd.starts(acc)), acc})

# The base case returns a lambda that reads acc.
def bd.hold.go(n: Nat, +acc: String) -> String & (String -> String):
  match n:
    case 0n:
      (acc, (t: String) => String.append(t, acc))
    case 1n+p:
      bd.hold.go(p, SCon{'v', acc})

# The second accumulator is set to the first.
def bd.dup.go(n: Nat, +a: String, b: String) -> String:
  match n:
    case 0n:
      String.append(a, b)
    case 1n+p:
      bd.dup.go(p, SCon{'a', a}, a)

# Two defs that call each other in tail position share one loop.
@unsafe
def bd.ev.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      bd.od.go(p, SCon{'e', acc})

@unsafe
def bd.od.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      bd.ev.go(p, SCon{'o', acc})

# A character in front of a call of itself besides: the fwd pass makes the loop.
def bd.fwd.go(n: Nat, +c: Bool, +acc: String) -> String:
  match n:
    case 0n:
      acc
    case 1n+(+p):
      Bool.pick(String, c, bd.fwd.go(p, c, SCon{'a', acc}), SCon{'b', bd.fwd.go(p, c, acc)})

# ---- fwd: a character or a string in front of a call of itself ----

def fw.clean(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{c, t}:
      SCon{c, fw.clean(t)}

# The call read twice.
def fw.twice(s: String) -> String:
  match s:
    case SNil{}:
      "!"
    case SCon{c, t}:
      +r = fw.twice(t)
      SCon{c, r} ++ r

# The call's result tested.
def fw.test(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{+c, +t}:
      Bool.pick(String, String.eq(fw.test(t), ""), SCon{c, fw.test(t)}, "x")

# One arm does not read r.
def fw.unread(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{+c, t}:
      +r = fw.unread(t)
      Bool.pick(String, Char.is_eq(c, 'a'), SCon{c, r}, "x")

# One arm calls itself again.
def fw.again(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{+c, +t}:
      +r = fw.again(t)
      Bool.pick(String, Char.is_eq(c, 'a'), SCon{c, r}, SCon{c, fw.again(t)})

# A string after the call, in a value the source does not name.
def fw.tree(n: Nat) -> String:
  match n:
    case 0n:
      "."
    case 1n+p:
      +t = fw.tree(p)
      String.append(String.append(t, "("), t)

# A def whose Lisp name, $fb, is the name of the buffer: a function's name and a variable's do not meet.
def fb(c: Char) -> Char:
  c

def fw.named(s: String) -> String:
  match s:
    case SNil{}:
      SNil{}
    case SCon{c, t}:
      SCon{fb(c), fw.named(t)}

# No case ends.
@unsafe
def fw.inf(s: String) -> String:
  SCon{'a', fw.inf(s)}

# ---- rebuild: a record made from its own fields ----

type RP is Data:
  RP{a: U32, b: U32}

type RS is Data:
  RSA{x: U32, y: U32}
  RSB{x: U32, y: U32}

def rb.keep(o: RP, +k: U32) -> RP:
  RP{+a, +b} = o
  Bool.pick(RP, U32.is_eq((a + k : U32), b), RP{a, b}, RP{(a + k : U32), b})

def rb.swap(o: RP) -> RP:
  RP{+a, +b} = o
  RP{b, a}

def rb.mix(x: RP, y: RP) -> RP:
  RP{+a, +b} = x
  RP{+c, +d} = y
  RP{a, d}

def rb.flip(s: RS) -> RS:
  match s:
    case RSA{+x, +y}:
      RSB{x, y}
    case RSB{+x, +y}:
      RSB{x, y}

# ---- frames: a call of itself inside the value it returns ----

def fr.inc(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case Nil{}:
      Nil{}
    case Con{x, rest}:
      Con{(x + 1 : U32), fr.inc(rest)}

# The call's result bound to a name first: what the round does after it is the frame's.
def fr.deep(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (fr.deep(p) + 1 : U32)

# The call is what a choice tests: the choice is the frame's.
def fr.first(xs: List<&2, U32>) -> U32:
  match xs:
    case Nil{}:
      0
    case Con{+x, rest}:
      Bool.pick(U32, U32.is_eq(fr.first(rest), 0), x, (x + 1 : U32))

# The call is an argument of the next round.
def fr.round(xs: List<&2, U32>, acc: U32) -> U32:
  match xs:
    case Nil{}:
      acc
    case Con{+x, +rest}:
      fr.round(rest, fr.round(rest, (acc + x : U32)))

# The call under an and, which may not evaluate it.
def fr.all(xs: List<&2, U32>) -> Bool:
  match xs:
    case Nil{}:
      True{}
    case Con{x, rest}:
      Bool.and(U32.is_eq(x, 0), fr.all(rest))

# ---- pick: Bool.pick as an if ----

def pk.label(c: Bool, a: String, b: String) -> String:
  Bool.pick(String, c, a, b)

def pk.sign(+k: U32) -> U32:
  Bool.pick(U32, U32.is_lt(k, 10), 0, Bool.pick(U32, U32.is_lt(k, 100), 1, 2))

# Keep this a loop of several defs.
def keep_bd_ev_mutual(n: Nat, acc: String) -> String:
  bd.ev.go(n, acc)

# Keep this a loop of several defs.
def keep_bd_od_mutual(n: Nat, acc: String) -> String:
  bd.od.go(n, acc)
