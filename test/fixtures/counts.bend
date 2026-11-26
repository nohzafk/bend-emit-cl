import Base

# Which Nat parameters count rounds (describe() marks them `counts`): the def matches on
# the parameter with a zero and a successor case, and passes the predecessor on to a
# parameter that counts.

# counts: the predecessor goes to the same parameter.
def direct(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (direct(p) + 1 : U32)

# counts, both: the predecessor goes round through a second def.
@unsafe
def ev(n: Nat) -> U32:
  match n:
    case 0n:
      1
    case 1n+p:
      od(p)

@unsafe
def od(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      ev(p)

# counts: the self calls are arguments of Bool.pick.
def walk(n: Nat, +acc: U32) -> U32:
  match n:
    case 0n:
      acc
    case 1n+(+p):
      Bool.pick(U32, U32.is_eq((acc .&. 1 : U32), 1), walk(p, (acc + 3 : U32)), walk(p, (acc + 1 : U32)))

# counts: a let only names the predecessor.
def named(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+k:
      +j = k
      named(j)

# counts: the predecessor of the predecessor.
def twos(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n:
      1
    case 2n+q:
      twos(q)

# counts nowhere: its parameter 1 is not matched, so passing the predecessor there is no recursion.
def spend(a: Nat, b: Nat) -> Nat:
  Nat.add(a, b)

def passes(n: Nat, k: Nat) -> Nat:
  match n:
    case 0n:
      k
    case 1n+p:
      spend(k, p)

# counts nowhere: the predecessor is passed on, but to a parameter that does not count.
def hop(n: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+p:
      spend(p, 1n)

# counts nowhere: a Nat used as a number.
def arith(r: Nat, base: Nat, g: Nat) -> Nat:
  Nat.add(Nat.mul(r, base), g)

# counts nowhere: the call is on an expression over the predecessor, not on the predecessor.
@unsafe
def regrow(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      regrow(Nat.add(p, 1n))

@unsafe
def regrow2(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      regrow2(1n+p)

# counts nowhere: the call is on the parameter itself, not on its predecessor.
@unsafe
def same(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      same(n)

# counts nowhere: a parameter is passed on where the predecessor of the other goes, and
# neither one's predecessor goes to a parameter that counts.
@unsafe
def swap(n: Nat, m: Nat) -> U32:
  match n:
    case 0n:
      match m:
        case 0n:
          0
        case 1n+q:
          1
    case 1n+p:
      swap(m, p)

# counts nowhere: a successor case but no zero case.
@unsafe
def nozero(n: Nat) -> U32:
  match n:
    case 1n+p:
      nozero(p)
    case _:
      0

# counts nowhere: no zero case, no successor case.
@unsafe
def lone(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case _:
      lone(n)

# counts nowhere: the recursion is on a U32.
@unsafe
def down(n: U32) -> U32:
  match n:
    case 0:
      0
    case _:
      down((n - 1 : U32))

# counts: n is handed as it is to direct, whose n counts.
def start(n: Nat, k: Nat) -> U32:
  direct(n)

# counts: the predecessor goes to start, whose n counts because it is handed on.
def outer(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      start(p, 0n)
