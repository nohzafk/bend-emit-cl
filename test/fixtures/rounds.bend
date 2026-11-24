# conformance: nat-max 8
import Base

# Each helper has 28 operations, over the inline size limit of 24.
def every.step(x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 23 : U32)

def sometimes.step(x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 2 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 4 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 6 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 23 : U32)

def every.go(n: Nat, +x: U32) -> U32:
  match n:
    case 0n: x
    case 1n+p: every.go(p, every.step(x))

def sometimes.go(n: Nat, flag: U32, +x: U32) -> U32:
  match n flag:
    case 0n _: x
    case 1n+p 0: sometimes.go(p, 1, sometimes.step(x))
    case 1n+p _: sometimes.go(p, 0, (x + 1 : U32))

# The text spells a call to a later inline def, but the body makes no call.
def literal(x: U32) -> String:
  "($later 1)"

def later(x: U32) -> U32:
  U32.inc(x)

def gather.result(last: Bool, remain: Nat, acc: List<&2,U32>, w: U32) -> U32:
  match last remain acc:
    case False{} 0n h <> _: U32.add(w,h)
    case _ _ _: w

# False{} and Nil{} both print as nil but have different types.
def gather(n: Nat, +base: U32, +next: U32, +last: Bool, +remain: Nat, acc: List<&2,U32>, pair: Array<U32> & U32) -> Array<U32> & U32:
  match n pair:
    case 0n Tuple{a,w}:
      (a,gather.result(last,remain,acc,w))
    case 1n+p Tuple{a,w}:
      gather(p,base,U32.inc(next),last,remain,w <> acc,Array.get(U32,a,U32.add(base,next)))

def absorb(a: Array<U32>, +index: U32) -> Array<U32> & U32:
  gather(3n,index,1,False{},0n,Nil{},Array.get(U32,a,index))

def gathered(+x: U32) -> U32:
  a = [0 : U32*4n]
  a[2] <- x
  a[3] <- U32.inc(x)
  Pair.snd(Array<U32>,U32,absorb(a,0))

# Each state step has 28 operations, over the global inline limit but under the round limit.
type RoundState is Data:
  RoundA{x: U32}
  RoundB{x: U32}
  RoundC{x: U32}

def sum.a(+x: U32) -> RoundState:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  RoundB{((((f * 15) .^. 85) - 8) + 23 : U32)}

def sum.b(+x: U32) -> RoundState:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  RoundC{((((f * 15) .^. 85) - 8) + 24 : U32)}

def sum.c(+x: U32) -> RoundState:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  RoundA{((((f * 15) .^. 85) - 8) + 25 : U32)}

def word.a(+x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 26 : U32)

def word.b(+x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 27 : U32)

def word.c(+x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 28 : U32)

def word.d(+x: U32) -> U32:
  +a = ((((x * 3) .^. 85) - 2) + 3 : U32)
  +b = ((((a * 5) .^. 85) - 3) + 5 : U32)
  +c = ((((b * 7) .^. 85) - 4) + 7 : U32)
  +d = ((((c * 9) .^. 85) - 5) + 13 : U32)
  +e = ((((d * 11) .^. 85) - 6) + 17 : U32)
  +f = ((((e * 13) .^. 85) - 7) + 19 : U32)
  ((((f * 15) .^. 85) - 8) + 29 : U32)

def sum.go(n: Nat, s: RoundState) -> U32:
  match n:
    case 0n:
      match s:
        case RoundA{+x}: x
        case RoundB{+x}: x
        case RoundC{+x}: x
    case 1n+p:
      match s:
        case RoundA{+x}: sum.go(p, sum.a(x))
        case RoundB{+x}: sum.go(p, sum.b(x))
        case RoundC{+x}: sum.go(p, sum.c(x))

def sum.run(n: Nat, +x: U32) -> U32:
  sum.go(n, RoundA{x})

def word.go(n: Nat, state: U32, +x: U32) -> U32:
  match n:
    case 0n: x
    case 1n+p:
      match state:
        case 0: word.go(p, 1, word.a(x))
        case 1: word.go(p, 2, word.b(x))
        case 2: word.go(p, 3, word.c(x))
        case _: word.go(p, 0, word.d(x))

def main() -> Nat:
  Nat.add(U32.to_nat(every.go(3n, 8)),
    Nat.add(U32.to_nat(sometimes.go(3n, 0, 8)),
      Nat.add(U32.to_nat(gathered(8)),
        Nat.add(U32.to_nat(sum.run(3n, 8)), U32.to_nat(word.go(4n, 0, 8))))))
