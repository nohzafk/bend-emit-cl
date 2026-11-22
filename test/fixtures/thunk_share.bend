import Base

# The caller updates a cell or array, reads its field, and passes the value to `share`.
# Each closure holds that same value. A host may call the closures on different threads,
# once each, and every closure answers 1.

type E is Type:
  E{n: U32, w: U32}

def mk(+n: U32) -> E:
  E{n, 0}

def e.bump(o: E) -> E:
  E{+n, +w} = o
  E{n, (w + 1 : U32)}

def e.w(o: E) -> U32:
  E{+n, +w} = o
  w

def slow(+n: Nat, o: E) -> E:
  match n:
    case 0n:
      o
    case 1n+p:
      slow(p, o)

def share(n: Nat, +x: U32) -> List<&1, (U32 -> U32)>:
  match n:
    case 0n:
      []
    case 1n+p:
      ((k: U32) => x) <> share(p, x)

def cells(+k: U32, +n: Nat, c: Nat) -> List<&1, (U32 -> U32)>:
  o = mk(k)
  share(c, e.w(slow(n, e.bump(o))))

def slowa(+n: Nat, a: Array<U32>) -> Array<U32>:
  match n:
    case 0n:
      a
    case 1n+p:
      slowa(p, a)

def a.inc(r: Array<U32> & U32) -> Array<U32>:
  (b, +x) = r
  Array.set(U32, b, 0, (x + 1 : U32))

def a.bump(a: Array<U32>) -> Array<U32>:
  a.inc(Array.get(U32, a, 0))

def a.snd(r: Array<U32> & U32) -> U32:
  (b, +x) = r
  x

def a.w(a: Array<U32>) -> U32:
  a.snd(Array.get(U32, a, 0))

def arrays(+n: Nat, c: Nat) -> List<&1, (U32 -> U32)>:
  a = Array.new(U32, 1n, 0)
  share(c, a.w(slowa(n, a.bump(a))))

def sum(fs: List<&1, (U32 -> U32)>) -> U32:
  match fs:
    case Nil{}:
      0
    case Con{h, t}:
      (h(0) + sum(t) : U32)

def main() -> U32:
  (sum(cells(0, 5n, 8n)) + sum(arrays(5n, 8n)) : U32)
