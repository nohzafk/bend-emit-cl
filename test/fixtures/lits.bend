import Base

# A match on U32 literals. Bend checks the word a bit at a time, and the default arm
# stands at each place the bits stop short of a literal. The emitted cond tests each
# literal once and holds the default arm once, last. Eight literals or more that are
# 0 to n-1, each with a constant arm, are a read of a constant vector instead.

# The literals 0 to 7: a vector of bytes.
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

# The literals 0 to 9 but 3 and 6, which read the default arm; an arm above 2^16.
def lit.gap(+i: U32) -> U32:
  match i:
    case 0: 1000
    case 1: 2000
    case 2: 3000
    case 4: 5000
    case 5: 6000
    case 7: 8000
    case 8: 9000
    case 9: 70000
    case _: 7

# Every literal from 0 to 7, and a default arm that is no constant.
def lit.full(+i: U32) -> U32:
  match i:
    case 0: 300
    case 1: 301
    case 2: 302
    case 3: 303
    case 4: 304
    case 5: 305
    case 6: 306
    case 7: 307
    case _: (i * 3 : U32)

# One arm is no constant: a cond.
def lit.calc(+i: U32, +j: U32) -> U32:
  match i:
    case 0: 10
    case 1: 11
    case 2: 12
    case 3: 13
    case 4: j
    case 5: 15
    case 6: 16
    case 7: 17
    case _: 0

# Eight literals, fewer than half of 0 to 21: a cond.
def lit.thin(+i: U32) -> U32:
  match i:
    case 0: 40
    case 3: 41
    case 6: 42
    case 9: 43
    case 12: 44
    case 15: 45
    case 18: 46
    case 21: 47
    case _: 48

# Every arm of the four above.
def lit.more(+i: U32, +j: U32) -> U32:
  +k = (i .&. 15 : U32)
  (((lit.gap(k) + lit.full(k)) + lit.calc(k, j)) + lit.thin((k * 3 : U32)) : U32)
