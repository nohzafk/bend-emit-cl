import Base

# A string matched with an arm for whatever is left: the walker reads its cursor in each case.
def trim(s: String) -> String:
  match s:
    case SCon{'0', t}:
      trim(t)
    case t:
      t

def order.go(a: String, b: String, c: Cmp) -> Cmp:
  match a b c:
    case SNil{} SCon{h, t} EQ{}:
      LT{}
    case SCon{h, t} SNil{} EQ{}:
      GT{}
    case SCon{Chr{x}, t1} SCon{Chr{y}, t2} EQ{}:
      order.go(t1, t2, U32.cmp(x, y))
    case _ _ o:
      o

def order(a: String, b: String) -> Cmp:
  order.go(a, b, EQ{})
