import Base

# A count down whose rounds go through a Bool.pick: the self call sits in one
# arm, in tail position, so the def is a loop and a long count needs no stack.
def walk(n: Nat, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+(+p):
      Bool.pick(U32, U32.is_eq((acc .&. 1 : U32), 1), walk(p, (acc + 3 : U32)), walk(p, (acc + 1 : U32)))

# n rounds of recursion that is not a tail call.
def deep(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (deep(p) + 1 : U32)

# Only the arm the test selects runs: the other is deep(n).
def guard(c: Bool, n: Nat) -> U32:
  Bool.pick(U32, c, 7, deep(n))

# A pick of strings, whose value's type is no scalar.
def label(c: Bool, a: String, b: String) -> String:
  Bool.pick(String, c, a, b)

def labels(n: U32) -> String:
  label(U32.is_eq((n .&. 1 : U32), 1), "odd", "even")
