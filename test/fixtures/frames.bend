import Base

# Functions that call themselves and then go on with the answer. The Heap
# Frames Pass makes each a loop that keeps what the rest of the work needs on a
# list, the values a frame's hole reads, instead of a closure per frame.

# One site; its hole reads one value.
def inc(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      (x + 1 : U32) <> inc(t)

# One site; its hole reads no value: a frame is one cons all the same.
def zeros(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      0 <> zeros(t)

# Two sites in one function, each with its own hole and values.
def two(xs: List<&2, U32>, +k: U32) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      match t:
        case []:
          (x - k : U32) <> two(t, k)
        case y <> u:
          (y - k : U32) <> ((x * 2 : U32) <> two(u, (k + 1 : U32)))

# A hole that reads two values, in an order that matters.
def sub(xs: List<&2, U32>, +k: U32) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      (x - k : U32) <> sub(t, (k + 1 : U32))

# A pair result whose hole takes the pair apart, through a function that does.
def total.con(x: U32, r: List<&2, U32> & U32) -> List<&2, U32> & U32:
  (t, n) = r
  ((x * 3 : U32) <> t, (n + 1 : U32))

def total(xs: List<&2, U32>, +n: U32) -> List<&2, U32> & U32:
  match xs:
    case []:
      ([], n)
    case +x <> t:
      total.con(x, total(t, (n + x : U32)))

def total.ys(r: List<&2, U32> & U32) -> List<&2, U32>:
  (ys, n) = r
  ys

def total.n(r: List<&2, U32> & U32) -> U32:
  (ys, n) = r
  n

def total_list(xs: List<&2, U32>) -> List<&2, U32>:
  total.ys(total(xs, 0))

def total_count(xs: List<&2, U32>) -> U32:
  total.n(total(xs, 0))

# A pair result whose hole makes a closure that reads the pair: the closure runs
# after the frames below it have been unwound, so it must see this frame's pair.
# The pair holds a function, so step uses it once: peek hands back its count
# with a pair of the same parts, which the closure reads.
def count(r: (U32 -> U32) & U32) -> U32:
  (g, n) = r
  n

def apply(r: (U32 -> U32) & U32, x: U32) -> U32:
  (g, n) = r
  g(x)

def peek(r: (U32 -> U32) & U32) -> U32 & ((U32 -> U32) & U32):
  (g, +n) = r
  (n, (g, n))

def step.go(t: U32 & ((U32 -> U32) & U32)) -> (U32 -> U32) & U32:
  (n, s) = t
  ((x: U32) => (x + count(s) : U32), (n + 1 : U32))

def step(r: (U32 -> U32) & U32) -> (U32 -> U32) & U32:
  step.go(peek(r))

def chain(n: Nat) -> (U32 -> U32) & U32:
  match n:
    case 0n:
      ((x: U32) => x, 0)
    case 1n+p:
      step(chain(p))

def answer(n: Nat) -> U32:
  apply(chain(n), 10)

# A hole that calls a function named c: in Lisp $c, a function's name and not a
# variable, so the pass takes it as any other.
def c(x: U32, ys: List<&2, U32>) -> List<&2, U32>:
  x <> ys

def cons_c(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      c(x, cons_c(t))

# A parameter the body does not read: the loop's declaration of it names the loop's slot.
def spare(xs: List<&2, U32>, u: U32) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      x <> spare(t, 0)
