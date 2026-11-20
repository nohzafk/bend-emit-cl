import { expect, test } from "bun:test";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Node, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { decide, size } from "../src/pass/inline.ts";
import type { InlineIn, Limits } from "../src/pass/inline.ts";

const u = unitNew();
const v = (hint: string): Var => fresh(u, hint, U32);
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: U32 });
const [p, q] = [v("p"), v("q")];
// a body of weight n: n operations in a row
const ops = (n: number): Node => (n === 0 ? ref(p) : prim("add", ops(n - 1), lit(1)));
const def = (id: string, body: Node, rest: Partial<InlineIn> = {}): InlineIn => ({ id, body, loop: [], refs: 2, forward: false, ...rest });
const limits: Limits = { size: 4, exp: 8, caller: 20, huge: 30 };

test("size: operations, calls and arms weigh; variables, constants, bindings and names do not", () => {
  expect(size(ref(p))).toBe(0);
  expect(size(lit(3))).toBe(0);
  expect(size(prim("add", ref(p), lit(1)))).toBe(1);
  expect(size({ $: "Make", ctor: "Pair", args: [ref(p), ref(q)], ty: U32 })).toBe(1);
  expect(size(call("f", prim("add", ref(p), lit(1))))).toBe(3);
  expect(size({ $: "Let", v: q, val: prim("add", ref(p), lit(1)), body: ref(q), ty: U32 })).toBe(1);
  expect(size({ $: "Lam", params: [q], body: prim("add", ref(q), lit(1)), ty: U32 })).toBe(2);
  // Both arms are bare: the match weighs one, plus one for h. The unread tail costs nothing.
  const [h, tl] = [v("h"), v("tl")];
  const match: Extract<Node, { $: "Match" }> = {
    $: "Match",
    on: ref(p),
    arms: [{ pat: { k: "ctor", ctor: "Nil", fields: [] }, body: lit(0) }, { pat: { k: "ctor", ctor: "Cons", fields: [h, tl] }, body: ref(h) }],
    ty: U32,
  };
  expect(size(match)).toBe(2);
  // Two non-bare arms, two operations, one read field.
  expect(size({ ...match, arms: [{ ...match.arms[0]!, body: prim("add", ref(p), lit(1)) }, { ...match.arms[1]!, body: prim("add", ref(h), lit(1)) }] })).toBe(5);
  const row = (value: number): { pat: { k: "lit"; value: number }; body: Node } => ({ pat: { k: "lit", value }, body: lit(value * 7) });
  expect(size({ $: "Match", on: ref(p), arms: [row(0), row(1), row(2), row(3)], ty: U32 })).toBe(1);
});

test("decide: a small body is inline; one over the limit, a loop's def and a def referred to from before it are not", () => {
  const r = decide([def("small", ops(4)), def("big", ops(5)), def("loop", ops(1), { loop: ["loop"] }), def("fwd", ops(1), { forward: true })], false, limits);
  expect([...r.inline]).toEqual(["small"]);
  expect(r.size.get("big")).toBe(5);
});

test("decide: the inline defs a body calls count with it, once for each call", () => {
  // leaf weighs 3; one call of it: 2 + 3; two calls and an operation: 1 + 2 * (2 + 3) = 11 > 8
  const r = decide([def("leaf", ops(3)), def("one", call("leaf", ref(p))), def("two", prim("add", call("leaf", ref(p)), call("leaf", ref(q)))), def("far", call("big", ref(p))), def("big", ops(9))], false, limits);
  expect(r.exp.get("one")).toBe(5);
  expect(r.inline.has("one")).toBe(true);
  expect(r.size.get("two")).toBe(5);
  expect(r.exp.get("two")).toBe(11);
  expect(r.inline.has("two")).toBe(false);
  // a callee that is not inline adds nothing
  expect(r.exp.get("far")).toBe(2);
});

test("decide: a loop's expansion is the whole loop's", () => {
  const r = decide([def("leaf", ops(3)), def("a", call("leaf", ref(p)), { loop: ["a", "b"] }), def("b", ops(2), { loop: ["a", "b"] })], false, limits);
  expect(r.exp.get("a")).toBe(2 + 3 + 2);
  expect(r.exp.get("b")).toBe(2 + 3 + 2);
});

test("decide: in a unit of very many defs a def referred to once is held back, unless its caller is inline in several places", () => {
  const defs = [
    def("node", ops(1), { refs: 1, caller: "table" }),
    def("table", call("node", ref(p)), { refs: 1, caller: "top" }),
    def("helper", ops(1), { refs: 1, caller: "wrap" }),
    def("inner", ops(1), { refs: 1, caller: "helper" }),
    def("wrap", call("helper", ref(p)), { refs: 3 }),
    def("top", call("table", ref(p)), { refs: 0 }),
  ];
  const many = decide(defs, true, limits);
  // wrap is inline and referred to three times: helper is expanded in three places, so it is not held back
  expect(many.single.has("helper")).toBe(false);
  expect(many.inline.has("helper")).toBe(true);
  // a table's node under a table that is itself referred to once stays out of line, and so does what only it calls
  expect(many.single.has("node")).toBe(true);
  expect(many.single.has("table")).toBe(true);
  expect(many.inline.has("node")).toBe(false);
  // inner's caller is helper, which is expanded in several places with its own caller: so is inner
  expect(many.single.has("inner")).toBe(false);
  // a unit of few defs holds nothing back
  const few = decide(defs, false, limits);
  expect(few.single.size).toBe(0);
  expect(few.inline.has("node")).toBe(true);
});
