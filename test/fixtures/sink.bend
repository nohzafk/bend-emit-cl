import Base

# Once the choice takes the helper's place, only a miss recurs, and that call ends the path.
def find.pick(same: Bool, more: Bool, rest: Bool) -> Bool:
  match same:
    case True{}:
      True{}
    case False{}:
      Bool.and(more, rest)

def find(+needle: U32, xs: List<&2, U32>, +more: Bool) -> Bool:
  match xs:
    case []:
      False{}
    case h <> t:
      find.pick(U32.is_eq(needle, h), more, find(needle, t, more))

# The helper takes the rest of the search as a function and calls it on a miss, as Base's List.any.if does.
# With the helper's body at the call the function is called where it is written: its body is there too.
def held.else(rest: Unit -> Bool, hit: Bool) -> Bool:
  match hit:
    case False{}:
      rest(Unit{})
    case True{}:
      True{}

def held(+needle: U32, xs: List<&2, U32>) -> Bool:
  match xs:
    case []:
      False{}
    case h <> t:
      held.else(u => held(needle, t), U32.is_eq(needle, h))

# Only the bad arm reads the error value. The host test supplies k = 60n.
def fail_if.pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, fail_if.pow2(p))

def fail_if(bad: Bool, err: Nat, ok: Nat) -> Nat:
  match bad:
    case True{}:
      err
    case False{}:
      ok

def check(bad: Bool, k: Nat, ok: Nat) -> Nat:
  fail_if(bad, fail_if.pow2(k), ok)

# Two reads on one path need to share the same computed argument.
def twice.pick(yes: Bool, +value: Nat) -> Nat:
  match yes:
    case True{}:
      Nat.add(value, value)
    case False{}:
      7n

def twice(yes: Bool, k: Nat) -> Nat:
  twice.pick(yes, fail_if.pow2(k))

# Keep the function in a field so it stays a value instead of becoming a def's next parameter.
type Closure is Type:
  Closure{run: U32 -> U32}

def captured.pick(yes: Bool, value: U32) -> Closure:
  match yes:
    case True{}:
      Closure{(x: U32) => (x + value : U32)}
    case False{}:
      Closure{(x: U32) => x}

def captured.run(c: Closure, y: U32) -> U32:
  Closure{run} = c
  run(y)

def captured(yes: Bool, x: U32, y: U32) -> U32:
  captured.run(captured.pick(yes, (x + 1 : U32)), y)

# Both arms read a and b. Only the true arm reads late.
def ordered.pick(yes: Bool, a: U32, b: U32, late: U32) -> U32:
  match yes:
    case True{}:
      ((a + b : U32) + late : U32)
    case False{}:
      (a + b : U32)

def ordered(yes: Bool, x: U32, y: U32, z: U32) -> U32:
  ordered.pick(yes, (x + 1 : U32), (y * 2 : U32), (z - 3 : U32))

# The recursive result is read on both paths; only extra could sink.
def collect.join(first: U32, yes: Bool, extra: U32) -> U32:
  match yes:
    case True{}:
      (first + extra : U32)
    case False{}:
      first

def collect(n: Nat, +yes: Bool, +x: U32) -> U32:
  match n:
    case 0n:
      7
    case 1n+p:
      collect.join(collect(p, yes, x), yes, (x + 1 : U32))

# A record made for a helper that takes it apart on every path: with the helper's body at the call the
# record is bound and only read apart, so it is not made. near and far are read on one path of made, so
# they may hold thunks: each is read where the record was made.
type View is Data:
  View{a: Nat, b: Nat}

def made.pick(yes: Bool, x: Nat, y: Nat) -> Nat:
  match yes:
    case True{}:
      x
    case False{}:
      y

def made.apart(v: View, yes: Bool, extra: Nat) -> Nat:
  View{a, b} = v
  made.pick(yes, Nat.add(a, b), extra)

def made(go: Bool, yes: Bool, +near: Nat, far: Nat) -> Nat:
  match go:
    case False{}:
      0n
    case True{}:
      made.apart(View{near, far}, yes, Nat.add(near, 1n))

def made.of(go: Bool, yes: Bool, +k: Nat) -> Nat:
  made(go, yes, fail_if.pow2(k), fail_if.pow2(k))

# A loop with a frame at one call of itself (Opt: with the character or without, the first call's value
# read after it) and, where the string is read in place, a call of itself that ends the path (One: the
# function steps.then calls is called where it is written).
type Step is Data:
  One{c: Char}
  Opt{c: Char}

def steps.then(rest: Unit -> Bool, hit: Bool) -> Bool:
  match hit:
    case False{}:
      False{}
    case True{}:
      rest(Unit{})

def steps.or(first: Bool, rest: Bool) -> Bool:
  match first:
    case True{}:
      True{}
    case False{}:
      rest

def steps(+fuel: Nat, ps: List<&2, Step>, +s: String) -> Bool:
  match fuel:
    case 0n:
      False{}
    case 1n+k:
      match ps:
        case []:
          String.is_empty(s)
        case Con{p, +rest}:
          match p:
            case One{c}:
              match s:
                case SNil{}:
                  False{}
                case SCon{x, +t}:
                  steps.then(u => steps(k, rest, t), Char.is_eq(x, c))
            case Opt{c}:
              steps.or(steps(k, One{c} <> rest, s), steps(k, rest, s))

def steps.of(n: Nat) -> Bool:
  Bool.and(steps(20n, Opt{'a'} <> One{'b'} <> Opt{'c'} <> [], "bc"),
    Bool.and(steps(20n, Opt{'a'} <> One{'b'} <> Opt{'c'} <> [], "abc"), Bool.not(steps(n, Opt{'a'} <> One{'b'} <> [], "ac"))))

# The helper is Bool.or and Bool.and themselves: the def's own call is the operand read once the first
# decides, so it ends a path and each is a loop.
def any_zero.or(hit: Bool, rest: Bool) -> Bool:
  Bool.or(hit, rest)

def any_zero(xs: List<&2, U32>) -> Bool:
  match xs:
    case []:
      False{}
    case h <> t:
      any_zero.or(U32.is_eq(h, 0), any_zero(t))

def none_zero.and(hit: Bool, rest: Bool) -> Bool:
  Bool.and(Bool.not(hit), rest)

def none_zero(xs: List<&2, U32>) -> Bool:
  match xs:
    case []:
      True{}
    case h <> t:
      none_zero.and(U32.is_eq(h, 0), none_zero(t))

# A leaf stores the exponent, so its value is computed only when the walk visits it.
type SearchTree is Data:
  SearchEmpty{}
  SearchLeaf{k: Nat}
  SearchFork{left: SearchTree, right: SearchTree}

# A hit wins without reading the fallback.
def right.then.left(first: Maybe<&2, Nat>, fallback: Maybe<&2, Nat>) -> Maybe<&2, Nat>:
  match first:
    case Some{k}:
      Some{k}
    case None{}:
      fallback

# Walk the right branch with the left in a frame; on a miss, jump to the saved left branch.
def tree.walk(tree: SearchTree) -> Maybe<&2, Nat>:
  match tree:
    case SearchEmpty{}:
      None{}
    case SearchLeaf{k}:
      Some{fail_if.pow2(k)}
    case SearchFork{left, right}:
      right.then.left(tree.walk(right), tree.walk(left))

# Report a miss as zero; a leaf's power of two is never zero.
def tree.answer(result: Maybe<&2, Nat>) -> Nat:
  match result:
    case Some{k}:
      k
    case None{}:
      0n

# Independently choose which branches contain a leaf; the left exponent can exceed the Nat cap.
def tree.of(left: Bool, right: Bool, k: Nat) -> Nat:
  tree.answer(tree.walk(SearchFork{Bool.pick(SearchTree, left, SearchLeaf{k}, SearchEmpty{}), Bool.pick(SearchTree, right, SearchLeaf{3n}, SearchEmpty{})}))

# A leaf is small when its power of two is under 64; which is asked only where strict says so.
def tree.small.leaf(strict: Bool, value: Nat) -> Bool:
  match strict:
    case True{}:
      Nat.is_lt(value, 64n)
    case False{}:
      True{}

# Both branches of a fork, in an and: the second is the next round, and the first leaves a frame whose rest
# is the choice between that round and False.
def tree.small(tree: SearchTree, +strict: Bool) -> Bool:
  match tree:
    case SearchEmpty{}:
      True{}
    case SearchLeaf{k}:
      tree.small.leaf(strict, fail_if.pow2(k))
    case SearchFork{left, right}:
      Bool.and(tree.small(left, strict), tree.small(right, strict))

# Two leaves under a fork under a fork.
def tree.small.of(strict: Bool, a: Nat, b: Nat) -> Bool:
  tree.small(SearchFork{SearchFork{SearchLeaf{a}, SearchLeaf{b}}, SearchEmpty{}}, strict)

# Build a spine on the chosen side, with an empty subtree on the other side.
def tree.grow(n: Nat, +right: Bool, tip: SearchTree) -> SearchTree:
  match n:
    case 0n:
      tip
    case 1n+p:
      match right:
        case True{}:
          tree.grow(p, right, SearchFork{SearchEmpty{}, tip})
        case False{}:
          tree.grow(p, right, SearchFork{tip, SearchEmpty{}})

# Descend through one saved left branch at each fork, then unwind on a hit.
def tree.deep.right(n: Nat) -> Nat:
  tree.answer(tree.walk(tree.grow(n, True{}, SearchLeaf{4n})))

# Jump to the saved left branch after each empty right branch.
def tree.deep.left(n: Nat) -> Nat:
  tree.answer(tree.walk(tree.grow(n, False{}, SearchLeaf{5n})))

# Keep the generated recursion cheap and every generated power within the Nat cap.
# conformance: nat-max 12
