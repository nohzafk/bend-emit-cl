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
