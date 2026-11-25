import Base

# A Char made from each code, as it is: bend keeps a code that is not a Unicode scalar
# (a surrogate, or past U+10FFFF) and prints it as \u{hex}; the emitted Lisp makes it
# U+FFFD (docs/techniques.md, Char). Conformance lists the difference without recording a failure.
def codes(xs: List<&2, U32>) -> String:
  match xs:
    case []:
      ""
    case x <> rest:
      SCon{Char.from_u32(x), codes(rest)}
