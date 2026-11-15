import Base

type Op is Data:
  AddOp{}
  SubOp{}
  DivOp{}

def apply_op(op: Op, a: U32, b: U32) -> U32:
  match op:
    case AddOp{}:
      (a + b : U32)
    case SubOp{}:
      (a - b : U32)
    case DivOp{}:
      (a / b : U32)

def safe_and(a: Bool, +b: Nat) -> Bool:
  Bool.and(a, Nat.is_eq(b, 0n))

def safe_or(a: Bool, +b: Nat) -> Bool:
  Bool.or(a, Nat.is_gt(b, 10n))

def sum_list.go(xs: List<&2, Nat>, acc: Nat) -> Nat:
  match xs:
    case []:
      acc
    case x <> rest:
      sum_list.go(rest, (acc + x : Nat))

def sum_list(xs: List<&2, Nat>) -> Nat:
  sum_list.go(xs, 0n)

def cmp_nat(a: Nat, b: Nat) -> Cmp:
  Nat.cmp(a, b)

def pair_swap(+a: Nat, +b: Nat) -> +Sigma<Nat, _ => Nat>:
  (b, a)

def parse_f32(s: String) -> Maybe<&2, F32>:
  F32.read(s)
