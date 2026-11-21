import Base

# A def that ends in a call of a function value: the call is a jump, however long the chain of continuations is.
def add_then(h: U32, k: U32 -> U32, r: U32) -> U32:
  k((r + h : U32))

def sum_k(xs: List<U32>, k: U32 -> U32) -> U32:
  match xs:
    case Nil{}:
      k(0)
    case Con{h, t}:
      sum_k(t, add_then(h, k))

def ident(r: U32) -> U32:
  r

# conformance: skip ones -- Bend does not type the list the harness's driver gives it
def ones(n: Nat, acc: List<U32>) -> List<U32>:
  match n:
    case 0n:
      acc
    case 1n+p:
      ones(p, 1 <> acc)

def run(n: Nat) -> U32:
  sum_k(ones(n, []), ident)

# A loop that ends in a call of a function value, and a def that comes round through it.
def walk(n: Nat, k: U32 -> U32) -> U32:
  match n:
    case 0n:
      k(1)
    case 1n+p:
      walk(p, k)

def again(m: Nat, acc: U32, r: U32) -> U32:
  match m:
    case 0n:
      (acc + r : U32)
    case 1n+q:
      walk(3n, again(q, (acc + r : U32)))

# A call of such a def that is not where a def ends says the type the def's declaration does not.
def more(n: Nat) -> U32:
  (run(n) + 1 : U32)

def main() -> U32:
  (more(100n) + again(50n, 0, 0) : U32)
