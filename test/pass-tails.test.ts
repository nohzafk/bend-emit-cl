import { defFtypePart, defs, printForm } from "./def-text.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { C } from "../src/context.ts";
import { showDef } from "../src/codegen/print-def.ts";
import { ends, fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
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
const FN: Ty = { k: "fn", params: [U32], ret: U32 };
const one: Node = { $: "Lit", value: 1, ty: U32 };
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const apply = (f: Var, ...args: Node[]): Node => ({ $: "Apply", f: ref(f), args, ty: U32 });
const the = (t: string, n: Node): Node => ({ $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: ANY }, n], ty: n.ty });
const pick = (c: Node, yes: Node, no: Node): Node => ({ $: "Prim", op: P.if, args: [c, yes, no], ty: yes.ty });
const add = (a: Node, b: Node): Node => ({ $: "Prim", op: P.natAdd, args: [a, b], ty: U32 });
const letIn = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
function machineUnit(): Unit {
  const u = unitNew();
  u.phase = "machine";
  u.modules.set("", { id: "", pkg: "", file: "" });
  return u;
}
function checkTails(u: Unit, ds: Def[]): void {
  u.defs.clear();
  for (const d of ds) u.defs.set(d.id, d);
  tailsCl(ds);
  expect(validate(u)).toEqual([]);
}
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
  const u = machineUnit();
  const [k1, x1] = [fresh(u, "k", FN), fresh(u, "x", U32)];
  const [k2, x2] = [fresh(u, "k", FN), fresh(u, "x", U32)];
  const [k3, y] = [fresh(u, "k", FN), fresh(u, "y", U32)];
  const x3 = fresh(u, "x", U32);
  const ends_k = def("ends_k", [k1, x1], U32, pick(ref(x1), apply(k1, ref(x1)), one));
  const ends_it = def("ends_it", [k2], U32, letIn(x2, one, call("ends_k", U32, ref(k2), ref(x2))));
  // the call is an argument, and a let's value: neither is where the def ends
  const uses = def("uses", [k3], U32, letIn(y, call("ends_k", U32, ref(k3), one), add(ref(y), call("ends_it", U32, ref(k3)))));
  const plain = def("plain", [x3], U32, add(ref(x3), one));
  const ds = [ends_k, ends_it, uses, plain];
  checkTails(u, ds);
  expect(open(ds)).toEqual(["ends_k", "ends_it"]);
  // nothing is said of the call a def ends in; each other call of such a def says the def's result type
  expect(ends_it.body).toEqual(letIn(x2, one, call("ends_k", U32, ref(k2), ref(x2))));
  expect(uses.body).toEqual(letIn(y, the("bend-u32", call("ends_k", U32, ref(k3), one)), add(ref(y), the("bend-u32", call("ends_it", U32, ref(k3))))));
  expect(plain.body).toEqual(add(ref(x3), one));
  expect(defs(showDef(u, ends_k)).map((d) => printForm(d.ftype))).toEqual(["(function (function bend-u32) *)"]);
  expect(defFtypePart(showDef(u, plain), "$plain", "result")).toBe("(values bend-u32 &optional)");
});

test("tails: a def whose declaration says less matters where the two are on a round of tail calls", () => {
  const u1 = machineUnit();
  const [x1, x2] = [fresh(u1, "x", U32), fresh(u1, "x", U32)];
  // wide gives a value of any type; narrow says U32 and ends in a call of wide: one frame, whatever the input
  const leaf = def("leaf", [x1], ANY, ref(x1));
  const narrow = def("narrow", [x2], U32, call("leaf", ANY, ref(x2)));
  const off = [leaf, narrow];
  checkTails(u1, off);
  expect(open(off)).toEqual([]);
  // the same two where wide ends in a call of narrow: a frame for every time round, were narrow to check
  const u2 = machineUnit();
  const [x3, x4] = [fresh(u2, "x", U32), fresh(u2, "x", U32)];
  const wide = def("wide", [x3], ANY, pick(ref(x3), call("narrower", U32, ref(x3)), ref(x3)));
  const narrower = def("narrower", [x4], U32, call("wide", ANY, ref(x4)));
  const on = [wide, narrower];
  checkTails(u2, on);
  expect(open(on).sort()).toEqual(["narrower", "wide"]);
});

test("tails: a type said around the call a function with no declared result ends in is dropped; any other stays", () => {
  const u = machineUnit();
  const [k1, x1] = [fresh(u, "k", FN), fresh(u, "x", U32)];
  const [k2, a1] = [fresh(u, "k", FN), fresh(u, "a", U32)];
  const [x2, a2] = [fresh(u, "x", U32), fresh(u, "a", U32)];
  const x3 = fresh(u, "x", U32);
  const lam = (a: Var, body: Node): Node => ({ $: "Lam", params: [a], body, ty: FN });
  const ends_k = def("ends_k", [k1, x1], U32, the("bend-u32", pick(ref(x1), apply(k1, ref(x1)), one)));
  // a closure declares nothing: the call it ends in is a jump once nothing is said around it
  const makes = def("makes", [k2], FN, lam(a1, the("bend-u32", call("ends_k", U32, ref(k2), ref(a1)))));
  // not a call: the type stays; and a def that declares its result keeps what it says around a call it ends in
  const keeps = def("keeps", [x2], FN, lam(a2, the("bend-u32", add(ref(a2), ref(x2)))));
  const says = def("says", [x3], U32, the("bend-u32", call("says", U32, ref(x3))));
  const ds = [ends_k, makes, keeps, says];
  checkTails(u, ds);
  expect(open(ds)).toEqual(["ends_k"]);
  expect(ends_k.body).toEqual(pick(ref(x1), apply(k1, ref(x1)), one));
  expect(makes.body).toEqual(lam(a1, call("ends_k", U32, ref(k2), ref(a1))));
  expect(keeps.body).toEqual(lam(a2, the("bend-u32", add(ref(a2), ref(x2)))));
  expect(says.body).toEqual(the("bend-u32", call("says", U32, ref(x3))));
});

test("tails: a round of a loop with frames or cells ends in the loop, not the def; a Jump is no end", () => {
  const u = machineUnit();
  const [ak, ax, alk, alx] = [fresh(u, "k", FN), fresh(u, "x", U32), fresh(u, "k", FN), fresh(u, "x", U32)];
  const [bk, bx, blk, blx, r] = [fresh(u, "k", FN), fresh(u, "x", U32), fresh(u, "k", FN), fresh(u, "x", U32), fresh(u, "$r", U32)];
  const plain: Node = {
    $: "Loop",
    arms: [{ params: [{ v: alk }, { v: alx }], body: pick(ref(alx), apply(alk, ref(alx)), { $: "Jump", to: 0, args: [ref(alk), ref(alx)], ty: U32 }) }],
    entry: 0,
    inits: [ref(ak), ref(ax)],
    ty: U32,
  };
  const framed: Node = {
    $: "Loop",
    arms: [{ params: [{ v: blk }, { v: blx }], body: pick(ref(blx), apply(blk, ref(blx)), { $: "Jump", to: 0, args: [ref(blk), ref(blx)], ty: U32, frame: 0 }) }],
    entry: 0,
    inits: [ref(bk), ref(bx)],
    ty: U32,
    frames: { r, sites: [{ saved: [], hole: ref(r) }] },
  };
  expect(ends(plain, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Apply"]);
  expect(ends(framed, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Loop"]);
  // the value of a round of a loop with cells goes into the last cell's tail
  expect(ends({ ...plain, cells: true } as Node, DECLARATION_ENDS).map((n) => n.$)).toEqual(["Loop"]);
  const a = def("a", [ak, ax], U32, plain);
  const b = def("b", [bk, bx], U32, framed);
  checkTails(u, [a, b]);
  expect(open([a, b])).toEqual(["a"]);
});
