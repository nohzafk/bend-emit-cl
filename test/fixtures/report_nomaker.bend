import Base

# For --report: no def that is not a loop returns a record it makes, so the
# Cell Reuse Pass has nothing to fill in, and v.toloop, which takes o apart and
# makes a V, is left as it is.
# conformance: nat-max 1000

type V is Type:
  V{n: U32, w: U32}

def v.loop(k: Nat, o: V) -> V:
  match k:
    case 0n:
      o
    case 1n+p:
      v.loop(p, o)

def v.toloop(k: Nat, o: V) -> V:
  V{+n, +w} = o
  v.loop(k, V{w, n})

def v.sum(o: V) -> U32:
  V{+n, +w} = o
  (n + w : U32)

def v.run(k: Nat, +a: U32) -> U32:
  v.sum(v.toloop(k, {V{a, 1} : V}))
