import Base

# For --report: an @unsafe def may use a record twice, so the Cell Reuse Pass is
# off for the whole core, and v.bump, which it would fill in, is left as it is.

type V is Type:
  V{n: U32, w: U32}

def v.bump(o: V) -> V:
  V{+n, +w} = o
  V{n, (w + 1 : U32)}

def v.sum(o: V) -> U32:
  V{+n, +w} = o
  (n + w : U32)

@unsafe
def v.twice(+k: U32) -> U32:
  (k + k : U32)

def v.run(+a: U32) -> U32:
  (v.sum(v.bump({V{a, 1} : V})) + v.twice(a) : U32)
