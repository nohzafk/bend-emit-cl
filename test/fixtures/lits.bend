import Base

# A match on U32 literals. Bend checks the word a bit at a time, and the default arm
# stands at each place the bits stop short of a literal. The emitted cond tests each
# literal once and holds the default arm once, last.

# The literals 0 to 7.
def lit.tab(+i: U32) -> U32:
  match i:
    case 0: 11
    case 1: 22
    case 2: 33
    case 3: 44
    case 4: 55
    case 5: 66
    case 6: 77
    case 7: 88
    case _: 99

# Literals far apart, one of them above 2^31.
def lit.far(+i: U32) -> U32:
  match i:
    case 3: 1
    case 1000: 2
    case 4000000000: 3
    case _: 0

# The default arm uses the word matched.
def lit.self(+i: U32) -> U32:
  match i:
    case 0: 100
    case 5: 500
    case _: (i + 1 : U32)

# The arms use another parameter, and one of them matches again.
def lit.arms(+i: U32, +j: U32) -> U32:
  match i:
    case 0: j
    case 1: (j * 2 : U32)
    case 2:
      match j:
        case 0: 7
        case 9: 8
        case _: (j + 5 : U32)
    case _: (j + 3 : U32)

# Every arm above, for the i a harness draws: its low bits choose the arm.
def lit.sum(+i: U32, +j: U32) -> U32:
  +k = (i .&. 15 : U32)
  (((lit.tab(k) + lit.far((k * 250 : U32))) + lit.self(k)) + lit.arms((k .&. 3 : U32), (j .&. 15 : U32)) : U32)
