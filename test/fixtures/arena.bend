import Base

# Public functions that an emitter run with --arena wraps in an arena, and the
# ones it must leave on the heap.

# A tree of n levels has 2^n forks, dup(n) prints 2^n paths, and bend's
# interpreter overflows its stack on a Nat sum or product past about 10^4.
# conformance: nat-max 1000
# conformance: nat-max 6 build names text
# conformance: nat-max 10 dup
# conformance: nat-max 20 cube

type Tree is Data:
  Tip{}
  Fork{left: Tree, name: String, size: Nat, right: Tree}

# A result made in the arena: structs, appended strings, numbers, a singleton.
def build(+n: Nat, +s: String) -> Tree:
  match n:
    case 0n:
      Tip{}
    case 1n+p:
      Fork{build(p, String.append(s, "l")), String.append(s, "!"), (1n + p : Nat), build(p, String.append(s, "r"))}

def names.go(t: Tree, acc: List<&2, String>) -> List<&2, String>:
  match t:
    case Tip{}:
      acc
    case Fork{l, name, _, r}:
      names.go(l, name <> names.go(r, acc))

# A list of strings.
def names(+n: Nat, +s: String) -> List<&2, String>:
  names.go(build(n, s), [])

def join.go(xs: List<&2, String>, acc: String) -> String:
  match xs:
    case []:
      acc
    case x <> rest:
      join.go(rest, String.append(acc, x))

# One string appended from many.
def text(+n: Nat, +s: String) -> String:
  join.go(names(n, s), "")

# The rest of a heap string after n chars: a slice of an argument.
def drop_n(n: Nat, +s: String) -> String:
  match n:
    case 0n:
      s
    case 1n+p:
      match s:
        case SNil{}:
          SNil{}
        case SCon{h, +t}:
          drop_n(p, t)

# A heap argument handed back in a new pair, beside a slice of another.
def keep(t: Tree, n: Nat, +s: String) -> Tree & String:
  (t, drop_n(n, s))

# Reads a char of a string that a heap argument holds.
def initial(t: Tree) -> Char:
  match t:
    case Tip{}:
      '?'
    case Fork{_, name, _, _}:
      match name:
        case SNil{}:
          '-'
        case SCon{c, _}:
          c

# Reads the second char of a string that a heap argument holds: its tail.
def second_ch(t: Tree) -> Char:
  match t:
    case Tip{}:
      '?'
    case Fork{_, name, _, _}:
      match name:
        case SNil{}:
          '-'
        case SCon{_, rest}:
          match rest:
            case SNil{}:
              '-'
            case SCon{c, _}:
              c

def fill.go(n: Nat, a: Array<U32>, +i: U32) -> Array<U32>:
  match n:
    case 0n:
      a
    case 1n+p:
      fill.go(p, Array.set(U32, a, i, (i * 3 : U32)), (i + 1 : U32))

# An array made in the arena.
def fill(depth: Nat, n: Nat) -> Array<U32>:
  fill.go(n, Array.new(U32, depth, 0), 0)

# A heap array of numbers, updated in place.
def bump(a: Array<U32>, +i: U32) -> Array<U32>:
  Array.set(U32, a, i, (i + 7 : U32))

def dup.go(+t: Tree) -> Tree:
  Fork{t, "x", 1n, t}

# One subtree used twice at each level: 2n+1 objects, 2^n paths.
def dup(+n: Nat) -> Tree:
  match n:
    case 0n:
      Tip{}
    case 1n+p:
      dup.go(dup(p))

def pair_up(+n: Nat) -> Nat & Bool:
  ((n * 2n : Nat), Nat.is_gt(n, 3n))

# Past 2^48 this ends in an error.
def cube(+n: Nat) -> Nat:
  (n * (n * n : Nat) : Nat)

# Left on the heap: a function comes in, a type is not known, an array of
# pointers is updated in place. adder runs in an arena: the emitter gives the
# function it returns a second parameter.
def apply(f: Nat -> Nat, x: Nat) -> Nat:
  f(x)

def adder(k: Nat) -> Nat -> Nat:
  (x: Nat) => (x + k : Nat)

def head_or(-A: Data, xs: List<&2, A>, d: A) -> A:
  match xs:
    case []:
      d
    case h <> _:
      h

def put(a: Array<String>, +i: U32, s: String) -> Array<String>:
  Array.set(String, a, i, s)

# Left on the heap: a function comes in inside a record. A closure made on the heap may hold
# a delayed argument, and its value, computed in an arena, would stay in that heap object.
type Step is Type:
  Step{run: Nat -> Nat, by: Nat}

def step(s: Step, x: Nat) -> Nat:
  Step{run, by} = s
  run((x + by : Nat))

# Left on the heap: one type at two indices, a number at the first and a function at the
# second. The second is checked though the type was met before, at another index.
def Slot(n: Nat) -> Type:
  match n:
    case 0n:
      U32
    case 1n+p:
      U32 -> List<U32>

type Held<-n: Nat> is Type:
  Hold{x: Slot(n)}

type Both is Type:
  Both{plain: Held<0n>, later: Held<1n>}

def both(b: Both) -> List<U32>:
  Both{p, l} = b
  Hold{n} = p
  Hold{k} = l
  k(n)

# Runs in an arena: a type that holds itself at the same index is checked once.
type Chain<-n: Nat> is Data:
  End{}
  Link{v: U32, rest: Chain<n>}

def chain_sum(c: Chain<3n>, acc: U32) -> U32:
  match c:
    case End{}:
      acc
    case Link{v, rest}:
      chain_sum(rest, (acc + v : U32))
