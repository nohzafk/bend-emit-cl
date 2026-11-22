import Base

# Computed where written: a binding initializer, a constructor field, an argument of
# a direct call or a function value, and the next values of a loop round.
# Not reached: an untaken match arm, an untaken Bool.pick side, the second operand
# after Bool.and or Bool.or has its answer, and the body of an uncalled function.
# Bend's interpreter returns 7n for each case; the emitted Lisp signals the Nat cap
# when a case computes 2^k and k is at least 48. No conformance run takes this file.
def pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, pow2(p))

# The initializer of a binding.
def in_let.hide(yes: Bool, k: Nat) -> Nat:
  +x = pow2(k)
  Bool.pick(Nat, yes, Nat.add(x, x), 7n)

def in_let(k: Nat) -> Nat:
  in_let.hide(False{}, k)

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

# A loop round computes its next accumulator.
def in_round.go(n: Nat, +k: Nat, acc: Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n+p:
      in_round.go(p, k, Nat.add(acc, pow2(k)))

def in_round(k: Nat) -> Nat:
  in_round.go(1n, k, 0n)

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

# The sink pass puts the recursive call in the helper arm that reads it, making a loop.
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

# A round builds one state from pieces of another; the next round overwrites it.
def in_round_of_other.go(n: Nat, p: Nat & Nat, q: Nat & Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n:
      (a, b) = p
      Nat.add(a, b)
    case 2n:
      in_round_of_other.go(1n, (3n, 4n), q)
    case 3n:
      (a, b) = q
      in_round_of_other.go(2n, (pow2(a), b), (0n, 0n))
    case 4n+k:
      (a, b) = p
      in_round_of_other.go(k, (0n, 0n), (a, b))

def in_round_of_other(k: Nat) -> Nat:
  in_round_of_other.go(3n, (0n, 0n), (k, 0n))

# An argument of a direct call whose selected arm returns a constant.
def in_arg.choose(c: Bool, +x: Nat) -> Nat:
  match c:
    case True{}:
      Nat.add(x, x)
    case False{}:
      7n

def in_arg(k: Nat) -> Nat:
  in_arg.choose(False{}, pow2(k))

# A binding's initializer whose one read is in a call that is not reached: the loop stops before it recurs.
def in_piece.of(n: Nat) -> Char:
  match n:
    case 0n:
      'a'
    case 1n+p:
      'b'

def in_piece.choose(stop: Bool, rest: Nat) -> Nat:
  match stop:
    case True{}:
      7n
    case False{}:
      rest

def in_piece.go(+n: Nat, +k: Nat, acc: String) -> Nat:
  match n:
    case 0n:
      String.length(acc)
    case 1n+p:
      next : String = SCon{in_piece.of(pow2(k)), acc}
      in_piece.choose(Nat.is_eq(p, 0n), in_piece.go(p, k, next))

def in_piece(k: Nat) -> Nat:
  in_piece.go(1n, k, "")

# Two computations that both meet a limit, the first written is met first: the piece's character is past the
# Nat cap, the Array after it is past what can be allocated. The loop builds its String in a buffer.
def in_order.second(r: Array<Nat> & Nat) -> Nat:
  (a, x) = r
  x

def in_order.big(i: Nat) -> Array<Nat> & Nat:
  Array.get(Nat, Array.new(Nat, pow2(i), 1n), 0)

def in_order.let_go(n: Nat, +k: Nat, acc: String, i: Nat) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      piece : String = SCon{in_piece.of(pow2(k)), acc}
      j = in_order.second(in_order.big(i))
      in_order.let_go(p, k, piece, j)

def in_order.bind_go(n: Nat, +k: Nat, acc: String, r: Array<Nat> & Nat) -> String:
  match n:
    case 0n:
      acc
    case 1n+p:
      (a, i) = r
      piece : String = SCon{in_piece.of(pow2(k)), acc}
      in_order.bind_go(p, k, piece, in_order.big(i))

def in_order.let(k: Nat, i: Nat) -> Nat:
  String.length(in_order.let_go(1n, k, "", i))

def in_order.bind(k: Nat, i: Nat) -> Nat:
  String.length(in_order.bind_go(1n, k, "", (Array.new(Nat, 1n, 1n), i)))

# The second operand of Nat.sub, Nat.mul and Nat.min when the first is 0n: an argument as any other.
def in_operand.of(+z: Nat, +k: Nat) -> Nat:
  Nat.add(7n, Nat.add(Nat.sub(z, pow2(k)), Nat.add(Nat.mul(z, pow2(k)), Nat.min(z, pow2(k)))))

def in_operand(k: Nat) -> Nat:
  in_operand.of(0n, k)

# A match with an untaken arm.
def past_arm.choose(c: Bool, k: Nat) -> Nat:
  match c:
    case True{}:
      pow2(k)
    case False{}:
      7n

def past_arm(k: Nat) -> Nat:
  past_arm.choose(False{}, k)

# The side Bool.pick does not take. The test calls past_pick.of with c both ways: with True it takes the side
# that computes 2^k.
def past_pick.of(c: Bool, k: Nat) -> Nat:
  Bool.pick(Nat, c, Nat.min(pow2(k), 7n), 7n)

def past_pick(k: Nat) -> Nat:
  past_pick.of(False{}, k)

# The second operand of Bool.and after False; after True it is computed.
def past_and.of(c: Bool, k: Nat) -> Nat:
  Bool.pick(Nat, Bool.and(c, Nat.is_eq(pow2(k), 0n)), 0n, 7n)

def past_and(k: Nat) -> Nat:
  past_and.of(False{}, k)

# The second operand of Bool.or after True; after False it is computed.
def past_or.of(c: Bool, k: Nat) -> Nat:
  Bool.pick(Nat, Bool.or(c, Nat.is_eq(pow2(k), 0n)), 7n, 7n)

def past_or(k: Nat) -> Nat:
  past_or.of(True{}, k)

# A function value is passed to a helper whose selected arm does not call it.
def past_lambda.choose(n: Nat, f: Nat -> Nat) -> Nat:
  match n:
    case 0n:
      7n
    case 1n:
      f(0n)
    case 2n+p:
      past_lambda.choose(p, f)

def past_lambda(k: Nat) -> Nat:
  past_lambda.choose(0n, x => pow2(Nat.add(k, x)))

def main() -> Nat:
  in_let(3n)
