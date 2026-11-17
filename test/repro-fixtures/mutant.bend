import Base

# The sum of a list. test/repro.test.ts emits it through an emitter that changes the
# Lisp's answer, or ends the Lisp, on a list that holds a number of 7 or more.
def total(xs: List<&2, Nat>) -> Nat:
  match xs:
    case []:
      0n
    case x <> rest:
      (x + total(rest) : Nat)
