import { expect, test } from "bun:test";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { DefId, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { size } from "../src/pass/inline.ts";
import { applied, SINK, sinkable, sinkCalls } from "../src/pass/sink.ts";
import type { SinkIn, SinkOps } from "../src/pass/sink.ts";

const ops: SinkOps = { pick: () => false, constant: (n) => n.$ === "Lit", size };
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const add = (...args: Node[]): Node => ({ $: "Prim", op: "+", args, ty: U32 });
const jump = (to: number, ...args: Node[]): Node => ({ $: "Jump", to, args, ty: U32 });
const match = (on: Var, zero: Node, other: Node): Extract<Node, { $: "Match" }> => ({
  $: "Match", on: ref(on), ty: zero.ty,
  arms: [{ pat: { k: "lit", value: 0 }, body: zero }, { pat: { k: "default" }, body: other }],
});
const letIn = (v: Var, val: Node, body: Node): Extract<Node, { $: "Let" }> => ({ $: "Let", v, val, body, ty: body.ty });
const def = (id: DefId, params: Var[], body: Node, loop: DefId[] = []): SinkIn => ({ id, params, body, loop });
const call = (d: DefId, ...args: Node[]): Node => ({ $: "Call", def: d, args, ty: U32 });
const computed = add(lit(1), lit(2));

function choice(u: Unit) {
  const selector = fresh(u, "selector", U32);
  const pending = fresh(u, "pending", U32);
  return { selector, pending, helper: def("choice", [selector, pending], match(selector, lit(0), ref(pending))) };
}

function rewrite(u: Unit, body: Node, ...helpers: [SinkIn, boolean[]][]) {
  const defs = new Map(helpers.map(([d]) => [d.id, d]));
  const lazy = new Map(helpers.map(([d, mask]) => [d.id, mask]));
  return sinkCalls(u, def("entry", [], body), defs, (id) => lazy.get(id) ?? [], ops);
}

test("sink: substitute a variable by name and put the computed lazy argument only in its arm", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const { helper } = choice(u);
  expect(rewrite(u, call(helper.id, ref(x), computed), [helper, [false, true]]))
    .toEqual({ body: match(x, lit(0), computed), took: [helper.id] });
});

test("sink: duplicate a constant at each read while sinking a computed lazy argument", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const k = fresh(u, "k", U32);
  const p = fresh(u, "p", U32);
  const helper = def("choice", [x, k, p], match(x, ref(k), add(ref(k), ref(k), ref(p))));
  const constant = lit(7);
  expect(rewrite(u, call(helper.id, ref(x), constant, computed), [helper, [false, false, true]])?.body)
    .toEqual(match(x, constant, add(constant, constant, computed)));
});

test("sink: a call needs a computed lazy argument, not a variable, constant or only a computed strict argument", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const { helper } = choice(u);
  for (const arg of [ref(x), lit(7)]) {
    expect(rewrite(u, call(helper.id, computed, arg), [helper, [false, true]])).toBeNull();
  }
});

test("sink: a computed argument read twice on one path leaves the call in place", () => {
  const u = unitNew();
  const { selector, pending, helper } = choice(u);
  const twice = { ...helper, body: match(selector, lit(0), add(ref(pending), ref(pending))) };
  expect(rewrite(u, call(twice.id, lit(1), computed), [twice, [false, true]])).toBeNull();
});

test("sink: a read in a function value leaves the call in place", () => {
  const u = unitNew();
  const { selector, pending, helper } = choice(u);
  const ty: Ty = { k: "fn", params: [U32], ret: U32 };
  const lam = (body: Node): Node => ({ $: "Lam", params: [fresh(u, "x", U32)], body, ty });
  const closure = { ...helper, body: match(selector, lam(lit(0)), lam(ref(pending))) };
  expect(rewrite(u, { ...call(closure.id, lit(1), computed), ty }, [closure, [false, true]])).toBeNull();
});

test("sink: bind computed strict arguments ahead of the body in argument order", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const b = fresh(u, "b", U32);
  const p = fresh(u, "pending", U32);
  const helper = def("choice", [a, b, p], match(a, ref(b), add(ref(b), ref(p))));
  const first = add(lit(10), lit(11));
  const second = add(lit(20), lit(21));
  const body = rewrite(u, call(helper.id, first, second, computed), [helper, [false, false, true]])?.body;
  if (body?.$ !== "Let" || body.body.$ !== "Let") throw new Error("expected two bindings before the Match");
  const outer = body.v;
  const inner = body.body.v;
  expect(body).toEqual(letIn(outer, first, letIn(inner, second, match(outer, ref(inner), add(ref(inner), computed)))));
});

test("sink: a strict argument that calls the def being rewritten is bound ahead of the body like any other", () => {
  const u = unitNew();
  const { helper } = choice(u);
  const self = add(call("entry"), lit(1));
  const body = rewrite(u, call(helper.id, self, computed), [helper, [false, true]])?.body;
  if (body?.$ !== "Let") throw new Error("expected the self call bound before the Match");
  expect(body).toEqual(letIn(body.v, self, match(body.v, lit(0), computed)));
});

test("sink: the seventeenth call stays even when all sixteen earlier calls were of the same def", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const { helper } = choice(u);
  const original = call(helper.id, ref(x), computed);
  const replaced = match(x, lit(0), computed);
  expect(SINK.most).toBe(16);
  expect(rewrite(u, add(...Array.from({ length: 17 }, () => original)), [helper, [false, true]]))
    .toEqual({ body: add(...Array.from({ length: 16 }, () => replaced), original), took: [helper.id] });
});

test("sinkable: a body at the size limit can be sunk; a heavier body stays", () => {
  const u = unitNew();
  const { selector, pending, helper } = choice(u);
  // One operation per wrapping and one for Match's one nontrivial arm.
  const wrap = (n: number) => Array.from({ length: n }).reduce<Node>((body) => add(body, lit(1)), ref(pending));
  const at = { ...helper, body: match(selector, lit(0), wrap(SINK.size - 1)) };
  const over = { ...helper, body: match(selector, lit(0), wrap(SINK.size)) };
  expect(size(at.body)).toBe(SINK.size);
  expect(size(over.body)).toBe(SINK.size + 1);
  expect(sinkable(at, ops)).toBe(true);
  expect(rewrite(u, call(at.id, lit(1), computed), [at, [false, true]])).not.toBeNull();
  expect(sinkable(over, ops)).toBe(false);
  expect(rewrite(u, call(over.id, lit(1), computed), [over, [false, true]])).toBeNull();
});

test("sinkable: a def belonging to a loop stays even if its body has no Jump", () => {
  const u = unitNew();
  const { helper } = choice(u);
  const loop = { ...helper, loop: [helper.id] };
  expect(sinkable(loop, ops)).toBe(false);
  expect(rewrite(u, call(loop.id, lit(1), computed), [loop, [false, true]])).toBeNull();
});

test("sinkable: a nested Jump prevents sinking", () => {
  const u = unitNew();
  const { selector, pending, helper } = choice(u);
  const jumping = { ...helper, body: match(selector, jump(0), ref(pending)) };
  expect(sinkable(jumping, ops)).toBe(false);
  expect(rewrite(u, call(jumping.id, lit(1), computed), [jumping, [false, true]])).toBeNull();
});

test("sinkable: a nested call of the callee itself prevents sinking", () => {
  const u = unitNew();
  const { selector, pending, helper } = choice(u);
  const recursive = { ...helper, body: match(selector, lit(0), call(helper.id, lit(0), ref(pending))) };
  expect(sinkable(recursive, ops)).toBe(false);
  expect(rewrite(u, call(recursive.id, lit(1), computed), [recursive, [false, true]])).toBeNull();
});

test("sink: took lists each callee once in encounter order", () => {
  const u = unitNew();
  const { helper } = choice(u);
  const second = { ...choice(u).helper, id: "another" };
  const calls = [helper, second, helper].map((d) => call(d.id, lit(1), computed));
  expect(rewrite(u, add(...calls), [second, [false, true]], [helper, [false, true]])?.took)
    .toEqual([helper.id, second.id]);
});

test("sink: no replacement returns null", () => {
  expect(rewrite(unitNew(), computed)).toBeNull();
});

test("sink: each use clones the callee's binders and leaves its own body unchanged", () => {
  const u = unitNew();
  const t = fresh(u, "tmp", U32);
  const { selector, pending, helper } = choice(u);
  const bound = { ...helper, body: letIn(t, ref(selector), match(t, lit(0), ref(pending))) };
  const x = fresh(u, "x", U32);
  const original = call(bound.id, ref(x), computed);
  const body = rewrite(u, add(original, original), [bound, [false, true]])?.body;
  if (body?.$ !== "Prim") throw new Error("expected the enclosing sum");
  const [left, right] = body.args;
  if (left?.$ !== "Let" || right?.$ !== "Let") throw new Error("expected both calls to be replaced");
  expect(new Set([left.v.id, right.v.id, t.id]).size).toBe(3);
  expect(left).toEqual(letIn(left.v, ref(x), match(left.v, lit(0), computed)));
  expect(right).toEqual(letIn(right.v, ref(x), match(right.v, lit(0), computed)));
  expect(bound.body).toEqual(letIn(t, ref(selector), match(t, lit(0), ref(pending))));
});

test("sink: a body whose type is not the call's, or an argument whose type is not the parameter's, leaves the call in place", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const { helper } = choice(u);
  const other: Ty = { k: "bool" };
  // the def says U32 and its body is typed Bool: what is around the call reads U32
  const odd = def("odd", [...helper.params], { ...helper.body, ty: other });
  expect(rewrite(u, call(odd.id, ref(x), computed), [odd, [false, true]])).toBeNull();
  // the argument is typed Bool and the parameter U32
  expect(rewrite(u, call(helper.id, ref(x), { ...computed, ty: other }), [helper, [false, true]])).toBeNull();
});

test("sink: a constant the body matches on and reads in an arm is bound once, and the arm reads the binding", () => {
  const u = unitNew();
  const [k, p] = [fresh(u, "k", U32), fresh(u, "p", U32)];
  const helper = def("on_k", [k, p], match(k, ref(p), add(ref(k), lit(1))));
  const got = rewrite(u, call(helper.id, lit(7), computed), [helper, [false, true]])?.body;
  expect(got?.$).toBe("Let");
  const bound = (got as Extract<Node, { $: "Let" }>).v;
  expect(got).toEqual(letIn(bound, lit(7), match(bound, computed, add(ref(bound), lit(1)))));
});

test("applied: a function value called where it is written is its body, the arguments bound first and in order", () => {
  const u = unitNew();
  const [a, b, f] = [fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "f", U32)];
  const lam: Node = { $: "Lam", params: [a, b], body: add(ref(a), ref(b)), ty: U32 };
  const [one, two] = [add(lit(1), lit(1)), add(lit(2), lit(2))];
  expect(applied({ $: "Apply", f: lam, args: [one, two], ty: U32 })).toEqual(letIn(a, one, letIn(b, two, add(ref(a), ref(b)))));
  // a function value that is a variable, and one given fewer arguments than it takes, stay calls
  const held: Node = { $: "Apply", f: ref(f), args: [one], ty: U32 };
  expect(applied(held)).toBe(held);
  const short: Node = { $: "Apply", f: lam, args: [one], ty: U32 };
  expect(applied(short)).toBe(short);
  // inside other nodes too
  expect(applied(add(lit(3), { $: "Apply", f: lam, args: [one, two], ty: U32 }))).toEqual(add(lit(3), letIn(a, one, letIn(b, two, add(ref(a), ref(b))))));
});

test("sink: a function value the helper calls ends up called where it is written, so its body is there", () => {
  const u = unitNew();
  const [x, sel, f, p] = [fresh(u, "x", U32), fresh(u, "sel", U32), fresh(u, "f", U32), fresh(u, "p", U32)];
  const helper = def("call_it", [sel, f], match(sel, lit(0), { $: "Apply", f: ref(f), args: [lit(5)], ty: U32 }));
  const lam: Node = { $: "Lam", params: [p], body: add(ref(p), ref(x)), ty: U32 };
  expect(rewrite(u, call(helper.id, ref(x), lam), [helper, [false, true]])?.body).toEqual(match(x, lit(0), letIn(p, lit(5), add(ref(p), ref(x)))));
});
