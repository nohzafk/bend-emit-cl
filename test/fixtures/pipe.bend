import Base

# A loop to a count of 65535 takes bend's interpreter seconds per case.
# conformance: nat-max 1000 r.run rrun

# Every def below holds a "|" in a string literal. Lisp reads it as a
# character of the string, and so does the emitter's reader (sx_parse): each
# pass rewrites these defs as it would without the "|".

# Fwd: a piece in front of a call to itself.
def bars(xs: List<&2, String>) -> String:
  match xs:
    case Nil{}:
      "|"
    case Con{x, rest}:
      x ++ "|" ++ bars(rest)

# Build: a loop that puts a character in front of its accumulator.
def fence.go(n: Nat, acc: String) -> String:
  match n:
    case 0n:
      String.append("|", acc)
    case 1n+p:
      fence.go(p, SCon{'x', acc})

def fence(n: Nat) -> String:
  fence.go(n, "")

# Rebuild: a record made from its own fields, in order, is the record.
type Q is Data:
  Q{a: U32, b: U32}

def q.keep(o: Q, s: String) -> Q:
  Q{+a, +b} = o
  Bool.pick(Q, String.eq(s, "|"), Q{a, b}, Q{b, a})

def q.out(o: Q) -> U32:
  Q{+a, +b} = o
  (a + (b * 1000 : U32) : U32)

def keep(+a: U32, +b: U32, s: String) -> U32:
  q.out(q.keep(Q{a, b}, s))

# Pairs: a pair returned and taken apart at once.
def cut.go(n: Nat, +i: U32, s: String) -> U32 & String:
  match n:
    case 0n:
      (i, String.append(s, "|"))
    case 1n+p:
      cut.go(p, (i + 1 : U32), s)

def cut.of(r: U32 & String) -> String:
  (+i, t) = r
  String.append(t, Bool.pick(String, U32.is_eq(i, 0), "", "|"))

def cut(n: Nat, s: String) -> String:
  cut.of(cut.go(n, 0, s))

# Reuse: a Type-kinded record taken apart and made again.
type R is Type:
  R{s: String, n: U32}

def r.bump(o: R) -> R:
  R{s, +n} = o
  R{String.append(s, "|"), (n + 1 : U32)}

def r.run(k: Nat, o: R) -> R:
  match k:
    case 0n:
      o
    case 1n+p:
      r.run(p, r.bump(o))

def r.out(o: R) -> String:
  R{s, +n} = o
  s

def rrun(k: Nat) -> String:
  r.out(r.run(k, R{"", 0}))
