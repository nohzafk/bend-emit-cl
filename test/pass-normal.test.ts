import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { normal } from "../src/pass/normal.ts";
import type { StrictOps } from "../src/pass/strict.ts";

// slow is not cheap; every other operation and constructor is, and takes one step.
const ops: StrictOps = {
  bare: (n) => n.$ === "Var" || n.$ === "Lit",
  shape: () => null,
  reads: () => true,
  steps: (n) => (n.$ === "Prim" && n.op === "slow" ? "it is slow" : 1),
  extern: () => null,
  test: () => true,
  field: () => true,
};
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

test("normal: a Match on a Make of variables and constants is the arm of its constructor", () => {
  const { p, q, a, b, c, t, s, v, run } = world();
  // match X{p, 1}: X{a, b} -> a + b; Y -> 0
  expect(run(match(make("X", ref(p), lit(1)), [arm("X", [a, b], prim("+", ref(a), ref(b))), arm("Y", [], lit(0))]))).toBe("(prim + p#0 1)");
  // the arm binds the constructor's fields 2 and 0
  expect(run(match(make("Z", ref(p), lit(1), ref(q)), [arm("Z", [a, c], prim("+", ref(a), ref(c)), [2, 0])]))).toBe("(prim + q#1 p#0)");
  // no arm of that constructor: the default arm
  expect(run(match(make("Y", ref(p), lit(1)), [arm("X", [a, b], ref(a)), other(lit(7))]))).toBe("7");
  // a variable a Let binds to such a Make; the Let goes when nothing else reads it and it reads no parameter
  const [k, l] = [v("k"), v("l")];
  expect(run(lets(t, make("X", ref(k), ref(l)), match(ref(t), [arm("X", [a, b], prim("+", ref(a), ref(b)))])))).toBe("(prim + k#7 l#8)");
  expect(run(lets(t, make("X", ref(p), ref(q)), match(ref(t), [arm("X", [a, b], prim("+", ref(a), ref(b)))])))).toBe("(let (t#5 (adt T)) (make X p#0 q#1) (prim + p#0 q#1))");
  expect(run(lets(t, make("X", ref(p), ref(q)), prim("pair", ref(t), match(ref(t), [arm("X", [a, b], ref(b))]))))).toBe("(let (t#5 (adt T)) (make X p#0 q#1) (prim pair t#5 q#1))");
  // the arm reads the matched value: the variable; of a Make, the Make under the value's name
  expect(run(lets(t, make("X", ref(p), ref(q)), match(ref(t), [arm("X", [a, b], prim("pair", ref(s), ref(a)))], s)))).toBe("(let (t#5 (adt T)) (make X p#0 q#1) (prim pair t#5 p#0))");
  expect(run(match(make("X", ref(p), ref(q)), [arm("X", [a, b], prim("pair", ref(s), ref(a)))], s))).toBe("(let (#6 (adt T)) (make X p#0 q#1) (prim pair #6 p#0))");
});

test("normal: what is no known constructor stays", () => {
  const { p, q, a, b, t, run } = world();
  const same = (n: Node) => expect(run(n)).toBe(nodeShow(n));
  // an argument that is computed: taking the arm would compute it where the field is read
  same(match(make("X", prim("+", ref(p), lit(1)), ref(q)), [arm("X", [a, b], prim("+", ref(a), ref(a)))]));
  same(lets(t, make("X", prim("slow", ref(p)), ref(q)), match(ref(t), [arm("X", [a, b], ref(b))])));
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

test("normal: a Let nothing reads goes when its value is cheap, total and reads no parameter", () => {
  const { p, a, b, c, t, run } = world();
  const in_ = (n: Node) => match(ref(t), [arm("X", [a, b], n)]);
  expect(run(in_(lets(c, prim("+", ref(a), lit(1)), ref(b))))).toBe(nodeShow(in_(ref(b))));
  expect(run(in_(lets(c, make("X", ref(a), ref(b)), ref(b))))).toBe(nodeShow(in_(ref(b))));
  // not cheap; a call; a read of a parameter; a Fail
  for (const val of [prim("slow", ref(a)), { $: "Call", def: "f", args: [], ty: U32 } as Node, prim("+", ref(p), lit(1)), { $: "Fail", ty: U32 } as Node]) {
    const n = in_(lets(c, val, ref(b)));
    expect(run(n)).toBe(nodeShow(n));
  }
  // read: it stays
  const n = in_(lets(c, prim("+", ref(a), lit(1)), ref(c)));
  expect(run(n)).toBe(nodeShow(n));
});
