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
# size: k, through a chain of lets that each use the one before twice.
def chained(+k: U32) -> U32:
  +x0 = (k + k : U32)
  +x1 = (x0 + x0 : U32)
  +x2 = (x1 + x1 : U32)
  +x3 = (x2 + x2 : U32)
  +x4 = (x3 + x3 : U32)
  +x5 = (x4 + x4 : U32)
  +x6 = (x5 + x5 : U32)
  +x7 = (x6 + x6 : U32)
  +x8 = (x7 + x7 : U32)
  +x9 = (x8 + x8 : U32)
  +x10 = (x9 + x9 : U32)
  +x11 = (x10 + x10 : U32)
  +x12 = (x11 + x11 : U32)
  +x13 = (x12 + x12 : U32)
  +x14 = (x13 + x13 : U32)
  +x15 = (x14 + x14 : U32)
  +x16 = (x15 + x15 : U32)
  +x17 = (x16 + x16 : U32)
  +x18 = (x17 + x17 : U32)
  +x19 = (x18 + x18 : U32)
  +x20 = (x19 + x19 : U32)
  +x21 = (x20 + x20 : U32)
  +x22 = (x21 + x21 : U32)
  +x23 = (x22 + x22 : U32)
  +x24 = (x23 + x23 : U32)
  +x25 = (x24 + x24 : U32)
  +x26 = (x25 + x25 : U32)
  +x27 = (x26 + x26 : U32)
  +x28 = (x27 + x27 : U32)
  +x29 = (x28 + x28 : U32)
  +x30 = (x29 + x29 : U32)
  +x31 = (x30 + x30 : U32)
  +x32 = (x31 + x31 : U32)
  +x33 = (x32 + x32 : U32)
  +x34 = (x33 + x33 : U32)
  +x35 = (x34 + x34 : U32)
  +x36 = (x35 + x35 : U32)
  +x37 = (x36 + x36 : U32)
  +x38 = (x37 + x37 : U32)
  +x39 = (x38 + x38 : U32)
  +x40 = (x39 + x39 : U32)
  +x41 = (x40 + x40 : U32)
  +x42 = (x41 + x41 : U32)
  +x43 = (x42 + x42 : U32)
  +x44 = (x43 + x43 : U32)
  +x45 = (x44 + x44 : U32)
  +x46 = (x45 + x45 : U32)
  +x47 = (x46 + x46 : U32)
  zeros(U32.to_nat(x47), 0)
