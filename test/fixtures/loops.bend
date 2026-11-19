import Base

# A loop whose registers are all strict: n, i and acc are read on every path.
# The step is a Bool.pick, whose own return type is its type parameter.
def mix.go(n: Nat, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (acc .^. i : U32)
    case 1n+p:
      +odd = U32.is_eq((i .&. 1 : U32), 1)
      +step = Bool.pick(U32, odd, 3, 5)
      mix.go(p, (i + step : U32), ((acc * 31 : U32) + i : U32))

def mix(n: Nat) -> U32:
  mix.go(n, 0, 0)

# A match on the low bit whose two arms go round to two defs of the loop with the same argument:
# the rounds differ only in the def they go to.
@unsafe
def bit.a(+i: U32) -> U32:
  match i:
    case U32{WCon{False{}, w}}: bit.b(0)
    case U32{WCon{True{}, w}}: bit.c(0)

@unsafe
def bit.b(+i: U32) -> U32:
  match i:
    case 0: 10
    case _: bit.a(i)

@unsafe
def bit.c(+i: U32) -> U32:
  match i:
    case 0: 20
    case _: bit.a(i)

# A function value that calls the loop's def, taken by a def that works on what it returns.
def lam.invoke(f: U32 -> U32, n: U32) -> U32:
  (f(n) + 7 : U32)

@unsafe
def lam.step(+n: U32) -> U32:
  match n:
    case 0: 10
    case 1: lam.step(0)
    case _: lam.invoke((x: U32) => lam.step(x), 1)
