import Base
import ./a.bend as A
import ./b.bend as B

def total(+n: Nat) -> Nat:
  (B.sum_halves(n) + B.read(B.both(n)) : Nat)

def or_zero(m: Maybe<Nat>) -> Nat:
  match m:
    case None{}:
      0n
    case Some{value}:
      value

def unwrap(n: Nat) -> Nat:
  or_zero(A.wrap(n))

# The instance b.bend has, called from here.
def has(n: Nat, +x: Nat) -> Bool:
  List.contains(~Nat, ~A.under, n <> Nil{}, x)

# The callers are loops themselves so their rounds retain the call for SBCL to inline.
def run_tail(n: Nat, k: Nat, r: Nat) -> Nat:
  match n:
    case 0n: r
    case 1n+p: run_tail(p, 0n, A.loop_tail(k))

def run_collect(n: Nat, k: Nat, r: List<&2, Nat>) -> List<&2, Nat>:
  match n:
    case 0n: r
    case 1n+p: run_collect(p, 0n, A.loop_collect(k))

def run_buffer(n: Nat, k: Nat, r: String) -> String:
  match n:
    case 0n: r
    case 1n+p: run_buffer(p, 0n, A.loop_buffer(k))

def run_frame(n: Nat, k: Nat, r: Nat) -> Nat:
  match n:
    case 0n: r
    case 1n+p: run_frame(p, 0n, A.loop_frame(k))
