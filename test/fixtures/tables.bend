import Base

# Binary-search trees over a U32, written as defs: each node def takes the comparison its caller made
# and the key. The emitter reads such a family from its root into a sorted table of intervals.

# String leaves, constant: the table's values.

def cat.n0(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      "Sc"

def cat.n1(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Ll"
    case False{}:
      "Lu"

def cat.n2(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Zs"
    case False{}:
      cat.n1(U32.is_lt(c, 53), c)

def cat.n3(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n0(U32.is_lt(c, 41), c)
    case False{}:
      cat.n2(U32.is_lt(c, 52), c)

def cat.n4(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      "Sc"

def cat.n5(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Zs"
    case False{}:
      "Ll"

def cat.n6(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      cat.n5(U32.is_lt(c, 77), c)

def cat.n7(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n4(U32.is_lt(c, 63), c)
    case False{}:
      cat.n6(U32.is_lt(c, 74), c)

def cat.n8(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n3(U32.is_lt(c, 50), c)
    case False{}:
      cat.n7(U32.is_lt(c, 66), c)

def cat.n9(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Nd"
    case False{}:
      "Lu"

def cat.n10(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Zs"
    case False{}:
      "Lu"

def cat.n11(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      cat.n10(U32.is_lt(c, 129), c)

def cat.n12(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n9(U32.is_lt(c, 95), c)
    case False{}:
      cat.n11(U32.is_lt(c, 123), c)

def cat.n13(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      "Sc"

def cat.n14(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      "Ll"

def cat.n15(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      cat.n14(U32.is_lt(c, 229), c)

def cat.n16(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n13(U32.is_lt(c, 150), c)
    case False{}:
      cat.n15(U32.is_lt(c, 222), c)

def cat.n17(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n12(U32.is_lt(c, 99), c)
    case False{}:
      cat.n16(U32.is_lt(c, 157), c)

def cat.n18(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n8(U32.is_lt(c, 62), c)
    case False{}:
      cat.n17(U32.is_lt(c, 139), c)

def cat.n19(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Po"
    case False{}:
      "Lu"

def cat.n20(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      "Po"

def cat.n21(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Zs"
    case False{}:
      cat.n20(U32.is_lt(c, 334), c)

def cat.n22(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n19(U32.is_lt(c, 249), c)
    case False{}:
      cat.n21(U32.is_lt(c, 318), c)

def cat.n23(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Nd"
    case False{}:
      "Po"

def cat.n24(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      "Po"

def cat.n25(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      cat.n24(U32.is_lt(c, 432), c)

def cat.n26(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n23(U32.is_lt(c, 407), c)
    case False{}:
      cat.n25(U32.is_lt(c, 431), c)

def cat.n27(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n22(U32.is_lt(c, 299), c)
    case False{}:
      cat.n26(U32.is_lt(c, 409), c)

def cat.n28(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Nd"
    case False{}:
      "Nd"

def cat.n29(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Ll"
    case False{}:
      "Zs"

def cat.n30(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Ll"
    case False{}:
      cat.n29(U32.is_lt(c, 556), c)

def cat.n31(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n28(U32.is_lt(c, 447), c)
    case False{}:
      cat.n30(U32.is_lt(c, 551), c)

def cat.n32(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Ll"
    case False{}:
      "Lu"

def cat.n33(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Lu"
    case False{}:
      cat.n32(U32.is_lt(c, 582), c)

def cat.n34(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Nd"
    case False{}:
      "Sc"

def cat.n35(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      "Sc"
    case False{}:
      cat.n34(U32.is_lt(c, 599), c)

def cat.n36(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n33(U32.is_lt(c, 573), c)
    case False{}:
      cat.n35(U32.is_lt(c, 593), c)

def cat.n37(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n31(U32.is_lt(c, 522), c)
    case False{}:
      cat.n36(U32.is_lt(c, 587), c)

def cat.n38(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n27(U32.is_lt(c, 377), c)
    case False{}:
      cat.n37(U32.is_lt(c, 567), c)

def cat.n39(lt: Bool, +c: U32) -> String:
  match lt:
    case True{}:
      cat.n18(U32.is_lt(c, 91), c)
    case False{}:
      cat.n38(U32.is_lt(c, 437), c)

def cat(+c: U32) -> String:
  cat.n39(U32.is_lt(c, 231), c)

def alt(+c: U32, +lo: U32) -> List<U32>:
  [(c + lo : U32)]

# List leaves: the empty list is a constant, the others are made at each call, some from c.

def fo.n0(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      alt(c, 5)
    case False{}:
      [107, 8490]

def fo.n1(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [(c - 1 : U32), 3]
    case False{}:
      fo.n0(U32.is_lt(c, 84), c)

def fo.n2(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [107, 8490]
    case False{}:
      [(c + 32 : U32)]

def fo.n3(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      alt(c, 5)
    case False{}:
      []

def fo.n4(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n2(U32.is_lt(c, 130), c)
    case False{}:
      fo.n3(U32.is_lt(c, 178), c)

def fo.n5(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n1(U32.is_lt(c, 50), c)
    case False{}:
      fo.n4(U32.is_lt(c, 165), c)

def fo.n6(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      []
    case False{}:
      [107, 8490]

def fo.n7(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [107, 8490]
    case False{}:
      []

def fo.n8(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n6(U32.is_lt(c, 331), c)
    case False{}:
      fo.n7(U32.is_lt(c, 360), c)

def fo.n9(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      []
    case False{}:
      [(c + 32 : U32)]

def fo.n10(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      []
    case False{}:
      [(c - 1 : U32), 3]

def fo.n11(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n9(U32.is_lt(c, 368), c)
    case False{}:
      fo.n10(U32.is_lt(c, 441), c)

def fo.n12(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n8(U32.is_lt(c, 358), c)
    case False{}:
      fo.n11(U32.is_lt(c, 438), c)

def fo.n13(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n5(U32.is_lt(c, 89), c)
    case False{}:
      fo.n12(U32.is_lt(c, 361), c)

def fo.n14(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      []
    case False{}:
      alt(c, 5)

def fo.n15(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [(c + 32 : U32)]
    case False{}:
      []

def fo.n16(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n14(U32.is_lt(c, 510), c)
    case False{}:
      fo.n15(U32.is_lt(c, 518), c)

def fo.n17(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      alt(c, 5)
    case False{}:
      []

def fo.n18(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [(c + 32 : U32)]
    case False{}:
      [107, 8490]

def fo.n19(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n17(U32.is_lt(c, 581), c)
    case False{}:
      fo.n18(U32.is_lt(c, 618), c)

def fo.n20(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n16(U32.is_lt(c, 516), c)
    case False{}:
      fo.n19(U32.is_lt(c, 596), c)

def fo.n21(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      alt(c, 5)
    case False{}:
      [(c + 32 : U32)]

def fo.n22(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      []
    case False{}:
      [(c - 1 : U32), 3]

def fo.n23(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n21(U32.is_lt(c, 694), c)
    case False{}:
      fo.n22(U32.is_lt(c, 756), c)

def fo.n24(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [107, 8490]
    case False{}:
      alt(c, 5)

def fo.n25(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      [107, 8490]
    case False{}:
      []

def fo.n26(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n24(U32.is_lt(c, 792), c)
    case False{}:
      fo.n25(U32.is_lt(c, 847), c)

def fo.n27(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n23(U32.is_lt(c, 721), c)
    case False{}:
      fo.n26(U32.is_lt(c, 818), c)

def fo.n28(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n20(U32.is_lt(c, 534), c)
    case False{}:
      fo.n27(U32.is_lt(c, 785), c)

def fo.n29(lt: Bool, +c: U32) -> List<U32>:
  match lt:
    case True{}:
      fo.n13(U32.is_lt(c, 304), c)
    case False{}:
      fo.n28(U32.is_lt(c, 633), c)

def fo(+c: U32) -> List<U32>:
  fo.n29(U32.is_lt(c, 469), c)

# Maybe leaves.

def mb.n0(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      Some{504}
    case False{}:
      Some{7}

def mb.n1(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      None{}
    case False{}:
      mb.n0(U32.is_lt(c, 67), c)

def mb.n2(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      Some{7}
    case False{}:
      Some{504}

def mb.n3(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      Some{504}
    case False{}:
      mb.n2(U32.is_lt(c, 143), c)

def mb.n4(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      mb.n1(U32.is_lt(c, 42), c)
    case False{}:
      mb.n3(U32.is_lt(c, 127), c)

def mb.n5(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      Some{7}
    case False{}:
      Some{504}

def mb.n6(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      Some{504}
    case False{}:
      mb.n5(U32.is_lt(c, 204), c)

def mb.n7(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      None{}
    case False{}:
      None{}

def mb.n8(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      None{}
    case False{}:
      None{}

def mb.n9(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      mb.n7(U32.is_lt(c, 230), c)
    case False{}:
      mb.n8(U32.is_lt(c, 282), c)

def mb.n10(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      mb.n6(U32.is_lt(c, 201), c)
    case False{}:
      mb.n9(U32.is_lt(c, 255), c)

def mb.n11(lt: Bool, +c: U32) -> Maybe<U32>:
  match lt:
    case True{}:
      mb.n4(U32.is_lt(c, 86), c)
    case False{}:
      mb.n10(U32.is_lt(c, 206), c)

def mb(+c: U32) -> Maybe<U32>:
  mb.n11(U32.is_lt(c, 148), c)

def cmb.n0(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      186
    case False{}:
      269

def cmb.n1(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      288
    case False{}:
      4

def cmb.n2(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb.n0(U32.is_lt(a, 33), a)
    case False{}:
      cmb.n1(U32.is_lt(a, 132), a)

def cmb.n3(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      149
    case False{}:
      429

def cmb.n4(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      378
    case False{}:
      624

def cmb.n5(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      547
    case False{}:
      cmb.n4(U32.is_lt(a, 177), a)

def cmb.n6(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb.n3(U32.is_lt(a, 159), a)
    case False{}:
      cmb.n5(U32.is_lt(a, 174), a)

def cmb.n7(lt: Bool, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb.n2(U32.is_lt(a, 82), a)
    case False{}:
      cmb.n6(U32.is_lt(a, 168), a)

def cmb(+a: U32) -> U32:
  cmb.n7(U32.is_lt(a, 145), a)

# Two keys: the tree is on b, and a leaf goes on with a tree on a.

def cm.n0(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb.n2(U32.is_lt(a, 77), a)
    case False{}:
      (a + b : U32)

def cm.n1(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb(a)
    case False{}:
      0

def cm.n2(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n0(U32.is_lt(b, 14), b, a)
    case False{}:
      cm.n1(U32.is_lt(b, 18), b, a)

def cm.n3(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n1(U32.is_lt(a, 50), b, a)
    case False{}:
      cmb(a)

def cm.n4(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb(a)
    case False{}:
      cmb(a)

def cm.n5(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n3(U32.is_lt(b, 49), b, a)
    case False{}:
      cm.n4(U32.is_lt(b, 101), b, a)

def cm.n6(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n2(U32.is_lt(b, 16), b, a)
    case False{}:
      cm.n5(U32.is_lt(b, 54), b, a)

def cm.n7(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n1(U32.is_lt(a, 50), b, a)
    case False{}:
      (a + b : U32)

def cm.n8(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n1(U32.is_lt(a, 50), b, a)
    case False{}:
      cmb(a)

def cm.n9(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n7(U32.is_lt(b, 103), b, a)
    case False{}:
      cm.n8(U32.is_lt(b, 124), b, a)

def cm.n10(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      0
    case False{}:
      cm.n1(U32.is_lt(a, 50), b, a)

def cm.n11(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cmb(a)
    case False{}:
      cmb(a)

def cm.n12(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n10(U32.is_lt(b, 163), b, a)
    case False{}:
      cm.n11(U32.is_lt(b, 190), b, a)

def cm.n13(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n9(U32.is_lt(b, 117), b, a)
    case False{}:
      cm.n12(U32.is_lt(b, 175), b, a)

def cm.n14(lt: Bool, +b: U32, +a: U32) -> U32:
  match lt:
    case True{}:
      cm.n6(U32.is_lt(b, 27), b, a)
    case False{}:
      cm.n13(U32.is_lt(b, 144), b, a)

def cm(+b: U32, +a: U32) -> U32:
  cm.n14(U32.is_lt(b, 102), b, a)

# Not a table: a node passes the key changed, so the family stays as it is.
def nr.n0(lt: Bool, +c: U32) -> U32:
  match lt:
    case True{}:
      1
    case False{}:
      2

def nr.n1(lt: Bool, +c: U32) -> U32:
  match lt:
    case True{}:
      nr.n0(U32.is_lt(c, 9), (c + 1 : U32))
    case False{}:
      3

def nr(+c: U32) -> U32:
  nr.n1(U32.is_lt(c, 20), c)

# Each tree above at keys spread over its intervals.
def cat.at(+i: U32) -> String:
  cat((i .&. 1023 : U32))

def fo.at(+i: U32) -> List<U32>:
  fo((i .&. 1023 : U32))

def mb.at(+i: U32) -> Maybe<U32>:
  mb((i .&. 511 : U32))

def cm.at(+i: U32, +j: U32) -> U32:
  cm((i .&. 255 : U32), (j .&. 255 : U32))

def nr.at(+i: U32) -> U32:
  nr((i .&. 31 : U32))
