import Base

def pick_nat(cond: Bool, a: Nat, b: Nat) -> Nat:
  match cond:
    case True{}:
      a
    case False{}:
      b

def pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, pow2(p))

# The unselected branch would overflow the 2^48-1 Nat immediate limit if
# evaluated strictly; lazy parameter inference skips it when flag is True.
def lazy_choice(flag: Bool, +n: Nat) -> Nat:
  pick_nat(flag, (n + 1n : Nat), pow2(n))

# `acc` is ignored on reject=True, so strictness analysis marks it lazy;
# accumulator optimization keeps self-referential tail updates eager so
# 50,000 iterations run in O(1) stack rather than building a 50k thunk chain.
def tail_acc(reject: Bool, n: Nat, acc: Nat) -> Nat:
  match reject:
    case True{}:
      0n
    case False{}:
      match n:
        case 0n:
          acc
        case 1n+p:
          tail_acc(False{}, p, (acc + 1n : Nat))
