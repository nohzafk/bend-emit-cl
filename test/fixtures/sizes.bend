import Base

# Which U32 parameters describe() marks as sizes: the def makes a Nat of the U32 by U32.to_nat,
# with only arithmetic between, and passes it to a parameter that counts rounds; or it hands the
# U32 on, itself or under arithmetic, to a U32 parameter that is a size.

# counts: the predecessor goes to the same parameter.
def zeros(n: Nat, acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+p:
      zeros(p, (acc + 1 : U32))

# size: the Nat made of k goes to a parameter that counts.
def direct(k: U32) -> U32:
  zeros(U32.to_nat(k), 0)

# size: arithmetic on the U32 before U32.to_nat.
def shifted(k: U32) -> U32:
  zeros(U32.to_nat((k >> 4n : U32)), 0)

# size, w only: arithmetic on the Nat after U32.to_nat; the offset is not.
def scaled(w: U32, off: U32) -> U32:
  zeros((U32.to_nat(w) * 2n : Nat), off)

# size, a and b: both are in the arithmetic.
def both(a: U32, b: U32) -> U32:
  zeros(U32.to_nat((a + 66 - b : U32)), 0)

# size: a let names the arithmetic.
def named(k: U32) -> U32:
  +m = (k + 3 : U32)
  zeros(U32.to_nat(m), 0)

# size: k is handed as it is to a size.
def handed(k: U32) -> U32:
  direct(k)

# size: k is handed on under arithmetic to a size.
def handed_sum(k: U32) -> U32:
  direct((k * 2 : U32))

# size, through a second def: k goes to handed, whose k is a size.
def through(k: U32) -> U32:
  handed(k)

# size, both: the sizes go round through two defs.
@unsafe
def ping(k: U32, m: U32) -> U32:
  match m:
    case 0:
      direct(k)
    case _:
      pong(k, (m - 1 : U32))

@unsafe
def pong(k: U32, m: U32) -> U32:
  ping(k, m)

# not a size: k only selects by comparison.
def compared(k: U32) -> U32:
  Bool.pick(U32, U32.is_lt(k, 5), zeros(3n, 0), zeros(2n, 0))

# not a size: k is only stored.
def stored(k: U32) -> U32 & U32:
  (k, 1)

# not a size: U32.to_nat(k) is used as a value, passed to a parameter that does not count.
def spend(n: Nat, x: U32) -> U32:
  (U32.from_nat(n) + x : U32)

def as_value(k: U32) -> U32:
  spend(U32.to_nat(k), 0)

# not a size: the U32 goes to a parameter of a def that is no size.
def passes(k: U32) -> U32:
  spend(3n, k)

# not a size: the Nat is made of a call of a def, which is not arithmetic on k.
def twice(+k: U32) -> U32:
  (k + k : U32)

def opaque(k: U32) -> U32:
  zeros(U32.to_nat(twice(k)), 0)
