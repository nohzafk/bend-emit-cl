import { expect, test } from "bun:test";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Node, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { always, bodyLowered, unreadOnSomePath } from "../src/pass/strict.ts";
import { STRICT_OPS } from "../src/pass/strict-ops.ts";
import type { DefIn, StrictCx, StrictOps } from "../src/pass/strict.ts";

// The div form may skip its first argument; ordinary operations read every argument.
const ops: StrictOps = {
  bare: (n) => n.$ === "Var" || n.$ === "Lit",
  shape: (n) => (n.op === "and" || n.op === "or" ? "and" : n.op === "if" ? "pick" : n.op === "delay" ? "delay" : null),
  reads: (n, i) => !(n.$ === "Prim" && n.op === "div" && i === 0),
  field: (c) => c !== "SCon",
};
const u = unitNew();
const v = (hint: string): Var => fresh(u, hint, U32);
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: U32 });
const jump = (to: number, ...args: Node[]): Node => ({ $: "Jump", to, args, ty: U32 });
const lam = (body: Node): Node => ({ $: "Lam", params: [v("x")], body, ty: U32 });
const match = (p: Var, arms: Arm[], num?: string): Node => ({ $: "Match", on: ref(p), arms, ty: U32, ...(num ? { num } : {}) });
const ctor = (c: string, fields: Var[], body: Node): Arm => ({ pat: { k: "ctor", ctor: c, fields }, body });
const row = (value: number, body: Node, fields: Var[] = [], bits = 32): Arm => ({ pat: { k: "lit", value, bits, fields }, body });

const cxOf = (unread: Record<string, boolean[]> = {}, loop?: string[]): StrictCx => ({ ops, unread: (d) => unread[d] ?? [], ...(loop ? { loop } : {}) });
const [p, q, c] = [v("p"), v("q"), v("c")];

test("always: a variable, a call's arguments for the parameters the callee always reads", () => {
  const cx = cxOf({ g: [false, true] });
  expect(always(ref(p), p, cx)).toBe(true);
  expect(always(ref(q), p, cx)).toBe(false);
  expect(always(lit(1), p, cx)).toBe(false);
  expect(always(call("g", ref(p), lit(0)), p, cx)).toBe(true);
  expect(always(call("g", lit(0), ref(p)), p, cx)).toBe(false);
  expect(always(call("g", lit(0), prim("add", ref(p), lit(1))), p, cx)).toBe(false);
  expect(always({ $: "Make", ctor: "Pair", args: [lit(0), ref(p)], ty: U32 }, p, cx)).toBe(true);
  expect(always({ $: "Apply", f: ref(q), args: [ref(p)], ty: U32 }, p, cx)).toBe(true);
});

test("always: and, or read their first argument; if its test, or both arms; a function value and a delay nothing", () => {
  const cx = cxOf();
  expect(always(prim("and", ref(p), ref(q)), p, cx)).toBe(true);
  expect(always(prim("or", ref(q), ref(p)), p, cx)).toBe(false);
  expect(always(prim("if", ref(p), lit(0), lit(1)), p, cx)).toBe(true);
  expect(always(prim("if", ref(c), ref(p), lit(1)), p, cx)).toBe(false);
  expect(always(prim("if", ref(c), ref(p), prim("add", ref(p), lit(1))), p, cx)).toBe(true);
  expect(always(lam(ref(p)), p, cx)).toBe(false);
  expect(always(prim("delay", ref(p)), p, cx)).toBe(false);
});

test("always: a match reads what it is on, also with one arm that reads no field; else every arm must read", () => {
  const cx = cxOf();
  const [h, t, x] = [v("h"), v("t"), v("x")];
  expect(always(match(p, [ctor("Unit", [], lit(0))]), p, cx)).toBe(true);
  expect(always(match(c, [ctor("Nil", [], ref(p)), ctor("Cons", [h, t], prim("add", ref(p), lit(1)))]), p, cx)).toBe(true);
  expect(always(match(c, [ctor("Nil", [], lit(0)), ctor("Cons", [h, t], ref(p))]), p, cx)).toBe(false);
  // A pattern binding is not a read; reading a field does not read unrelated p.
  expect(always(match(c, [ctor("Cons", [h, t], lit(0))]), h, cx)).toBe(false);
  expect(always(match(c, [ctor("Cons", [h, t], ref(h))]), p, cx)).toBe(false);
  expect(always({ $: "Let", v: x, val: ref(p), body: lit(0), ty: U32 }, p, cx)).toBe(true);
  expect(always({ $: "Let", v: x, val: lit(0), body: ref(p), ty: U32 }, p, cx)).toBe(true);
});

test("always: an operation reads an argument it binds first, and a variable only where its form always does", () => {
  const cx = cxOf();
  expect(always(prim("div", ref(p), ref(q)), q, cx)).toBe(true);
  expect(always(prim("div", ref(p), ref(q)), p, cx)).toBe(false);
  expect(always(prim("div", prim("add", ref(p), lit(1)), ref(q)), p, cx)).toBe(true);
});

test("always: jump arguments count only for parameters the target arm always reads", () => {
  const [n, acc] = [v("n"), v("acc")];
  const loop = ["go", "other"];
  const next = prim("add", ref(acc), lit(1));
  const may = cxOf({ go: [false, true], other: [false, true] }, loop);
  expect(always(jump(0, ref(n), next), acc, may)).toBe(false);
  expect(always(jump(0, ref(n), prim("add", ref(acc), ref(p))), p, may)).toBe(false);
  expect(always(jump(0, prim("add", ref(n), ref(p)), ref(acc)), p, may)).toBe(true);
  expect(always(jump(0, ref(n), ref(acc)), acc, may)).toBe(false);
  expect(always(jump(1, ref(n), next), acc, may)).toBe(false);
  const value = cxOf({ go: [false, true] }, loop);
  expect(always(jump(0, ref(n), next), acc, value)).toBe(false);
});

function defs(more: (f: DefIn) => DefIn[]): DefIn[] {
  const [a, b] = [v("a"), v("b")];
  const f: DefIn = { id: "f", params: [a, b], body: prim("if", ref(a), ref(b), lit(0)), loop: [] };
  return [f, ...more(f)];
}
const def = (id: string, params: Var[], body: Node, rest: Partial<DefIn> = {}): DefIn => ({ id, params, body, loop: [], ...rest });

test("unreadOnSomePath: a callee may leave a parameter unread while its caller demands another", () => {
  const x = v("x");
  const unread = unreadOnSomePath(
    defs(() => [def("g", [x], call("f", ref(x), prim("add", ref(x), lit(1))))]),
    ops,
    10,
  );
  expect(unread.get("f")).toEqual([false, true]);
  expect(unread.get("g")).toEqual([false]);
});

test("unreadOnSomePath: unread demand propagates through call arguments", () => {
  const [x, y, z] = [v("x"), v("y"), v("z")];
  const all = defs(() => [def("h", [x, y], call("f", ref(x), ref(y))), def("k", [z], call("h", ref(z), prim("slow", ref(z))))]);
  const r = unreadOnSomePath(all, ops, 10);
  expect(r.get("h")).toEqual([false, true]);
});

test("unreadOnSomePath: an accumulator may go unread on the exit path", () => {
  const [n, acc, x] = [v("n"), v("acc"), v("x")];
  const go = def("go", [n, acc], match(n, [row(0, lit(0)), row(1, jump(0, prim("sub", ref(n), lit(1)), prim("add", ref(acc), lit(1))))], "U32"), { loop: ["go"] });
  const r = unreadOnSomePath([go, def("start", [x], call("go", ref(x), prim("slow", ref(x))))], ops, 10);
  expect(r.get("go")).toEqual([false, true]);
  const alone = unreadOnSomePath([go], ops, 10);
  expect(alone.get("go")).toEqual([false, true]);
});

test("unreadOnSomePath: a callee can leave a recursive call argument unread", () => {
  const [x, n, pn] = [v("x"), v("n"), v("pn")];
  const inner = call("again", ref(pn));
  const again = def("again", [n], match(n, [row(0, lit(0)), row(1, call("discard", inner), [pn])], "Nat"));
  const r = unreadOnSomePath([def("discard", [x], lit(7)), again], ops, 10);
  expect(r.get("discard")).toEqual([true]);
});

test("unreadOnSomePath: a jump does not demand an argument for an unread parameter", () => {
  const [n, k, acc, x] = [v("n"), v("k"), v("acc"), v("x")];
  const go = def("go", [n, k, acc], match(n, [row(0, ref(k)), row(1, jump(0, prim("sub", ref(n), lit(1)), lit(0), prim("add", ref(acc), ref(k))))], "U32"), { loop: ["go"] });
  const r = unreadOnSomePath([go, def("start", [x], call("go", ref(x), prim("slow", ref(x)), prim("slow", ref(x))))], ops, 10);
  expect(r.get("go")).toEqual([false, true, true]);
});

test("bodyLowered: a def that only signals is lowered as an arm of a def of its loop that does not", () => {
  const stub = (d: string): boolean => d.startsWith("stub");
  expect(bodyLowered(stub, "f", [])).toBe(true);
  expect(bodyLowered(stub, "stub", [])).toBe(false);
  expect(bodyLowered(stub, "stub", ["stub", "peer"])).toBe(true);
  expect(bodyLowered(stub, "peer", ["stub", "peer"])).toBe(true);
  // a loop of signals only: nobody lowers an arm
  expect(bodyLowered(stub, "stub", ["stub"])).toBe(false);
  expect(bodyLowered(stub, "stub1", ["stub1", "stub2"])).toBe(false);
});

test("STRICT_OPS: F32.read reads its string, whatever its entry in the printer's tables", () => {
  const read = prim("f32_read", ref(p)) as Extract<Node, { $: "Prim" }>;
  expect(STRICT_OPS.reads(read, 0)).toBe(true);
});
