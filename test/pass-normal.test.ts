import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { normal } from "../src/pass/normal.ts";

// Y makes no product (a field read may not give back the argument); X and Z do.
const ops = (c: string): boolean => c !== "Y";
const t2 = (v: (hint: string, ty?: Ty) => Var): Var => v("u", T);
const T: Ty = { k: "adt", id: "T", args: [] };
// X{a, b}, Y{a, b} and Z{a, b, c} of one type
function unit(): Unit {
  const u = unitNew();
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.types.set("T", { id: "T", module: "m", kind: "data", params: 0, ctors: ["X", "Y", "Z"] });
  for (const k of ["X", "Y"]) u.ctors.set(k, { id: k, type: "T", rep: "struct", fields: [{ name: "a", ty: U32 }, { name: "b", ty: U32 }] });
  u.ctors.set("Z", { id: "Z", type: "T", rep: "struct", fields: ["a", "b", "c"].map((name) => ({ name, ty: U32 })) });
  return u;
}
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const make = (ctor: string, ...args: Node[]): Node => ({ $: "Make", ctor, args, ty: T });
const lets = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const arm = (ctor: string, fields: Var[], body: Node, at?: number[]): Arm => ({ pat: { k: "ctor", ctor, fields, ...(at ? { at } : {}) }, body });
const other = (body: Node): Arm => ({ pat: { k: "default" }, body });
const match = (on: Node, arms: Arm[], self?: Var): Node => ({ $: "Match", on, arms, ty: arms[0]!.body.ty, ...(self ? { self } : {}) });

function world() {
  const u = unit();
  const v = (hint: string, ty: Ty = U32): Var => fresh(u, hint, ty);
  const [p, q, a, b, c, t, s] = [v("p"), v("q"), v("a"), v("b"), v("c"), v("t", T), v("", T)];
  const run = (body: Node): string => {
    const out = normal(u, [p, q], body, ops);
    expect(normal(u, [p, q], out, ops)).toBe(out);
    return nodeShow(out);
  };
  return { u, v, p, q, a, b, c, t, s, run };
}

test("normal: a Match on a Make whose arguments are at hand is the first arm that takes its constructor", () => {
  const { p, a, b, c, t, s, v, run } = world();
  const [k, l] = [v("k"), v("l")];
  const in_ = (n: Node) => match(ref(t), [arm("X", [k, l], n)]);
  const out = (text: string) => nodeShow(in_(lit(0))).replace(" 0))", ` ${text}))`);
  // match X{k, l}: X{a, b} -> a + b; Y -> 0
  expect(run(in_(match(make("X", ref(k), ref(l)), [arm("X", [a, b], prim("+", ref(a), ref(b))), arm("Y", [], lit(0))])))).toBe(out("(prim + k#7 l#8)"));
  // the arm binds the constructor's fields 2 and 0
  expect(run(in_(match(make("Z", ref(k), lit(1), ref(l)), [arm("Z", [a, c], prim("+", ref(a), ref(c)), [2, 0])])))).toBe(out("(prim + l#8 k#7)"));
  // a constant keeps the field's name
  expect(run(in_(match(make("X", ref(k), lit(1)), [arm("X", [a, b], prim("+", ref(a), ref(b)))])))).toBe(out("(let (b#3 u32) 1 (prim + k#7 b#3))"));
  // no arm of that constructor: the default arm; a default arm before the constructor's: that one
  expect(run(in_(match(make("Z", ref(k), lit(1), ref(l)), [arm("X", [a, b], ref(a)), other(lit(7))])))).toBe(out("7"));
  expect(run(in_(match(make("X", ref(k), lit(1)), [other(lit(7)), arm("X", [a, b], ref(a))])))).toBe(out("7"));
  // a scrutinee that is a known constructor only once its own Let is gone: one walk does both
  expect(run(in_(match(make("X", lets(c, lit(0), ref(k)), ref(l)), [arm("X", [a, b], prim("+", ref(a), ref(b)))])))).toBe(out("(prim + k#7 l#8)"));
  // a variable a Let binds to such a Make; the Let goes when nothing else reads it
  expect(run(in_(lets(t2(v), make("X", ref(k), ref(l)), lit(0))))).toBe(out("0"));
  const r = v("r", T);
  expect(run(in_(lets(r, make("X", ref(k), ref(l)), match(ref(r), [arm("X", [a, b], prim("+", ref(a), ref(b)))]))))).toBe(out("(prim + k#7 l#8)"));
  expect(run(in_(lets(r, make("X", ref(k), ref(l)), prim("pair", ref(r), match(ref(r), [arm("X", [a, b], ref(b))])))))).toBe(out("(let (r#10 (adt T)) (make X k#7 l#8) (prim pair r#10 l#8))"));
  // the arm reads the matched value: the variable; of a Make, the Make under the value's name
  expect(run(in_(lets(r, make("X", ref(k), ref(l)), match(ref(r), [arm("X", [a, b], prim("pair", ref(s), ref(a)))], s))))).toBe(out("(let (r#10 (adt T)) (make X k#7 l#8) (prim pair r#10 k#7))"));
  expect(run(in_(match(make("X", ref(k), ref(l)), [arm("X", [a, b], prim("pair", ref(s), ref(a)))], s)))).toBe(out("(let (#6 (adt T)) (make X k#7 l#8) (prim pair #6 k#7))"));
  void p;
});

test("normal: what is no known constructor stays", () => {
  const { p, q, a, b, t, v, run } = world();
  const same = (n: Node) => expect(run(n)).toBe(nodeShow(n));
  const [k, l] = [v("k"), v("l")];
  const in_ = (n: Node) => match(ref(t), [arm("X", [k, l], n)]);
  // an argument that is computed: taking the arm would compute it where the field is read, or not at all
  same(in_(match(make("X", prim("+", ref(k), lit(1)), ref(l)), [arm("X", [a, b], prim("+", ref(a), ref(a)))])));
  // an argument that is a parameter: the Make evaluates it, and the field is its value where the parameter may be a thunk
  same(match(make("X", ref(p), ref(q)), [arm("X", [a, b], lit(7))]));
  const r = v("r", T);
  same(lets(r, make("X", ref(p), ref(q)), match(ref(r), [arm("X", [a, b], prim("+", ref(a), ref(b)))])));
  // a constructor that makes no product: as the scrutinee, and under a Let
  same(in_(match(make("Y", ref(k), ref(l)), [arm("Y", [a, b], ref(a))])));
  same(in_(lets(r, make("Y", ref(k), ref(l)), match(ref(r), [arm("Y", [a, b], ref(a))]))));
  // what would be left is just a parameter that may hold a thunk
  same(in_(prim("div", match(make("X", ref(k), ref(l)), [arm("X", [a, b], ref(p))]), lit(0))));
  same(in_(prim("div", lets(r, make("X", ref(k), ref(l)), ref(p)), lit(0))));
  same(in_(prim("div", lets(a, ref(k), ref(p)), lit(0))));
  // an alias of another type: the read keeps its own
  const anyV = v("w", { k: "any" });
  same(in_(lets(anyV, ref(k), prim("+", ref(anyV), lit(1)))));
  // a Make with fewer arguments than its constructor has fields
  same(in_(match(make("Z", ref(k), ref(l)), [arm("Z", [a, b], ref(a))])));
  // a Match on a parameter; a Match on a number
  same(match(ref(p), [arm("X", [a, b], ref(a)), other(lit(0))]));
  same({ $: "Match", on: ref(p), num: "U32", arms: [{ pat: { k: "lit", value: 0, bits: 32 }, body: lit(1) }, other(lit(2))], ty: U32 });
});

test("normal: a Let to a variable is its body over the variable, unless that is a parameter", () => {
  const { p, a, b, c, t, v, run } = world();
  const x = v("x");
  // X{a, b} = t; c = a; c + c
  expect(run(match(ref(t), [arm("X", [a, b], lets(c, ref(a), prim("+", ref(c), ref(c))))]))).toBe("(match t#5 ((X (a#2 u32) (b#3 u32)) (prim + a#2 a#2)))");
  // c = p: where the source reads p
  expect(run(lets(c, ref(p), prim("+", ref(c), ref(c))))).toBe("(let (c#4 u32) p#0 (prim + c#4 c#4))");
  expect(run(lets(c, ref(p), lit(0)))).toBe("(let (c#4 u32) p#0 0)");
  // a chain: x = a; c = x
  expect(run(match(ref(t), [arm("X", [a, b], lets(x, ref(a), lets(c, ref(x), ref(c))))]))).toBe("(match t#5 ((X (a#2 u32) (b#3 u32)) a#2))");
});

test("normal: a Let nothing reads goes when its value is at hand, a function value, or a total Make of such", () => {
  const { p, a, b, c, t, v, run } = world();
  const in_ = (n: Node) => match(ref(t), [arm("X", [a, b], n)]);
  for (const val of [lit(1), make("X", ref(a), make("X", ref(b), lit(1))), { $: "Lam", params: [v("x")], body: prim("slow", ref(p)), ty: U32 } as Node]) {
    expect(run(in_(lets(c, val, ref(b))))).toBe(nodeShow(in_(ref(b))));
  }
  // an operation; a call; a read of a parameter; a Fail; a Make of no product; a Make of something computed
  for (const val of [prim("+", ref(a), lit(1)), { $: "Call", def: "f", args: [], ty: U32 } as Node, make("X", ref(p), lit(1)), { $: "Fail", ty: U32 } as Node, make("Y", ref(a), ref(b)), make("X", prim("+", ref(a), lit(1)), ref(b))]) {
    const n = in_(lets(c, val, ref(b)));
    expect(run(n)).toBe(nodeShow(n));
  }
  // read: it stays
  const n = in_(lets(c, make("X", ref(a), ref(b)), ref(c)));
  expect(run(n)).toBe(nodeShow(n));
});
