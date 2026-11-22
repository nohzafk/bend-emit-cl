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

# Keep the generated recursion cheap and every generated power within the Nat cap.
# conformance: nat-max 12
