import Base

# State machines: a loop whose state is a value of a sum type (src/pass/sums.ts). Each case has a public
# function with word arguments; main mixes the results of all of them.

# a. The next state is a constructor written at the jump.
type Sa is Data:
  SaRun{n: Nat, acc: U32}
  SaEnd{acc: U32}

def a.go(+fuel: Nat, s: Sa) -> U32:
  match fuel:
    case 0n:
      0
    case 1n+f:
      match s:
        case SaEnd{+acc}:
          acc
        case SaRun{+n, +acc}:
          match n:
            case 0n:
              a.go(f, SaEnd{acc})
            case 1n+p:
              a.go(f, SaRun{p, (acc * 3 + 1 : U32)})

def case_a(+x: U32, +fuel: Nat) -> U32:
  a.go(fuel, SaRun{12n, x})

# b. The next state comes from a helper that matches and returns three constructors, one through Bool.pick.
type Sb is Data:
  SbScan{i: U32, acc: U32}
  SbSkip{acc: U32, i: U32}
  SbDone{acc: U32}

def b.next(z: Bool, +c: U32, +i: U32, +acc: U32, +lim: U32) -> Sb:
  match z:
    case True{}:
      SbSkip{(acc + (c .&. 255 : U32) : U32), (i + 1 : U32)}
    case False{}:
      Bool.pick(Sb, U32.is_lt(i, lim), SbScan{(i + 1 : U32), (acc + c * 5 + (c .&. 7 : U32) : U32)}, SbDone{(acc * 2 + i + lim : U32)})

def b.fin(s: Sb) -> U32:
  match s:
    case SbScan{+i, +acc}:
      acc
    case SbSkip{+acc, +i}:
      (acc + 1 : U32)
    case SbDone{+acc}:
      acc

def b.go(+fuel: Nat, +lim: U32, s: Sb) -> U32:
  match fuel:
    case 0n:
      b.fin(s)
    case 1n+f:
      match s:
        case SbDone{+acc}:
          acc
        case SbSkip{+acc, +i}:
          b.go(f, lim, SbScan{i, (acc + i : U32)})
        case SbScan{+i, +acc}:
          b.go(f, lim, b.next(U32.is_eq(((i * 7 + 1 : U32) .&. 3 : U32), 0), (i * 7 + 1 : U32), i, acc, lim))

def case_b(+x: U32, +lim: U32, +fuel: Nat) -> U32:
  b.go(fuel, lim, SbScan{x, 0})

# c. The state is one component of a pair the loop carries, and the helper returns the pair.
type Sc is Data:
  ScGo{k: U32}
  ScTurn{k: U32, w: U32}
  ScStop{}

def c.next(lo: Bool, +k: U32, +acc: U32) -> U32 & Sc:
  match lo:
    case True{}:
      ((acc + k : U32), ScTurn{k, (k * k : U32)})
    case False{}:
      (acc, ScStop{})

def c.fin(r: U32 & Sc) -> U32:
  (acc, s) = r
  match s:
    case ScGo{+k}:
      acc
    case ScTurn{+k, +w}:
      (acc + w : U32)
    case ScStop{}:
      acc

def c.go(+fuel: Nat, r: U32 & Sc) -> U32:
  match fuel:
    case 0n:
      c.fin(r)
    case 1n+f:
      (acc, s) = r
      match s:
        case ScGo{+k}:
          c.go(f, c.next(U32.is_lt(k, 20), k, acc))
        case ScTurn{+k, +w}:
          c.go(f, ((acc + w : U32), ScGo{(k + 3 : U32)}))
        case ScStop{}:
          acc

def case_c(+x: U32, +fuel: Nat) -> U32:
  c.go(fuel, (x, ScGo{0}))

# d. Fields of mixed kinds in different orders: a word, a Nat, a list and a record.
type Itm is Type:
  Itm{p: U32, q: Nat}

type Sd is Type:
  SdA{u: U32, n: Nat, xs: List<&2, U32>, it: Itm}
  SdB{it: Itm, xs: List<&2, U32>, n: Nat, u: U32}
  SdC{n: Nat, u: U32}
  SdD{xs: List<&2, U32>}

def d.sum(xs: List<&2, U32>) -> Nat:
  match xs:
    case []:
      0n
    case +x <> t:
      Nat.add(U32.to_nat((x .&. 255 : U32)), d.sum(t))

def d.up(xs: List<&2, U32>) -> Sd:
  match xs:
    case []:
      SdC{0n, 0}
    case +x <> t:
      SdA{x, 1n, t, Itm{x, 2n}}

def d.item(it: Itm) -> Nat:
  Itm{+p, +q} = it
  Nat.add(U32.to_nat((p .&. 255 : U32)), q)

def d.digest(s: Sd) -> Nat:
  match s:
    case SdA{+u, +n, xs, it}:
      Nat.add(U32.to_nat((u .&. 255 : U32)), Nat.add(Nat.mul(n, 10n), Nat.add(Nat.mul(d.sum(xs), 100n), Nat.mul(d.item(it), 1000n))))
    case SdB{it, xs, +n, +u}:
      Nat.add(Nat.mul(d.item(it), 2n), Nat.add(Nat.mul(d.sum(xs), 20n), Nat.add(Nat.mul(n, 200n), Nat.mul(U32.to_nat((u .&. 255 : U32)), 2000n))))
    case SdC{+n, +u}:
      Nat.add(Nat.mul(n, 3n), Nat.mul(U32.to_nat((u .&. 255 : U32)), 30n))
    case SdD{xs}:
      Nat.mul(d.sum(xs), 4n)

def d.go(+fuel: Nat, s: Sd) -> Nat:
  match fuel:
    case 0n:
      d.digest(s)
    case 1n+f:
      match s:
        case SdD{xs}:
          d.go(f, d.up(xs))
        case SdC{+n, +u}:
          d.go(f, SdD{[u, (u + 1 : U32)]})
        case SdB{it, xs, +n, +u}:
          d.go(f, SdC{Nat.add(n, d.sum(xs)), (u * 2 : U32)})
        case SdA{+u, +n, xs, it}:
          d.go(f, SdB{it, Con{u, xs}, Nat.add(n, 1n), (u + 3 : U32)})

def case_d(+u: U32, +n: Nat, +fuel: Nat) -> Nat:
  d.go(fuel, SdA{u, n, [u], Itm{u, n}})

# e. A constructor at the jump whose two fields are calls that can both meet a limit: the first written is met
# first. One is a Nat past the cap, the other an Array too large to allocate. SeGo and SeBack take the two fields in
# opposite orders, and the slots of a field's kind are the same in both, so the order of the slots is not the order
# in which the fields are written.
type Se is Data:
  SeGo{a: Nat, xs: List<&2, U32>}
  SeBack{xs: List<&2, U32>, a: Nat}
  SeEnd{a: Nat}

def e.pow2(k: Nat) -> Nat:
  match k:
    case 0n:
      1n
    case 1n+p:
      Nat.mul(2n, e.pow2(p))

def e.second(r: Array<Nat> & Nat) -> Nat:
  (a, x) = r
  x

# Array.new takes a depth: this allocates 2^(2^i) slots.
def e.big(i: Nat) -> Array<Nat> & Nat:
  Array.get(Nat, Array.new(Nat, e.pow2(i), 1n), 0)

def e.nil(x: Nat) -> List<&2, U32>:
  match x:
    case 0n:
      []
    case 1n+p:
      []

def e.len(xs: List<&2, U32>) -> Nat:
  match xs:
    case []:
      0n
    case +x <> t:
      Nat.add(1n, e.len(t))

def e.fin(s: Se) -> Nat:
  match s:
    case SeEnd{+a}:
      a
    case SeBack{xs, +a}:
      Nat.add(a, e.len(xs))
    case SeGo{+a, xs}:
      Nat.add(a, e.len(xs))

def e.go(+fuel: Nat, s: Se, back: Bool, +k: Nat, +i: Nat) -> Nat:
  match fuel:
    case 0n:
      e.fin(s)
    case 1n+f:
      match f:
        case 0n:
          match s:
            case SeGo{+a, xs}:
              e.go(f, SeEnd{Nat.add(a, e.len(xs))}, back, k, i)
            case SeEnd{+a}:
              a
            case SeBack{xs, +a}:
              e.go(f, SeEnd{Nat.add(a, e.len(xs))}, back, k, i)
        case 1n+g:
          match s:
            case SeGo{+a, xs}:
              match back:
                case True{}:
                  e.go(f, SeBack{e.nil(e.second(e.big(i))), e.pow2(k)}, back, k, i)
                case False{}:
                  e.go(f, SeGo{e.pow2(k), e.nil(e.second(e.big(i)))}, back, k, i)
            case SeEnd{+a}:
              a
            case SeBack{xs, +a}:
              match back:
                case True{}:
                  e.go(f, SeBack{e.nil(e.second(e.big(i))), e.pow2(k)}, back, k, i)
                case False{}:
                  e.go(f, SeGo{e.pow2(k), e.nil(e.second(e.big(i)))}, back, k, i)

def case_e(+k: Nat, +i: Nat, +fuel: Nat, back: Bool) -> Nat:
  e.go(fuel, SeGo{0n, []}, back, k, i)

# f. Declined. f1 keeps its state in a list each round, f2 only walks an input tree, f3's type is too wide.
type Sf is Data:
  SfA{u: U32}
  SfB{u: U32, v: U32}

def f1.len(xs: List<&2, Sf>) -> Nat:
  match xs:
    case []:
      0n
    case h <> t:
      Nat.add(1n, f1.len(t))

def f1.go(+fuel: Nat, s: Sf, seen: List<&2, Sf>) -> Nat:
  match fuel:
    case 0n:
      f1.len(seen)
    case 1n+f:
      match s:
        case SfA{+u}:
          f1.go(f, SfB{u, (u + 1 : U32)}, Con{s, seen})
        case SfB{+u, +v}:
          f1.go(f, SfA{(u + v : U32)}, Con{s, seen})

def case_f1(+u: U32, +fuel: Nat) -> Nat:
  f1.go(fuel, SfA{u}, [])

def f4.read(s: Sf, +x: U32) -> U32:
  match s:
    case SfA{+u}:
      (u + x : U32)
    case SfB{+u, +v}:
      (u + v + x : U32)

# f4 ends in a function value that reads its state
def f4.go(+fuel: Nat, s: Sf) -> U32 -> U32:
  match fuel:
    case 0n:
      (+x: U32) => f4.read(s, x)
    case 1n+f:
      match s:
        case SfA{+u}:
          f4.go(f, SfB{u, (u + 1 : U32)})
        case SfB{+u, +v}:
          f4.go(f, SfA{(u + v : U32)})

def case_f4(+u: U32, +fuel: Nat, +x: U32) -> U32:
  f4.go(fuel, SfA{u})(x)

type Tr is Data:
  TrLeaf{v: U32}
  TrFork{l: Tr, r: Tr}

def f2.build(+n: Nat, +v: U32) -> Tr:
  match n:
    case 0n:
      TrLeaf{v}
    case 1n+p:
      TrFork{f2.build(p, (v + 1 : U32)), TrLeaf{v}}

def f2.down(t: Tr) -> U32:
  match t:
    case TrLeaf{+v}:
      v
    case TrFork{l, r}:
      f2.down(l)

def case_f2(+v: U32, +n: Nat) -> U32:
  f2.down(f2.build(n, v))

type Wide is Data:
  WideA{a: U32, b: U32, c: U32, d: U32, e: U32, f: U32, g: U32}
  WideB{a: Nat}

def f3.go(+fuel: Nat, s: Wide) -> U32:
  match fuel:
    case 0n:
      0
    case 1n+f:
      match s:
        case WideA{+a, +b, +c, +d, +e, +f2, +g}:
          f3.go(f, WideB{7n})
        case WideB{+a}:
          match a:
            case 0n:
              9
            case 1n+p:
              f3.go(f, WideA{1, 2, 3, 4, 5, 6, 7})

def case_f3(+x: Nat, +fuel: Nat) -> U32:
  f3.go(fuel, WideB{x})

# g. A million rounds of case b are the test's call: case_b(1, 4000000000, 1000000).

# Array.new takes a depth: i = 5 asks for 2^32 slots, so a Nat is at most 4 where the Array is made.
# conformance: nat-max 4
# conformance: nat-max 200 case_a case_b case_c case_d case_f1 case_f2 case_f3

def main() -> Nat:
  Nat.add(U32.to_nat(case_a(3, 20n)),
    Nat.add(U32.to_nat(case_b(5, 100, 9n)),
      Nat.add(U32.to_nat(case_c(2, 30n)),
        Nat.add(case_d(4, 5n, 6n),
          Nat.add(case_e(3n, 0n, 6n, True{}),
            Nat.add(case_f1(1, 5n),
              Nat.add(U32.to_nat(case_f2(1, 4n)), U32.to_nat(case_f3(5n, 5n)))))))))
