import Base

# Facts about Bool.and that bend-mathlib's bool.bend does not state: taking a
# True conjunction apart and putting one together. The proof of the galaxy
# laws splits the premise "every axis is in the box" with them.

# The goal of a case where False is True: Tag(True) is Empty, Tag(False) Unit.
def Tag(b: Bool) -> Type:
  match b:
    case False{}:
      Unit
    case True{}:
      Empty

def false_true(e: {False{} == True{} : Bool}) -> Empty:
  %e : Tag(_)
  Unit{}

# A True conjunction has a True left side.
def and_l(a: Bool, -b: Bool, h: {Bool.and(a, b) == True{} : Bool}) -> {a == True{} : Bool}:
  match a:
    case False{}:
      h
    case True{}:
      {==}

# A True conjunction has a True right side.
def and_r(a: Bool, -b: Bool, h: {Bool.and(a, b) == True{} : Bool}) -> {b == True{} : Bool}:
  match a:
    case False{}:
      Empty.absurd({b == True{} : Bool}, false_true(h))
    case True{}:
      h

# Two True sides make a True conjunction.
def and_i(a: Bool, -b: Bool, ha: {a == True{} : Bool}, hb: {b == True{} : Bool}) -> {Bool.and(a, b) == True{} : Bool}:
  match a:
    case False{}:
      ha
    case True{}:
      hb

def main() -> U32:
  0
