import "./setup-env.ts";
import { afterAll, beforeAll, describe as testSuite, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");

// A core that builds arrays of every element type the emitter specializes (U32, Char,
// F32) on both sides of the polymorphic boundary: `Array.new`/`ALeaf` under a type
// variable make a simple-vector, the canonical name makes an unboxed array, and every
// typed operation dispatches over both.
const CORE = `import Base

# ---- polymorphic constructors -------------------------------------------------

def mk(-A: Data, +d: Nat, +x: A) -> Array<A>:
  Array.new(A, d, x)

def mk_leaf(-A: Data, +x: A) -> Array<A>:
  ALeaf{x}

# ---- monomorphic consumers ----------------------------------------------------

def u32_first(a: Array<U32>) -> U32:
  match a:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      u32_first(l)

def char_first(a: Array<Char>) -> Char:
  match a:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      char_first(l)

def f32_first(a: Array<F32>) -> F32:
  match a:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      f32_first(l)

def pair_u32(r: Array<U32> & U32) -> U32:
  (a, x) = r
  x

def pair_f32(r: Array<F32> & F32) -> F32:
  (a, x) = r
  x

def pair_char(r: Array<Char> & Char) -> Char:
  (a, x) = r
  x

def pair_nat(r: Array<Nat> & Nat) -> Nat:
  (a, x) = r
  x

def u32_get(a: Array<U32>, +i: U32) -> U32:
  pair_u32(Array.get(U32, a, i))

def u32_get_unchecked(a: Array<U32>, +i: U32) -> U32:
  pair_u32(Array.get_unchecked(U32, a, i))

def u32_set(a: Array<U32>, +i: U32, +v: U32) -> Array<U32>:
  Array.set(U32, a, i, v)

def u32_swap_arr(a: Array<U32>, +i: U32, +v: U32) -> Array<U32> & U32:
  Array.swap(U32, a, i, v)

def f32_get(a: Array<F32>, +i: U32) -> F32:
  pair_f32(Array.get(F32, a, i))

def f32_get_unchecked(a: Array<F32>, +i: U32) -> F32:
  pair_f32(Array.get_unchecked(F32, a, i))

def f32_set(a: Array<F32>, +i: U32, v: F32) -> Array<F32>:
  Array.set(F32, a, i, v)

def f32_swap_arr(a: Array<F32>, +i: U32, v: F32) -> Array<F32> & F32:
  Array.swap(F32, a, i, v)

def char_get(a: Array<Char>, +i: U32) -> U32:
  Char.to_u32(pair_char(Array.get(Char, a, i)))

def char_get_unchecked(a: Array<Char>, +i: U32) -> U32:
  Char.to_u32(pair_char(Array.get_unchecked(Char, a, i)))

def char_set(a: Array<Char>, +i: U32, c: Char) -> Array<Char>:
  Array.set(Char, a, i, c)

def char_swap_arr(a: Array<Char>, +i: U32, c: Char) -> Array<Char> & Char:
  Array.swap(Char, a, i, c)

# ---- allocations --------------------------------------------------------------

def pub_new_u32(+d: Nat, +x: U32) -> Array<U32>:
  Array.new(U32, d, x)

def pub_leaf_u32(+x: U32) -> Array<U32>:
  ALeaf{x}

def pub_new_f32(+d: Nat, v: F32) -> Array<F32>:
  Array.new(F32, d, v)

def pub_leaf_f32(v: F32) -> Array<F32>:
  ALeaf{v}

def pub_new_char(+d: Nat, c: Char) -> Array<Char>:
  Array.new(Char, d, c)

def pub_leaf_char(c: Char) -> Array<Char>:
  ALeaf{c}

# ---- boundary values ----------------------------------------------------------

def u32_max() -> U32:
  (4294967295 : U32)

def u32_boundary_roundtrip() -> U32:
  a = Array.new(U32, 2n, 0)
  b = Array.set(U32, a, 1, u32_max())
  u32_get(b, 1)

def char_boundary_roundtrip() -> U32:
  a = Array.new(Char, 2n, 'A')
  b = Array.set(Char, a, 1, 'z')
  char_get(b, 1)

def f32_neg_roundtrip(v: F32) -> F32:
  a = Array.new(F32, 2n, 0.5)
  b = Array.set(F32, a, 1, F32.neg(v))
  f32_get(b, 1)

def f32_frac_roundtrip() -> F32:
  a = Array.new(F32, 2n, F32.neg(0.25))
  b = Array.set(F32, a, 1, F32.neg(1.75))
  f32_get(b, 1)

# ---- loops: tuple and multi-value pair paths ----------------------------------

def u32_sum.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, x) = r
      (acc + x : U32)
    case 1n+p:
      (a, x) = r
      u32_sum.go(p, Array.get(U32, a, i), (i + 1 : U32), (acc + x : U32))

def u32_sum(a: Array<U32>, n: Nat) -> U32:
  u32_sum.go(n, Array.get(U32, a, 0), 0, 0)

def u32_unchecked.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, x) = r
      (acc + x : U32)
    case 1n+p:
      (a, x) = r
      u32_unchecked.go(p, Array.get_unchecked(U32, a, i), (i + 1 : U32), (acc + x : U32))

def u32_unchecked_sum(a: Array<U32>, n: Nat) -> U32:
  u32_unchecked.go(n, Array.get_unchecked(U32, a, 0), 0, 0)

def f32_sum.go(n: Nat, r: Array<F32> & F32, +i: U32, +acc: F32) -> F32:
  match n:
    case 0n:
      (a, x) = r
      F32.add(acc, x)
    case 1n+p:
      (a, x) = r
      f32_sum.go(p, Array.get(F32, a, i), (i + 1 : U32), F32.add(acc, x))

def f32_sum(a: Array<F32>, n: Nat) -> F32:
  f32_sum.go(n, Array.get(F32, a, 0), 0, 0.0)

def u32_swap_sum.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  match n:
    case 0n:
      (a, x) = r
      (acc + x : U32)
    case 1n+p:
      (a, x) = r
      u32_swap_sum.go(p, Array.swap(U32, a, i, 0), (i + 1 : U32), (acc + x : U32))

def u32_swap_sum(a: Array<U32>, n: Nat) -> U32:
  u32_swap_sum.go(n, Array.swap(U32, a, 0, 0), 0, 0)

def nat_sum.go(n: Nat, r: Array<Nat> & Nat, +i: U32, +acc: Nat) -> Nat:
  match n:
    case 0n:
      (a, x) = r
      Nat.add(acc, x)
    case 1n+p:
      (a, x) = r
      nat_sum.go(p, Array.get(Nat, a, i), (i + 1 : U32), Nat.add(acc, x))

def nat_sum(a: Array<Nat>, n: Nat) -> Nat:
  nat_sum.go(n, Array.get(Nat, a, 0), 0, 0n)

# ---- pair returns: tuple path and multi-value path ----------------------------

def u32_get_pair(a: Array<U32>, +i: U32) -> Array<U32> & U32:
  Array.get(U32, a, i)

def u32_get_pair_split.go(r: Array<U32> & U32) -> U32:
  (b, x) = r
  (x + 1 : U32)

def u32_get_pair_split(a: Array<U32>, +i: U32) -> U32:
  u32_get_pair_split.go(u32_get_pair(a, i))

def u32_get_unchecked_pair(a: Array<U32>, +i: U32) -> Array<U32> & U32:
  Array.get_unchecked(U32, a, i)

def f32_get_unchecked_pair(a: Array<F32>, +i: U32) -> Array<F32> & F32:
  Array.get_unchecked(F32, a, i)

def char_get_unchecked_pair(a: Array<Char>, +i: U32) -> Array<Char> & Char:
  Array.get_unchecked(Char, a, i)

def u32_get_unchecked_pair_split.go(r: Array<U32> & U32) -> U32:
  (b, x) = r
  (x + 2 : U32)

def u32_get_unchecked_pair_split(a: Array<U32>, +i: U32) -> U32:
  u32_get_unchecked_pair_split.go(u32_get_unchecked_pair(a, i))

def f32_get_unchecked_pair_split.go(r: Array<F32> & F32) -> F32:
  (b, x) = r
  F32.add(x, 1.0)

def f32_get_unchecked_pair_split(a: Array<F32>, +i: U32) -> F32:
  f32_get_unchecked_pair_split.go(f32_get_unchecked_pair(a, i))

def char_get_unchecked_pair_split.go(r: Array<Char> & Char) -> U32:
  (b, x) = r
  Char.to_u32(x)

def char_get_unchecked_pair_split(a: Array<Char>, +i: U32) -> U32:
  char_get_unchecked_pair_split.go(char_get_unchecked_pair(a, i))

def u32_swap_pair_split.go(r: Array<U32> & U32) -> U32:
  (b, old) = r
  (old + u32_first(b) : U32)

def u32_swap_pair_split(a: Array<U32>, +i: U32, +v: U32) -> U32:
  u32_swap_pair_split.go(u32_swap_arr(a, i, v))

def f32_swap_pair_split.go(r: Array<F32> & F32) -> F32:
  (b, old) = r
  F32.add(old, f32_first(b))

def f32_swap_pair_split(a: Array<F32>, +i: U32, v: F32) -> F32:
  f32_swap_pair_split.go(f32_swap_arr(a, i, v))

# ---- masked wrap-around and unchecked access ----------------------------------

def u32_masked_get(+x: U32, +i: U32) -> U32:
  u32_get(Array.new(U32, 2n, x), i)

def u32_masked_set(+x: U32, +i: U32, +v: U32) -> U32:
  u32_get(u32_set(Array.new(U32, 4n, x), i, v), i)

def f32_masked_get(v: F32, +i: U32) -> F32:
  f32_get(pub_new_f32(2n, v), i)

def u32_unchecked_roundtrip(+x: U32, +v: U32) -> U32:
  a = u32_set(u32_set(Array.new(U32, 4n, 0), 0, x), 3, v)
  u32_get_unchecked(a, 3)

def f32_unchecked_roundtrip(v: F32, w: F32) -> F32:
  a = f32_set(f32_set(pub_new_f32(4n, 0.0), 0, v), 3, w)
  f32_get_unchecked(a, 3)

def char_unchecked_roundtrip(c: Char, d: Char) -> U32:
  a = char_set(char_set(pub_new_char(4n, 'a'), 0, c), 3, d)
  char_get_unchecked(a, 3)

# ---- polymorphic flows --------------------------------------------------------

def poly_id(-A: Data, a: Array<A>) -> Array<A>:
  a

def poly_get(-A: Data, a: Array<A>, +i: U32) -> Array<A> & A:
  Array.get(A, a, i)

def poly_get_unchecked(-A: Data, a: Array<A>, +i: U32) -> Array<A> & A:
  Array.get_unchecked(A, a, i)

def poly_set(-A: Data, a: Array<A>, +i: U32, x: A) -> Array<A>:
  Array.set(A, a, i, x)

def poly_swap(-A: Data, a: Array<A>, +i: U32, x: A) -> Array<A> & A:
  Array.swap(A, a, i, x)

def from_poly_u32(+d: Nat, +x: U32) -> U32:
  u32_first(mk(U32, d, x))

def from_leaf_u32(+x: U32) -> U32:
  u32_first(mk_leaf(U32, x))

def from_poly_char(c: Char, +d: Nat) -> U32:
  Char.to_u32(char_first(mk(Char, d, c)))

def from_leaf_char(c: Char) -> U32:
  Char.to_u32(char_first(mk_leaf(Char, c)))

def from_poly_f32(v: F32, +d: Nat) -> F32:
  f32_first(mk(F32, d, v))

def from_leaf_f32(v: F32) -> F32:
  f32_first(mk_leaf(F32, v))

def poly_get_u32(+d: Nat, +x: U32, +i: U32) -> U32:
  pair_u32(poly_get(U32, mk(U32, d, x), i))

def poly_set_char(c: Char, d: Char) -> U32:
  a = mk_leaf(Char, c)
  Char.to_u32(char_first(poly_set(Char, a, 0, d)))

def u32_poly_roundtrip(+x: U32, +y: U32) -> U32:
  a = Array.new(U32, 2n, x)
  b = poly_id(U32, a)
  c = poly_set(U32, b, 1, y)
  pair_u32(poly_get(U32, c, 1))

def u32_poly_unchecked(+x: U32, +y: U32) -> U32:
  a = Array.set(U32, Array.new(U32, 2n, x), 1, y)
  pair_u32(poly_get_unchecked(U32, poly_id(U32, a), 1))

def f32_poly_roundtrip(v: F32, w: F32) -> F32:
  a = pub_new_f32(2n, v)
  b = poly_set(F32, poly_id(F32, a), 1, w)
  pair_f32(poly_get(F32, b, 1))

def f32_poly_unchecked(v: F32, w: F32) -> F32:
  a = f32_set(pub_new_f32(2n, v), 1, w)
  pair_f32(poly_get_unchecked(F32, poly_id(F32, a), 1))

def char_poly_roundtrip(c: Char, d: Char) -> U32:
  a = Array.new(Char, 2n, c)
  b = poly_set(Char, poly_id(Char, a), 1, d)
  Char.to_u32(pair_char(poly_get(Char, b, 1)))

def u32_swap_pair_sum(r: Array<U32> & U32) -> U32:
  (a, old) = r
  (old + u32_first(a) : U32)

def u32_poly_swap(+x: U32, +y: U32) -> U32:
  r = poly_swap(U32, Array.new(U32, 1n, x), 0, y)
  u32_swap_pair_sum(r)

def f32_swap_pair_sum(r: Array<F32> & F32) -> F32:
  (a, old) = r
  F32.add(old, f32_first(a))

def f32_poly_swap(v: F32, w: F32) -> F32:
  r = poly_swap(F32, pub_new_f32(1n, v), 0, w)
  f32_swap_pair_sum(r)

def char_swap_old.go(r: Array<Char> & Char) -> U32:
  (a, old) = r
  Char.to_u32(old)

def char_poly_swap(c: Char, d: Char) -> U32:
  char_swap_old.go(poly_swap(Char, Array.new(Char, 1n, c), 0, d))

def fwd1(-A: Data, a: Array<A>) -> Array<A>:
  poly_id(A, a)

def fwd2(-A: Data, a: Array<A>, +i: U32) -> Array<A> & A:
  poly_get(A, fwd1(A, a), i)

def fwd3(-A: Data, a: Array<A>, +i: U32, x: A) -> Array<A>:
  poly_set(A, fwd1(A, a), i, x)

def u32_forward(+x: U32, +y: U32) -> U32:
  a = fwd1(U32, Array.new(U32, 2n, x))
  b = poly_set(U32, fwd1(U32, a), 1, y)
  pair_u32(fwd2(U32, fwd1(U32, b), 1))

def f32_forward(v: F32, w: F32) -> F32:
  a = fwd1(F32, pub_new_f32(2n, v))
  b = fwd3(F32, a, 1, w)
  pair_f32(fwd2(F32, fwd1(F32, b), 1))

def char_forward(c: Char, d: Char) -> U32:
  a = fwd1(Char, pub_new_char(2n, c))
  b = fwd3(Char, a, 1, d)
  Char.to_u32(pair_char(fwd2(Char, fwd1(Char, b), 1)))

# ---- conditional join, HOFs, closures ----------------------------------------

def join_arr(c: Bool, +d: Nat, +x: U32) -> Array<U32>:
  match c:
    case True{}:
      mk(U32, d, x)
    case False{}:
      Array.new(U32, d, x)

def join_get(c: Bool, +d: Nat, +x: U32, +i: U32) -> U32:
  pair_u32(Array.get(U32, join_arr(c, d, x), i))

def join_first(c: Bool, +x: U32) -> U32:
  u32_first(join_arr(c, 0n, x))

def join_f32_arr(c: Bool, v: F32) -> Array<F32>:
  match c:
    case True{}:
      mk(F32, 1n, v)
    case False{}:
      pub_new_f32(1n, v)

def join_f32(c: Bool, v: F32, w: F32) -> F32:
  a = Array.set(F32, join_f32_arr(c, v), 1, w)
  f32_get(a, 1)

def join_first_f32(c: Bool, v: F32) -> F32:
  f32_first(join_f32_arr(c, v))

def add_first_pair(r: Array<U32> & U32) -> Array<U32>:
  (a, x) = r
  Array.set(U32, a, 0, U32.add(x, 1))

def add_first_u32(a: Array<U32>) -> Array<U32>:
  add_first_pair(Array.get(U32, a, 0))

def apply_arr(f: Array<U32> -> Array<U32>, a: Array<U32>) -> Array<U32>:
  f(a)

def hof_roundtrip(+d: Nat, +x: U32) -> U32:
  u32_first(apply_arr((a: Array<U32>) => add_first_u32(a), Array.new(U32, d, x)))

def make_f32_arr(v: F32) -> Array<F32>:
  pub_new_f32(2n, v)

def apply_f32_arr(f: F32 -> Array<F32>, v: F32) -> F32:
  f32_first(f(v))

def hof_make(v: F32) -> F32:
  apply_f32_arr((x: F32) => make_f32_arr(x), v)

def cap_set(+v: U32) -> Array<U32> -> Array<U32>:
  (a: Array<U32>) => Array.set(U32, a, 1, v)

def captured_write(+x: U32, +v: U32) -> U32:
  f = cap_set(v)
  pair_u32(Array.get(U32, f(Array.new(U32, 2n, x)), 1))

def cap_read(+x: U32) -> U32 -> U32:
  a = Array.new(U32, 2n, x)
  (i: U32) => pair_u32(Array.get(U32, a, i))

def captured_read(+x: U32, +i: U32) -> U32:
  cap_read(x)(i)

def cap_f32(v: F32) -> U32 -> F32:
  a = pub_new_f32(2n, v)
  (i: U32) => f32_get(a, i)

def captured_f32(v: F32, +i: U32) -> F32:
  cap_f32(v)(i)

# ---- generic Type record holding Array<A> --------------------------------------

type ArrBox<-A: Type> is Type:
  ArrBox{arr: Array<A>, tag: U32}

def box_wrap(-A: Type, a: Array<A>, +tag: U32) -> ArrBox<A>:
  ArrBox{a, tag}

def box_get(r: ArrBox<U32>, +i: U32) -> U32:
  ArrBox{arr, tag} = r
  (pair_u32(Array.get(U32, arr, i)) + tag : U32)

def box_unboxed(+x: U32, +tag: U32) -> U32:
  box_get(box_wrap(U32, Array.new(U32, 2n, x), tag), 1)

def box_poly(+x: U32, +tag: U32) -> U32:
  box_get(box_wrap(U32, mk(U32, 2n, x), tag), 1)

# ---- Nat array and value-based specialization --------------------------------

def nat_update() -> Nat:
  a = Array.set(Nat, Array.new(Nat, 2n, 0n), 1, Nat.mul(65536n, 65536n))
  pair_nat(Array.get(Nat, a, 1))

def nat_small() -> Nat:
  a = Array.set(Nat, Array.new(Nat, 2n, 0n), 1, 3n)
  pair_nat(Array.get(Nat, a, 1))

# ---- ANode mixed representations and split -----------------------------------

def u32_add_at_pair(r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:
  (a, x) = r
  (acc + pair_u32(Array.get(U32, a, i)) : U32)

def f32_add_at_pair(r: Array<F32> & F32, +i: U32, +acc: F32) -> F32:
  (a, x) = r
  F32.add(acc, pair_f32(Array.get(F32, a, i)))

def mixed_vw_u32(+x: U32, +y: U32) -> U32:
  v = mk(U32, 1n, x)
  w = Array.new(U32, 1n, y)
  n = {ANode{v, w} : Array<U32>}
  u32_add_at_pair(Array.get(U32, n, 0), 2, 0)

def mixed_wv_u32(+x: U32, +y: U32) -> U32:
  w = Array.new(U32, 1n, x)
  v = mk(U32, 1n, y)
  n = {ANode{w, v} : Array<U32>}
  u32_add_at_pair(Array.get(U32, n, 0), 2, 0)

def mixed_ww_u32(+x: U32, +y: U32) -> U32:
  w1 = Array.new(U32, 1n, x)
  w2 = Array.new(U32, 1n, y)
  n = {ANode{w1, w2} : Array<U32>}
  u32_add_at_pair(Array.get(U32, n, 0), 2, 0)

def mixed_vf_f32(v: F32, w: F32) -> F32:
  a = mk(F32, 1n, v)
  b = pub_new_f32(1n, w)
  n = {ANode{a, b} : Array<F32>}
  f32_add_at_pair(Array.get(F32, n, 0), 2, 0.0)

def mixed_fv_f32(v: F32, w: F32) -> F32:
  b = pub_new_f32(1n, v)
  a = mk(F32, 1n, w)
  n = {ANode{b, a} : Array<F32>}
  f32_add_at_pair(Array.get(F32, n, 0), 2, 0.0)

def mixed_ff_f32(v: F32, w: F32) -> F32:
  b1 = pub_new_f32(1n, v)
  b2 = pub_new_f32(1n, w)
  n = {ANode{b1, b2} : Array<F32>}
  f32_add_at_pair(Array.get(F32, n, 0), 2, 0.0)

def node_split_u32(n: Array<U32>, +i: U32) -> U32:
  match n:
    case ALeaf{x}:
      x
    case ANode{l, r}:
      (pair_u32(Array.get(U32, l, i)) + pair_u32(Array.get(U32, r, i)) : U32)

def node_split_poly_mono(+x: U32, +y: U32) -> U32:
  v = mk(U32, 1n, x)
  w = Array.new(U32, 1n, y)
  node_split_u32({ANode{v, w} : Array<U32>}, 0)

def node_split_mono_poly(+x: U32, +y: U32) -> U32:
  v = Array.new(U32, 1n, x)
  w = mk(U32, 1n, y)
  node_split_u32({ANode{v, w} : Array<U32>}, 0)

def leaf_ref_u32(a: Array<U32>) -> U32:
  match a:
    case ALeaf{y}:
      y
    case ANode{l, _}:
      u32_first(l)

def leaf_ref_boxed(+x: U32) -> U32:
  leaf_ref_u32({ALeaf{x} : Array<U32>})

def leaf_ref_poly(+x: U32) -> U32:
  leaf_ref_u32(mk_leaf(U32, x))

def leaf_ref_mono(+x: U32) -> U32:
  leaf_ref_u32(Array.new(U32, 1n, x))

def leaf_ref_f32(a: Array<F32>) -> F32:
  match a:
    case ALeaf{y}:
      y
    case ANode{l, _}:
      f32_first(l)

def leaf_ref_poly_f32(v: F32) -> F32:
  leaf_ref_f32(mk_leaf(F32, v))

def leaf_ref_mono_f32(v: F32) -> F32:
  leaf_ref_f32(pub_new_f32(1n, v))

# ---- Array.clone --------------------------------------------------------------

def clone_pair_u32(a: Array<U32>) -> Array<U32> & Array<U32>:
  Array.clone(U32, a)

def clone_pair_f32(a: Array<F32>) -> Array<F32> & Array<F32>:
  Array.clone(F32, a)

def clone_sum.go(r: Array<U32> & Array<U32>) -> U32:
  (b, c) = r
  (pair_u32(Array.get(U32, b, 0)) + pair_u32(Array.get(U32, c, 1)) : U32)

def clone_check_u32(+x: U32) -> U32:
  clone_sum.go(clone_pair_u32(Array.new(U32, 2n, x)))

def clone_check_poly_u32(+x: U32) -> U32:
  clone_sum.go(clone_pair_u32(mk(U32, 2n, x)))

# ---- depth overflow for both array-new and array-new-as -----------------------

def big_boxed(+d: Nat) -> Array<Nat>:
  Array.new(Nat, d, 0n)

def big_unboxed(+d: Nat) -> Array<U32>:
  Array.new(U32, d, 0)

def big_float(+d: Nat) -> Array<F32>:
  Array.new(F32, d, 0.0)`;

// The same arrays allocated in an arena and copied back to the heap.
const ARENA_CORE = `import Base

# ---- unboxed arrays allocated in an arena and handed back on the heap ---------

def new_u32(+d: Nat, +x: U32) -> Array<U32>:
  Array.new(U32, d, x)

def new_f32(+d: Nat, v: F32) -> Array<F32>:
  Array.new(F32, d, v)

def leaf_u32(+x: U32) -> Array<U32>:
  ALeaf{x}

def fill_u32.go(n: Nat, a: Array<U32>, +i: U32) -> Array<U32>:
  match n:
    case 0n:
      a
    case 1n+p:
      fill_u32.go(p, Array.set(U32, a, i, (i * 3 : U32)), (i + 1 : U32))

def fill_u32(+d: Nat, n: Nat) -> Array<U32>:
  fill_u32.go(n, Array.new(U32, d, 0), 0)

def fill_f32.go(n: Nat, a: Array<F32>, +i: U32) -> Array<F32>:
  match n:
    case 0n:
      a
    case 1n+p:
      fill_f32.go(p, Array.set(F32, a, i, F32.neg(U32.to_f32(i))), (i + 1 : U32))

def fill_f32(+d: Nat, n: Nat) -> Array<F32>:
  fill_f32.go(n, Array.new(F32, d, 0.0), 0)

# ---- a simple-vector of arena-allocated structs and strings --------------------

type Point is Data:
  Point{px: U32, py: F32}

def points.go(n: Nat, a: Array<Point>, +i: U32) -> Array<Point>:
  match n:
    case 0n:
      a
    case 1n+p:
      points.go(p, Array.set(Point, a, i, Point{i, U32.to_f32(i)}), (i + 1 : U32))

def points(+d: Nat, +n: Nat) -> Array<Point>:
  points.go(n, Array.new(Point, d, Point{0, 0.0}), 0)

def strs.go(n: Nat, a: Array<String>, +i: U32, +s: String) -> Array<String>:
  match n:
    case 0n:
      a
    case 1n+p:
      strs.go(p, Array.set(String, a, i, String.append(s, "!")), (i + 1 : U32), s)

def strs(+d: Nat, +n: Nat, +s: String) -> Array<String>:
  strs.go(n, Array.new(String, d, s), 0, s)

# ---- a tuple of two arrays, one unboxed and one boxed --------------------------

def both(+d: Nat, +x: U32) -> Array<U32> & Array<String>:
  (Array.new(U32, d, x), Array.new(String, d, "q"))`;

let tmpDir = "";
let coreLisp = "";
let coreFasl = "";
let arenaLisp = "";
let arenaFasl = "";

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-array-specialized-"));
  const coreDir = path.join(tmpDir, "core");
  const arenaDir = path.join(tmpDir, "arena");
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(arenaDir, { recursive: true });
  fs.writeFileSync(path.join(coreDir, "spec.bend"), CORE);
  fs.writeFileSync(path.join(arenaDir, "spec_arena.bend"), ARENA_CORE);
  const core = await emitCl(path.join(coreDir, "spec.bend"), coreDir, "bend.arr");
  const arena = await emitCl(path.join(arenaDir, "spec_arena.bend"), arenaDir, "bend.arr-arena", { arena: true });
  coreLisp = core.lispPath;
  coreFasl = core.lispPath.replace(/\.lisp$/, ".fasl");
  arenaLisp = arena.lispPath;
  arenaFasl = arena.lispPath.replace(/\.lisp$/, ".fasl");
}, 60_000);

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Run a script of Lisp forms against a loaded fasl: the script is a file so `in-package` takes effect form by form. */
async function runLisp(name: string, script: string, fasl: string): Promise<{ out: string; err: string; code: number }> {
  const file = path.join(tmpDir, `${name}.lisp`);
  fs.writeFileSync(file, script);
  const proc = Bun.spawn([SBCL, "--dynamic-space-size", "2048", "--noinform", "--non-interactive", "--load", fasl, "--load", file, "--quit"], { cwd: tmpDir, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

/** Each `(assert ...)` in the script prints `DONE` only when every one passed. */
async function expectAll(name: string, forms: string[], fasl: string, pkg = "bend.arr"): Promise<void> {
  const r = await runLisp(name, `(in-package :${pkg})\n${forms.join("\n")}\n(write-line "DONE")\n`, fasl);
  expect(r.code, `${r.out}\n${r.err}`).toBe(0);
  expect(r.out).toContain("DONE");
}

testSuite("specialized arrays: unboxed Array<U32>, Array<Char> and Array<F32> behind a union Lisp ABI", () => {
  test("both cores compile under SBCL with zero warnings and zero style-warnings", async () => {
    const entries = `(list (list ${JSON.stringify(coreLisp)} ${JSON.stringify(coreFasl)}) (list ${JSON.stringify(arenaLisp)} ${JSON.stringify(arenaFasl)}))`;
    const script = [
      "(let ((bad 0))",
      "  (dolist (entry " + entries + ")",
      "    (destructuring-bind (lisp fasl) entry",
      "      (let ((w 0) (s 0) (notes nil))",
      "        (handler-bind ((sb-ext:compiler-note (lambda (c) (muffle-warning c)))",
      "                       (style-warning (lambda (c) (incf s) (push (princ-to-string c) notes) (muffle-warning c)))",
      "                       (warning (lambda (c) (incf w) (push (princ-to-string c) notes) (muffle-warning c))))",
      "          (multiple-value-bind (o f p) (compile-file lisp :output-file fasl :verbose nil :print nil)",
      "            (declare (ignore o p))",
      '            (format t "COMPILE warnings=~d style=~d fail=~a~%" w s f)',
      '            (dolist (n (nreverse notes)) (format t "  ~a~%" n))',
      "            (when (or (plusp w) (plusp s) f) (incf bad) (push lisp notes)))))))",
      "  (when (plusp bad) (sb-ext:exit :code 2)))",
      "",
    ].join("\n");
    const file = path.join(tmpDir, "compile.lisp");
    fs.writeFileSync(file, script);
    const proc = Bun.spawn([SBCL, "--dynamic-space-size", "2048", "--noinform", "--non-interactive", "--load", file, "--quit"], { cwd: tmpDir, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, `${out}\n${err}`).toBe(0);
    expect(out.match(/COMPILE warnings=0 style=0 fail=NIL/g)?.length).toBe(2);
    // the emitted core reaches every typed macro, on both the pair-returning and the
    // two-value path, and the polymorphic dispatch for an element type it does not know
    const lisp = fs.readFileSync(coreLisp, "utf8");
    for (const form of [
      "(array-new-as bend-u32",
      "(array-new-as single-float",
      "(array-leaf-as bend-u32",
      "(array-leaf-as single-float",
      "(array-set-as bend-u32",
      "(array-set-as single-float",
      "(array-get-as bend-u32",
      "(array-get-unchecked-as bend-u32",
      "(array-swap-as bend-u32",
      "(array-swap-as single-float",
      "(array-get-values-as bend-u32",
      "(array-get-unchecked-values-as bend-u32",
      "(array-swap-values-as bend-u32",
      "(array-get-values-as single-float",
      "(array-swap-values-as single-float",
      "(array-node ",
      "(array-get ",
      "(array-set ",
      "(array-swap ",
      "(array-ref ",
      "(array-new ",
    ]) {
      expect(lisp, `emitted core lacks ${form}`).toContain(form);
    }
  });

  test("monomorphic Array<U32>, Array<Char> and Array<F32> allocations are unboxed Lisp arrays", async () => {
    await expectAll(
      "unboxed",
      [
        "(assert (typep (pub-new-u32 2 7) '(simple-array (unsigned-byte 32) (*))))",
        "(assert (typep (pub-leaf-u32 7) '(simple-array (unsigned-byte 32) (*))))",
        "(assert (typep (pub-new-char 1 65) '(simple-array (unsigned-byte 32) (*))))",
        "(assert (typep (pub-leaf-char 65) '(simple-array (unsigned-byte 32) (*))))",
        "(assert (typep (pub-new-f32 2 1.5f0) '(simple-array single-float (*))))",
        "(assert (typep (pub-leaf-f32 1.5f0) '(simple-array single-float (*))))",
        "(let ((a (pub-new-u32 3 7)) (c (pub-new-char 2 65)) (f (pub-new-f32 2 -1.5f0)))",
        "  (assert (= (length a) 8))",
        "  (assert (= (aref a 0) 7))",
        "  (assert (= (aref a 7) 7))",
        "  (assert (= (length c) 4))",
        "  (assert (= (aref c 3) 65))",
        "  (assert (= (length f) 4))",
        "  (assert (= (aref f 3) -1.5f0)))",
        "(assert (= (aref (pub-leaf-u32 4294967295) 0) 4294967295))",
        "(assert (= (aref (pub-leaf-char 66) 0) 66))",
        "(assert (= (aref (pub-leaf-f32 2.25f0) 0) 2.25f0))",
      ],
      coreFasl,
    );
  });

  test("polymorphic constructors handed to monomorphic consumers read and write the elements", async () => {
    await expectAll(
      "poly_to_mono",
      [
        // Array.new and ALeaf under a type variable make a simple-vector; the consumer
        // takes Array<U32>/Array<Char>/Array<F32> and reads it through both representations
        "(assert (= (from-poly-u32 2 9) 9))",
        "(assert (= (from-leaf-u32 9) 9))",
        "(assert (= (from-poly-char 65 2) 65))",
        "(assert (= (from-leaf-char 90) 90))",
        "(assert (= (from-poly-f32 -1.5f0 2) -1.5f0))",
        "(assert (= (from-leaf-f32 2.25f0) 2.25f0))",
        "(assert (= (poly-get-u32 2 5 3) 5))",
        "(assert (= (poly-set-char 65 90) 90))",
      ],
      coreFasl,
    );
  });

  test("monomorphic unboxed arrays pass through polymorphic helpers and back to monomorphic ones", async () => {
    await expectAll(
      "mono_poly",
      [
        "(assert (= (u32-poly-roundtrip 1 2) 2))",
        "(assert (= (u32-poly-unchecked 1 2) 2))",
        "(assert (= (f32-poly-roundtrip -1.5f0 3.25f0) 3.25f0))",
        "(assert (= (f32-poly-unchecked -1.5f0 3.25f0) 3.25f0))",
        "(assert (= (char-poly-roundtrip 65 66) 66))",
        "(assert (= (u32-poly-swap 1 2) 3))",
        "(assert (= (f32-poly-swap 1.5f0 2.5f0) 4.0f0))",
        "(assert (= (char-poly-swap 65 66) 65))",
        // multi-hop forwarding through polymorphic identity, get and set
        "(assert (= (u32-forward 1 2) 2))",
        "(assert (= (f32-forward 1.5f0 2.5f0) 2.5f0))",
        "(assert (= (char-forward 65 66) 66))",
        // the polymorphic operations dispatch over simple-vector and both unboxed types from the host
        "(assert (= (tuple-snd (poly-get (vector 4 5 6 7) 2)) 6))",
        "(assert (= (tuple-snd (poly-get-unchecked (vector 4 5 6 7) 2)) 6))",
        "(let ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 8)))",
        "  (assert (= (tuple-snd (poly-get a 1)) 8))",
        "  (assert (= (tuple-snd (poly-get-unchecked a 1)) 8))",
        "  (let ((b (poly-set a 2 5)))",
        "    (assert (eq b a))",
        "    (assert (= (aref a 2) 5)))",
        "  (let ((r (poly-swap a 0 7)))",
        "    (assert (eq (tuple-fst r) a))",
        "    (assert (= (tuple-snd r) 8))",
        "    (assert (= (aref a 0) 7))))",
        "(let ((a (vector 1 2 3 4)))",
        "  (assert (eq (poly-id a) a))",
        "  (assert (eq (poly-set a 1 9) a))",
        "  (assert (= (aref a 1) 9)))",
        "(assert (= (tuple-snd (poly-get (make-array 4 :element-type 'single-float :initial-element 2.5f0) 1)) 2.5f0))",
      ],
      coreFasl,
    );
  });

  test("conditional joins, higher-order functions, closures and generic records carry the union array type", async () => {
    await expectAll(
      "join_hof",
      [
        // one branch a polymorphic simple-vector, one an unboxed array
        "(assert (= (join-first t 5) 5))",
        "(assert (= (join-first nil 5) 5))",
        "(assert (= (join-get t 2 5 1) 5))",
        "(assert (= (join-get nil 2 5 1) 5))",
        "(assert (= (join-f32 t 1.5f0 2.5f0) 2.5f0))",
        "(assert (= (join-f32 nil 1.5f0 2.5f0) 2.5f0))",
        "(assert (= (join-first-f32 t 1.5f0) 1.5f0))",
        "(assert (= (join-first-f32 nil 1.5f0) 1.5f0))",
        "(assert (= (hof-roundtrip 2 4) 5))",
        "(assert (= (hof-make 1.5f0) 1.5f0))",
        "(assert (= (captured-write 1 7) 7))",
        "(assert (= (captured-read 5 3) 5))",
        "(assert (= (captured-f32 -1.5f0 1) -1.5f0))",
        // a generic `is Type` record holding Array<A>, built polymorphically and read monomorphically
        "(assert (= (box-unboxed 7 10) 17))",
        "(assert (= (box-poly 7 10) 17))",
      ],
      coreFasl,
    );
  });

  test("boundary values, masked wrap-around and unchecked access hold for each element type", async () => {
    await expectAll(
      "boundaries",
      [
        "(assert (= (u32-boundary-roundtrip) 4294967295))",
        "(assert (= (u32-get (vector 0 3) 0) 0))",
        "(assert (= (u32-get (pub-new-u32 2 0) 1) 0))",
        "(assert (= (f32-get (make-array 4 :element-type 'single-float :initial-element 0.0f0) 2) 0.0f0))",
        "(assert (= (char-boundary-roundtrip) 122))",
        "(assert (= (f32-neg-roundtrip 2.5f0) -2.5f0))",
        "(assert (= (f32-frac-roundtrip) -1.75f0))",
        // an index past the length is masked with (1- length)
        "(assert (= (u32-masked-get 7 5) 7))",
        "(assert (= (u32-masked-set 1 5 9) 9))",
        "(assert (= (f32-masked-get 1.5f0 3) 1.5f0))",
        // unchecked access inside the length
        "(assert (= (u32-unchecked-roundtrip 1 4294967295) 4294967295))",
        "(assert (= (f32-unchecked-roundtrip -1.5f0 2.25f0) 2.25f0))",
        "(assert (= (char-unchecked-roundtrip 65 90) 90))",
      ],
      coreFasl,
    );
  });

  test("both the pair-returning and the two-value path read, write and swap, and a swap keeps object identity", async () => {
    await expectAll(
      "pairs",
      [
        // every variable an array macro binds in its expansion is uninterned, so none can shadow a caller's
        "(labels ((bound (x) (cond ((atom x) nil) ((and (member (car x) '(let let*) :test #'eq) (consp (cadr x))) (or (some (lambda (b) (let ((v (if (consp b) (car b) b))) (and (symbolp v) (not (null (symbol-package v)))))) (cadr x)) (some #'bound (cddr x)))) (t (some #'bound x)))))",
        "  (dolist (form '((array-new-as bend-u32 d v) (array-leaf-as bend-u32 x) (array-set-as bend-u32 a i v) (array-ref-as bend-u32 a i) (array-get-as bend-u32 a i) (array-get-values-as bend-u32 a i) (array-get-unchecked-as bend-u32 a i) (array-get-unchecked-values-as bend-u32 a i) (array-swap-as bend-u32 a i v) (array-swap-values-as bend-u32 a i v)))",
        '    (assert (not (bound (macroexpand-1 form))) () "~s" form)))',
        // a pair returned from a function reaches the caller as a tuple, and as two values
        // when its caller splits it: both read the same elements
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 3)) (r (u32-get-pair a 2)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 3))",
        "  (assert (= (u32-get-pair-split a 2) 4)))",
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 3)) (r (u32-get-unchecked-pair a 2)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 3))",
        "  (assert (= (u32-get-unchecked-pair-split a 2) 5)))",
        "(let* ((a (make-array 4 :element-type 'single-float :initial-element 2.0f0)) (r (f32-get-unchecked-pair a 1)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 2.0f0))",
        "  (assert (= (f32-get-unchecked-pair-split a 1) 3.0f0)))",
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 65)) (r (char-get-unchecked-pair a 1)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 65))",
        "  (assert (= (char-get-unchecked-pair-split a 1) 65)))",
        // a swap hands back the old element and the same array object
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 1)) (r (u32-swap-arr a 1 5)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 1))",
        "  (assert (= (aref a 1) 5)))",
        "(let* ((a (make-array 4 :element-type 'single-float :initial-element 1.5f0)) (r (f32-swap-arr a 1 5.0f0)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 1.5f0))",
        "  (assert (= (aref a 1) 5.0f0)))",
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 65)) (r (char-swap-arr a 1 90)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (= (tuple-snd r) 65))",
        "  (assert (= (aref a 1) 90)))",
        // a split pair from a swap: the old value and the array it was taken from
        "(assert (= (u32-swap-pair-split (vector 1 2 3 4) 1 5) 3))",
        "(assert (= (f32-swap-pair-split (vector 1.0f0 2.0f0 3.0f0 4.0f0) 1 5.0f0) 3.0f0))",
        // loops over the two-value path, on a simple-vector and on an unboxed array
        "(assert (= (u32-sum (vector 1 2 3 4 5 6 7 10) 8) 39))",
        "(assert (= (u32-sum (make-array 8 :element-type '(unsigned-byte 32) :initial-element 1) 8) 9))",
        "(assert (= (u32-unchecked-sum (vector 1 2 3 4 5 6 7 10) 8) 39))",
        "(assert (= (u32-unchecked-sum (make-array 8 :element-type '(unsigned-byte 32) :initial-element 1) 8) 9))",
        "(assert (= (f32-sum (vector 1.0f0 2.0f0 3.0f0 4.0f0) 4) 11.0f0))",
        "(assert (= (f32-sum (make-array 4 :element-type 'single-float :initial-element 2.0f0) 4) 10.0f0))",
        "(assert (= (u32-swap-sum (vector 1 2 3 4 5 6 7 10) 8) 38))",
        "(let ((a (make-array 8 :element-type '(unsigned-byte 32) :initial-element 1)))",
        "  (assert (= (u32-swap-sum a 8) 8))",
        "  (assert (= (aref a 7) 0)))",
        "(assert (= (nat-sum (vector 1 2 3 4) 4) 11))",
      ],
      coreFasl,
    );
  });

  test("mixed ANode trees of boxed and unboxed arrays concatenate, split, clone and read leaves", async () => {
    await expectAll(
      "mixed",
      [
        // V+W, W+V, W+W for U32; V+F, F+V, F+F for F32
        "(assert (= (mixed-vw-u32 1 2) 2))",
        "(assert (= (mixed-wv-u32 1 2) 2))",
        "(assert (= (mixed-ww-u32 1 2) 2))",
        "(assert (= (mixed-vf-f32 1.5f0 2.5f0) 2.5f0))",
        "(assert (= (mixed-fv-f32 1.5f0 2.5f0) 2.5f0))",
        "(assert (= (mixed-ff-f32 1.5f0 2.5f0) 2.5f0))",
        // ANode pattern match splits the concatenation; ALeaf pattern match reads slot 0
        "(assert (= (node-split-poly-mono 1 2) 3))",
        "(assert (= (node-split-mono-poly 1 2) 3))",
        "(assert (= (leaf-ref-boxed 7) 7))",
        "(assert (= (leaf-ref-poly 7) 7))",
        "(assert (= (leaf-ref-mono 7) 7))",
        "(assert (= (leaf-ref-poly-f32 1.5f0) 1.5f0))",
        "(assert (= (leaf-ref-mono-f32 1.5f0) 1.5f0))",
        // Array.clone copies an unboxed array and a boxed one alike
        "(assert (= (clone-check-u32 7) 14))",
        "(assert (= (clone-check-poly-u32 7) 14))",
        "(let* ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 6)) (r (clone-pair-u32 a)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (not (eq (tuple-fst r) (tuple-snd r))))",
        "  (assert (typep (tuple-snd r) '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (= (aref (tuple-snd r) 3) 6)))",
        "(let* ((a (vector 1 2 3 4)) (r (clone-pair-u32 a)))",
        "  (assert (eq (tuple-fst r) a))",
        "  (assert (simple-vector-p (tuple-snd r)))",
        "  (assert (= (aref (tuple-snd r) 2) 3)))",
        "(let* ((a (make-array 2 :element-type 'single-float :initial-element 1.5f0)) (r (clone-pair-f32 a)))",
        "  (assert (not (eq (tuple-fst r) (tuple-snd r))))",
        "  (assert (typep (tuple-snd r) '(simple-array single-float (*))))",
        "  (assert (= (aref (tuple-snd r) 1) 1.5f0)))",
      ],
      coreFasl,
    );
  });

  test("a Nat array initialized with a small value and updated past 2^32 - 1 stays a Nat array", async () => {
    await expectAll(
      "nat",
      [
        "(assert (= (nat-small) 3))",
        "(assert (= (nat-update) 4294967296))",
        // the same cells read back as integers past the U32 range
        "(let ((a (vector 0 4294967296)))",
        "  (assert (= (nat-sum a 2) 4294967296)))",
      ],
      coreFasl,
    );
  });

  test("Array.new past the dynamic space reports the same error on the polymorphic and the specialized path", async () => {
    await expectAll(
      "overflow",
      [
        "(defun msg (fn d)",
        '  (handler-case (progn (funcall fn d) "no error") (error (e) (princ-to-string e))))',
        '(let ((want (format nil "bend: Array.new of depth 40 asks for 2^40 slots, more than this Lisp can allocate (~d bytes of dynamic space)" (sb-ext:dynamic-space-size))))',
        "  (assert (string= (msg #'big-boxed 40) want))",
        "  (assert (string= (msg #'big-unboxed 40) want))",
        "  (assert (string= (msg #'big-float 40) want)))",
      ],
      coreFasl,
    );
  });

  test("a CL host passes a simple-vector or an unboxed array in place and a wrong specialized type signals TYPE-ERROR", async () => {
    await expectAll(
      "host_abi",
      [
        // a simple-vector passed into Array<U32> and Array<F32> is updated in place
        "(let* ((v (vector 1 2 3 4)) (r (u32-set v 1 9)))",
        "  (assert (eq v r))",
        "  (assert (= (aref v 1) 9))",
        "  (assert (= (u32-get v 1) 9))",
        "  (assert (= (u32-get-unchecked v 1) 9)))",
        "(let* ((v (vector 1.0f0 2.0f0 3.0f0 4.0f0)) (r (f32-set v 2 7.5f0)))",
        "  (assert (eq v r))",
        "  (assert (= (aref v 2) 7.5f0))",
        "  (assert (= (f32-get v 2) 7.5f0)))",
        "(let* ((v (vector 65 66 67 68)) (r (char-set v 1 90)))",
        "  (assert (eq v r))",
        "  (assert (= (aref v 1) 90))",
        "  (assert (= (char-get v 1) 90)))",
        "(let* ((v (vector 1 2 3 4)) (r (u32-swap-arr v 0 9)))",
        "  (assert (eq (tuple-fst r) v))",
        "  (assert (= (tuple-snd r) 1))",
        "  (assert (= (aref v 0) 9)))",
        // an unboxed (simple-array (unsigned-byte 32) (*)) passed into Array<U32>
        "(let* ((v (make-array 4 :element-type '(unsigned-byte 32) :initial-element 0)) (r (u32-set v 3 4294967295)))",
        "  (assert (eq v r))",
        "  (assert (= (aref v 3) 4294967295))",
        "  (assert (= (u32-get v 3) 4294967295)))",
        "(let* ((v (make-array 4 :element-type 'single-float :initial-element 0.0f0)) (r (f32-set v 1 -2.5f0)))",
        "  (assert (eq v r))",
        "  (assert (= (aref v 1) -2.5f0))",
        "  (assert (= (f32-get v 1) -2.5f0)))",
        // a monomorphic array object handed in and back out keeps its identity
        "(let* ((v (make-array 4 :element-type '(unsigned-byte 32) :initial-element 1)) (r (u32-set v 2 3)))",
        "  (assert (eq v r)))",
        // a simple-array of the other specialized element type is refused
        "(labels ((refused (thunk) (eq :refused (handler-case (progn (funcall thunk) :returned) (type-error () :refused)))))",
        "  (assert (refused (lambda () (u32-set (make-array 2 :element-type 'single-float :initial-element 1.0f0) 0 1))))",
        "  (assert (refused (lambda () (u32-get (make-array 2 :element-type 'single-float :initial-element 1.0f0) 0))))",
        "  (assert (refused (lambda () (char-set (make-array 2 :element-type 'single-float :initial-element 1.0f0) 0 65))))",
        "  (assert (refused (lambda () (f32-set (make-array 2 :element-type '(unsigned-byte 32) :initial-element 0) 0 1.0f0))))",
        "  (assert (refused (lambda () (f32-get (make-array 2 :element-type '(unsigned-byte 32) :initial-element 0) 0)))))",
      ],
      coreFasl,
    );
  });

  test("arrays allocated in an arena come back unboxed, keep sharing, and a simple-vector of structs deep-copies", async () => {
    await expectAll(
      "arena",
      [
        "(assert (member :bend-arena *features*))",
        "(setf *arena-check* t)",
        "(setf *use-arena* t)",
        "(assert *arena-check*)",
        "(defun settle (x) (dotimes (i 3) (fill-u32 8 5)) (sb-ext:gc :full t) x)",
        // unboxed arrays allocated in the arena keep their type and values on the heap
        "(let ((a (settle (new-u32 4 7))))",
        "  (assert (typep a '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (= (length a) 16))",
        "  (assert (= (aref a 0) 7))",
        "  (assert (= (aref a 15) 7)))",
        "(let ((a (settle (new-f32 3 -2.5f0))))",
        "  (assert (typep a '(simple-array single-float (*))))",
        "  (assert (= (length a) 8))",
        "  (assert (= (aref a 0) -2.5f0)))",
        "(let ((a (settle (leaf-u32 4294967295))))",
        "  (assert (typep a '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (= (aref a 0) 4294967295)))",
        "(let ((a (settle (fill-u32 16 10))) (b (settle (fill-f32 16 10))))",
        "  (assert (typep a '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (typep b '(simple-array single-float (*))))",
        "  (assert (= (aref a 0) 0))",
        "  (assert (= (aref a 3) 9))",
        "  (assert (= (aref a 9) 27))",
        "  (assert (= (aref b 3) -3.0f0))",
        "  (assert (= (aref b 9) -9.0f0)))",
        // a simple-vector holding arena-allocated structs and strings is deep-copied
        "(let ((r (settle (points 4 6))))",
        "  (assert (simple-vector-p r))",
        "  (assert (= (length r) 16))",
        "  (assert (= (point-px (aref r 0)) 0))",
        "  (assert (= (point-px (aref r 5)) 5))",
        "  (assert (= (point-py (aref r 5)) 5.0f0)))",
        '(let ((r (settle (strs 4 6 "ab"))))',
        "  (assert (simple-vector-p r))",
        "  (assert (= (length r) 16))",
        '  (assert (string= (aref r 0) "ab!"))',
        '  (assert (string= (aref r 5) "ab!"))',
        '  (assert (string= (aref r 6) "ab")))',
        "(let ((r (settle (both 4 9))))",
        "  (assert (typep (tuple-fst r) '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (simple-vector-p (tuple-snd r)))",
        "  (assert (= (aref (tuple-fst r) 15) 9))",
        '  (assert (string= (aref (tuple-snd r) 2) "q")))',
        // one unboxed array reached twice in a result is copied once: both references are one object
        "(let ((r (settle (arena-call (lambda () (let ((a (make-array 4 :element-type '(unsigned-byte 32) :initial-element 9))) (make-tuple a a)))))))",
        "  (assert (eq (tuple-fst r) (tuple-snd r)))",
        "  (assert (typep (tuple-fst r) '(simple-array (unsigned-byte 32) (*))))",
        "  (assert (= (aref (tuple-fst r) 3) 9)))",
        "(let ((r (settle (arena-call (lambda () (let ((a (make-array 2 :element-type 'single-float :initial-element 1.5f0))) (list a a)))))))",
        "  (assert (eq (first r) (second r)))",
        "  (assert (typep (first r) '(simple-array single-float (*))))",
        "  (assert (= (aref (first r) 1) 1.5f0)))",
        '(let ((r (settle (arena-call (lambda () (let ((v (vector (copy-seq "hey") (copy-seq "you")))) (make-tuple v v)))))))',
        "  (assert (eq (tuple-fst r) (tuple-snd r)))",
        "  (assert (simple-vector-p (tuple-fst r)))",
        '  (assert (string= (aref (tuple-fst r) 0) "hey"))',
        '  (assert (string= (aref (tuple-fst r) 1) "you")))',
      ],
      arenaFasl,
      "bend.arr-arena",
    );
  });
});
