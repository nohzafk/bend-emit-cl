import Base

# Where the emitted Lisp computes a value that the source may never read (README, Scope &
# Constraints). Each def here gives 7n under `bend file.bend`, which computes by need, for
# every k. The emitted Lisp gives 7n too while 2^k is a Nat it can hold, and signals the Nat cap
# past that, as Bend's native compiler does: 2^k is computed where it is written. No
# conformance run takes this file, as the two sides differ on purpose.
def pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, pow2(p))

# The initializer of a binding.
def in_let.hide(yes: Bool, dead: Nat) -> Nat:
  x = Nat.add(dead, 1n)
  Bool.pick(Nat, yes, x, 7n)

def in_let(k: Nat) -> Nat:
  in_let.hide(False{}, pow2(k))

# A field of a constructor.
type Two is Data:
  Two{a: Nat, b: Nat}

def in_field.second(t: Two) -> Nat:
  Two{a, b} = t
  b

def in_field(k: Nat) -> Nat:
  in_field.second(Two{pow2(k), 7n})

# An argument of a function value.
def in_apply.seven(x: Nat) -> Nat:
  7n

def in_apply.app(f: Nat -> Nat, x: Nat) -> Nat:
  f(x)

def in_apply(k: Nat) -> Nat:
  in_apply.app(in_apply.seven, pow2(k))

# What a round of a loop makes of its own lazy parameter: an accumulator nobody reads at the end.
def in_round.go(n: Nat, +k: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n+p:
      in_round.go(p, k, Nat.add(acc, k))

def in_round(k: Nat) -> Nat:
  in_round.go(2n, pow2(k), 0n)

# The same of a loop of two defs that one of them runs alone: what was an argument from one def to the
# other is the round's accumulator.
@unsafe
def in_round_of_two.go(n: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n+p:
      in_round_of_two.step(p, pow2(acc))

@unsafe
def in_round_of_two.step(n: Nat, acc: Nat) -> Nat:
  in_round_of_two.go(n, acc)

def in_round_of_two(k: Nat) -> Nat:
  in_round_of_two.go(1n, k)

# The same of a def that is a loop because a helper's body took its call's place: its own call now ends a
# path, so what it passes itself is the round's accumulator.
def in_round_of_sunk.pick(stop: Bool, rest: Nat) -> Nat:
  match stop:
    case True{}:
      7n
    case False{}:
      rest

def in_round_of_sunk.go(n: Nat, acc: Nat, +stop: Bool) -> Nat:
  match n:
    case 0n:
      match stop:
        case True{}:
          acc
        case False{}:
          7n
    case 1n+p:
      in_round_of_sunk.pick(stop, in_round_of_sunk.go(p, pow2(acc), stop))

def in_round_of_sunk(k: Nat) -> Nat:
  in_round_of_sunk.go(1n, k, False{})

# The last round builds the next pair from the fields it read, but nobody reads that pair.
def in_round_of_fields.go(n: Nat, r: Nat & Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n+p:
      (a, b) = r
      in_round_of_fields.go(p, (pow2(a), b))

def in_round_of_fields(k: Nat) -> Nat:
  in_round_of_fields.go(1n, (k, 0n))

# A round that takes one state apart and makes another from the pieces has not read that other one: by need,
# as written. Here the round after overwrites it unread.
def by_need_of_other.go(n: Nat, p: Nat & Nat, q: Nat & Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n:
      (a, b) = p
      Nat.add(a, b)
    case 2n:
      by_need_of_other.go(1n, (3n, 4n), q)
    case 3n:
      (a, b) = q
      by_need_of_other.go(2n, (pow2(a), b), (0n, 0n))
    case 4n+k:
      (a, b) = p
      by_need_of_other.go(k, (0n, 0n), (a, b))

def by_need_of_other(k: Nat) -> Nat:
  by_need_of_other.go(3n, (0n, 0n), (k, 0n))

def main() -> Nat:
  Nat.add(in_let(3n), Nat.add(in_field(3n), Nat.add(in_apply(3n), Nat.add(in_round(3n), Nat.add(in_round_of_two(3n), Nat.add(in_round_of_sunk(3n), in_round_of_fields(3n)))))))
