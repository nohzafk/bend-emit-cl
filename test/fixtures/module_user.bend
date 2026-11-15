import Base
import ./symbols.bend as S

def chain_sum(a: Nat, b: Nat) -> Nat:
  n1 = S.step(S.Empty{}, S.replace(a))
  n2 = S.step(n1, b)
  S.go(n2)
