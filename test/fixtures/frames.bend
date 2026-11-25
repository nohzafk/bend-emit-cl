import Base

# Functions that call themselves and then go on with the answer. The Heap
# Frames Pass makes each a loop that keeps what the rest of the work needs on a
# list, the values a frame's hole reads, instead of a closure per frame.
# A cons in front of the call needs no frame: it is a loop that links the cells
# forward (cells.bend). So inc, zeros and sub put their values in front through
# put, a def, whose call is a hole as a cons was.
def put(x: U32, ys: List<&2, U32>) -> List<&2, U32>:
  x <> ys

# One site; its hole reads one value.
def inc(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      put((x + 1 : U32), inc(t))

# One site; its hole reads no value: a frame is one cons all the same.
def zeros(xs: List<&2, U32>) -> List<&2, U32>:
  match xs:
    case []:
      []
    case x <> t:
      put(0, zeros(t))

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
      put((x - k : U32), sub(t, (k + 1 : U32)))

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

# A function value made in a hole reads the result of the frame it was made in, not what a
# later frame put in the loop's result variables.
def held.count(r: (U32 -> U32) & U32) -> U32:
  (g, n) = r
  n

def held.apply(r: (U32 -> U32) & U32) -> U32:
  (g, n) = r
  g(0)

def held.f(n: Nat) -> (U32 -> U32) & U32:
  match n:
    case 0n:
      ((x: U32) => x, 3)
    case 1n+p:
      r = held.f(p)
      ((x: U32) => (x + held.count(r) : U32), 7)

def held(n: Nat) -> U32:
  held.apply(held.f(n))

# A choice of two pairs with the call of itself in one end: the round ends there, in a frame.
def chose.step(r: U32 & U32) -> U32 & U32:
  (a, b) = r
  ((a + 1 : U32), b)

def chose.f(n: Nat, c: Bool) -> U32 & U32:
  match n:
    case 0n:
      (0, 0)
    case 1n+p:
      Bool.pick(U32 & U32, c, (1, 0), chose.step(chose.f(p, False{})))

def chose.fst(r: U32 & U32) -> U32:
  (a, b) = r
  a

def chose(n: Nat) -> U32:
  chose.fst(chose.f(n, False{}))

# A choice with a frame in one end and a bare call of itself in the other, in a loop that
# gives two values: the bare call is the next round.
def mixf.step(r: U32 & U32) -> U32 & U32:
  (a, b) = r
  ((a + 1 : U32), (b * 3 : U32))

def mixf.f(n: Nat, c: Bool, p: U32 & U32) -> U32 & U32:
  match n:
    case 0n:
      p
    case 1n+k:
      (+a, +b) = p
      +j = k
      Bool.pick(U32 & U32, c, mixf.step(mixf.f(j, False{}, (b, a))), mixf.f(j, U32.is_eq((a % 100 : U32), 7), (b, (a + 1 : U32))))

def mixf.fst(r: U32 & U32) -> U32:
  (a, b) = r
  ((a * 3 : U32) + b : U32)

def mixf(n: Nat) -> U32:
  mixf.fst(mixf.f(n, False{}, (1, 2)))

# A string piece that is computed, in front of a call of itself whose argument is given as
# two values: the piece is bound in front of them, and the def is a loop over a buffer.
def emitf.code(s: String, +acc: U32) -> U32:
  match s:
    case SNil{}:
      acc
    case SCon{Chr{y}, t}:
      emitf.code(t, ((acc * 31 : U32) + y : U32))

def emitf.step(a: U32, b: U32) -> U32 & U32:
  match a:
    case 0:
      (b, 1)
    case _:
      ((a - 1 : U32), (b + 2 : U32))

def emitf.go(n: Nat, p: U32 & U32) -> String:
  match n:
    case 0n:
      "."
    case 1n+k:
      (+a, +b) = p
      SCon{Chr{(65 + (a % 26) : U32)}, emitf.go(k, emitf.step(b, (a + 7 : U32)))}

def emitf(n: Nat) -> U32:
  emitf.code(emitf.go(n, (1, 2)), 0)

# A list built in front of a call of itself whose argument is given as two values: the
# values are bound around the call, and the frame analysis looks under the binding.
def fltf.go(n: Nat, p: U32 & U32) -> List<&2, U32>:
  match n:
    case 0n:
      []
    case 1n+k:
      (+a, +b) = p
      a <> fltf.go(k, emitf.step(b, (a + 7 : U32)))

def fltf.sum(xs: List<&2, U32>, +acc: U32) -> U32:
  match xs:
    case []:
      acc
    case h <> t:
      fltf.sum(t, ((acc * 31 : U32) + h : U32))

def fltf(n: Nat) -> U32:
  fltf.sum(fltf.go(n, (1, 2)), 0)

# Checked Nat arithmetic around the self-call is part of the frame's hole.
def half(n: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n:
      0n
    case 2n+q:
      1n+half(q)

def half_call(n: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n:
      0n
    case 2n+q:
      Nat.add(1n, half_call(q))

# The result is 2^n - 1; cap comparison inputs to keep the reference run small.
# conformance: nat-max 12 dbl
def dbl(n: Nat) -> Nat:
  match n:
    case 0n:
      0n
    case 1n+p:
      Nat.add(Nat.mul(2n, dbl(p)), 1n)
