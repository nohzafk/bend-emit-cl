import { defFtypePart, defs, printForm } from "./def-text.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { C } from "../src/context.ts";
import { showDef } from "../src/codegen/print-def.ts";
import { ends, fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { P } from "../src/codegen/templates.ts";
import { DECLARATION_ENDS, tailsCl } from "../src/pass/tails.ts";
import { file_new } from "../src/report.ts";

const previousFile = C.FL;
beforeEach(() => {
  C.FL = file_new({ tlds: {}, ctrs: {}, order: [], hols: 0, tmps: {} });
});
afterEach(() => {
  C.FL = previousFile;
});

const ANY: Ty = { k: "any" };
const FN: Ty = { k: "fn" } as Ty;
const one: Node = { $: "Lit", value: 1, ty: U32 };
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const apply = (f: Var, ...args: Node[]): Node => ({ $: "Apply", f: ref(f), args, ty: U32 });
const the = (t: string, n: Node): Node => ({ $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: ANY }, n], ty: n.ty });
const pick = (c: Node, yes: Node, no: Node): Node => ({ $: "Prim", op: P.if, args: [c, yes, no], ty: yes.ty });
const add = (a: Node, b: Node): Node => ({ $: "Prim", op: P.natAdd, args: [a, b], ty: U32 });
const letIn = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const def = (id: string, params: Var[], ret: Ty, body: Node): Def => ({
  id,
  module: "",
  params: params.map((v) => ({ v })),
  ret,
  body,
  loop: [],
  inline: "no",
  origin: { def: id, file: "t.bend", line: 1, variant: null },
});
const open = (ds: Def[]): string[] => ds.filter((d) => d.anyResult).map((d) => d.id);

test("tails: a def that ends in a call of a function value declares no result, and so does a def that ends in a call of it", () => {
  const u = unitNew();
  const k = fresh(u, "k", FN);
  const x = fresh(u, "x", U32);
  const y = fresh(u, "y", U32);
  const ends_k = def("ends_k", [k, x], U32, pick(ref(x), apply(k, ref(x)), one));
  const ends_it = def("ends_it", [k], U32, letIn(x, one, call("ends_k", U32, ref(k), ref(x))));
  // the call is an argument, and a let's value: neither is where the def ends
  const uses = def("uses", [k], U32, letIn(y, call("ends_k", U32, ref(k), one), add(ref(y), call("ends_it", U32, ref(k)))));
  const plain = def("plain", [x], U32, add(ref(x), one));
  const ds = [ends_k, ends_it, uses, plain];
  tailsCl(ds);
  expect(open(ds)).toEqual(["ends_k", "ends_it"]);
  // nothing is said of the call a def ends in; each other call of such a def says the def's result type
  expect(ends_it.body).toEqual(letIn(x, one, call("ends_k", U32, ref(k), ref(x))));
  expect(uses.body).toEqual(letIn(y, the("bend-u32", call("ends_k", U32, ref(k), one)), add(ref(y), the("bend-u32", call("ends_it", U32, ref(k))))));
  expect(plain.body).toEqual(add(ref(x), one));
  expect(defs(showDef(u, ends_k)).map((d) => printForm(d.ftype))).toEqual(["(function (function bend-u32) *)"]);
  expect(defFtypePart(showDef(u, plain), "$plain", "result")).toBe("(values bend-u32 &optional)");
});

test("tails: a def whose declaration says less matters where the two are on a round of tail calls", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  // wide gives a value of any type; narrow says U32 and ends in a call of wide: one frame, whatever the input
  const leaf = def("leaf", [x], ANY, ref(x));
  const narrow = def("narrow", [x], U32, call("leaf", ANY, ref(x)));
  const off = [leaf, narrow];
  tailsCl(off);
  expect(open(off)).toEqual([]);
  // the same two where wide ends in a call of narrow: a frame for every time round, were narrow to check
  const wide = def("wide", [x], ANY, pick(ref(x), call("narrower", U32, ref(x)), ref(x)));
  const narrower = def("narrower", [x], U32, call("wide", ANY, ref(x)));
  const on = [wide, narrower];
  tailsCl(on);
  expect(open(on).sort()).toEqual(["narrower", "wide"]);
});

test("tails: a type said around the call a function with no declared result ends in is dropped; any other stays", () => {
  const u = unitNew();
  const k = fresh(u, "k", FN);
  const x = fresh(u, "x", U32);
  const a = fresh(u, "a", U32);
  const lam = (body: Node): Node => ({ $: "Lam", params: [a], body, ty: FN });
  const ends_k = def("ends_k", [k, x], U32, the("bend-u32", pick(ref(x), apply(k, ref(x)), one)));
  // a closure declares nothing: the call it ends in is a jump once nothing is said around it
  const makes = def("makes", [k], FN, lam(the("bend-u32", call("ends_k", U32, ref(k), ref(a)))));
  // not a call: the type stays; and a def that declares its result keeps what it says around a call it ends in
  const keeps = def("keeps", [x], FN, lam(the("bend-u32", add(ref(a), ref(x)))));
  const says = def("says", [x], U32, the("bend-u32", call("says", U32, ref(x))));
  const ds = [ends_k, makes, keeps, says];
  tailsCl(ds);
  expect(open(ds)).toEqual(["ends_k"]);
  expect(ends_k.body).toEqual(pick(ref(x), apply(k, ref(x)), one));
  expect(makes.body).toEqual(lam(call("ends_k", U32, ref(k), ref(a))));
  expect(keeps.body).toEqual(lam(the("bend-u32", add(ref(a), ref(x)))));
  expect(says.body).toEqual(the("bend-u32", call("says", U32, ref(x))));
});

test("tails: a round of a loop with frames or cells ends in the loop, not the def; a Jump is no end", () => {
  const u = unitNew();
  const k = fresh(u, "k", FN);
  const x = fresh(u, "x", U32);
  const r = fresh(u, "r", U32);
  const jump: Node = { $: "Jump", to: 0, args: [ref(k), ref(x)], ty: U32 };
  const arm = { params: [{ v: k }, { v: x }], body: pick(ref(x), apply(k, ref(x)), jump) };
  const plain: Node = { $: "Loop", arms: [arm], entry: 0, inits: [ref(k), ref(x)], ty: U32 };
  const framed: Node = { ...plain, frames: { r, sites: [] } } as Node;
  expect(ends(plain, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Apply"]);
  expect(ends(framed, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Loop"]);
  // the value of a round of a loop with cells goes into the last cell's tail
  expect(ends({ ...plain, cells: true } as Node, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Loop"]);
  const a = def("a", [k, x], U32, plain);
  const b = def("b", [k, x], U32, framed);
  tailsCl([a, b]);
  expect(open([a, b])).toEqual(["a"]);
});
