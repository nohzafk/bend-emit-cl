import { expect, test } from "bun:test";
import { defShow, nodeShow, unitShow } from "../src/ir/dump.ts";
import { clone, fresh, freeVars, ref, subst, unitNew, uses } from "../src/ir/node.ts";
import type { Def, Node, Param, Unit, Var } from "../src/ir/node.ts";
import { BOOL, NAT, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";

const W64: Ty = { k: "adt", id: "W64", args: [] };
const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const u32 = (value: number): Node => ({ $: "Lit", value, ty: U32 });

function unit(): Unit {
  const u = unitNew();
  u.modules.set("kit/hash/hash", { id: "kit/hash/hash", pkg: "bend.kit.hash.hash", file: "hash.bend" });
  u.types.set("W64", { id: "W64", module: "kit/hash/hash", kind: "data", ctors: ["W64"] });
  u.ctors.set("W64", { id: "W64", type: "W64", rep: "struct", fields: [{ name: "hi", ty: U32 }, { name: "lo", ty: U32 }] });
  return u;
}
function def(u: Unit, id: string, params: Param[], ret: Ty, body: Node | null, more: Partial<Def> = {}): Def {
  const d: Def = { id, module: "kit/hash/hash", params, ret, body, loop: [], inline: "no", open: false, origin: { def: id, file: "hash.bend", line: 13, variant: null }, ...more };
  u.defs.set(id, d);
  return d;
}
const strict = (v: Var): Param => ({ v, mode: "strict" });
const lazy = (v: Var): Param => ({ v, mode: "lazy" });

/** W64.xor of the RFC: two records read apart, one made. */
function xor(u: Unit): Def {
  const [a, b] = [fresh(u, "a", W64), fresh(u, "b", W64)];
  const [ah, al, bh, bl] = ["ah", "al", "bh", "bl"].map((h) => fresh(u, h, U32));
  const make: Node = { $: "Make", ctor: "W64", args: [prim("logxor", U32, ref(ah!), ref(bh!)), prim("logxor", U32, ref(al!), ref(bl!))], ty: W64 };
  const inner: Node = { $: "Match", on: ref(b!), arms: [{ pat: { k: "ctor", ctor: "W64", fields: [bh!, bl!] }, body: make }], ty: W64 };
  const body: Node = { $: "Match", on: ref(a!), arms: [{ pat: { k: "ctor", ctor: "W64", fields: [ah!, al!] }, body: inner }], ty: W64 };
  return def(u, "W64.xor", [strict(a!), strict(b!)], W64, body, { inline: "yes" });
}

test("a def of the value phase is well formed and prints as the RFC shows", () => {
  const u = unit();
  const d = xor(u);
  expect(validate(u)).toEqual([]);
  expect(defShow(d)).toBe(
    '(def W64.xor (:module "kit/hash/hash") (:bend "W64.xor" "hash.bend" 13) (:params (a#0 (adt W64) strict) (b#1 (adt W64) strict)) (:ret (adt W64)) (:inline yes)\n' +
      "  (match a#0 ((W64 (ah#2 u32) (al#3 u32)) (match b#1 ((W64 (bh#4 u32) (bl#5 u32)) (make W64 (prim logxor ah#2 bh#4) (prim logxor al#3 bl#5)))))))",
  );
  expect(unitShow(u).split("\n").slice(0, 4)).toEqual([
    "(unit (:phase values))",
    '(module "kit/hash/hash" "bend.kit.hash.hash" "hash.bend")',
    '(type W64 (:module "kit/hash/hash") (:kind data)',
    "  (W64 :struct (hi u32) (lo u32)))",
  ]);
});

test("uses, freeVars, subst and clone", () => {
  const u = unit();
  const [x, y, z] = [fresh(u, "x", U32), fresh(u, "y", U32), fresh(u, "z", U32)];
  const n: Node = { $: "Let", v: y!, val: prim("+", U32, ref(x!), ref(x!)), body: prim("*", U32, ref(y!), ref(z!)), ty: U32 };
  expect(uses(n, x!)).toBe(2);
  expect([...freeVars(n)].map((v) => v.hint).sort()).toEqual(["x", "z"]);
  expect(nodeShow(subst(n, new Map([[z!, u32(7)]])))).toBe("(let (y#1 u32) (prim + x#0 x#0) (prim * y#1 7))");
  expect(subst(n, new Map())).toBe(n);
  const c = clone(u, n);
  expect(nodeShow(c)).toBe("(let (y#3 u32) (prim + x#0 x#0) (prim * y#3 z#2))");
  expect(nodeShow(n)).toBe("(let (y#1 u32) (prim + x#0 x#0) (prim * y#1 z#2))");
});

test("both phases: a variable is bound once and read in its scope; a call has the def's arguments", () => {
  const u = unit();
  const [x, y] = [fresh(u, "x", U32), fresh(u, "y", U32)];
  def(u, "f", [strict(x!)], U32, { $: "Let", v: x!, val: u32(1), body: ref(y!), ty: U32 });
  def(u, "g", [], U32, call("f", U32, u32(1), u32(2)));
  def(u, "h", [], U32, call("nope", U32));
  def(u, "m", [], W64, { $: "Make", ctor: "W64", args: [u32(1)], ty: W64 }, { module: "elsewhere" });
  expect(validate(u)).toEqual([
    "f: x#0 is bound twice",
    "f: y#1 is read outside its scope",
    "g: a call of f has 2 arguments for 1 parameters",
    "h: a call of nope, which is not in the unit",
    "m: its module elsewhere is not in the unit",
    "m: Make of W64 has 1 fields for 2",
  ]);
});

test("the value phase has no thunk, no loop, no field read, no several values", () => {
  const u = unit();
  const p = fresh(u, "p", U32);
  def(u, "f", [lazy(p)], U32, { $: "Force", v: p, ty: U32 });
  const q = fresh(u, "q", U32);
  def(u, "g", [lazy(q)], U32, ref(q)); // a lazy parameter is read as it is: the phase has no Force
  expect(validate(u)).toEqual(["f: Force in the value phase"]);
});

/** A unit of the machine phase: sum(n, acc) as a loop whose acc is lazy. */
function machine(body: (n: Var, acc: Var, ln: Var, lacc: Var) => Node): Unit {
  const u = unit();
  u.phase = "machine";
  const [n, acc, ln, lacc] = [fresh(u, "n", U32), fresh(u, "acc", U32), fresh(u, "n", U32), fresh(u, "acc", U32)];
  def(u, "sum", [strict(n!), lazy(acc!)], U32, body(n!, acc!, ln!, lacc!), { loop: ["sum"] });
  return u;
}
const loopOf = (n: Var, acc: Var, ln: Var, lacc: Var, arm: Node): Node => ({
  $: "Loop",
  params: [strict(ln), lazy(lacc)],
  inits: [ref(n), { $: "Pass", v: acc, ty: U32 }],
  arms: [arm],
  ty: U32,
});
const armOf = (ln: Var, lacc: Var, jump: Node): Node => ({
  $: "Match",
  on: prim("=", BOOL, ref(ln), u32(0)),
  arms: [
    { pat: { k: "lit", value: 1 }, body: { $: "Force", v: lacc, ty: U32 } },
    { pat: { k: "default" }, body: jump },
  ],
  ty: U32,
});

test("the machine phase: a loop with a lazy parameter is well formed and prints", () => {
  const u = machine((n, acc, ln, lacc) =>
    loopOf(n, acc, ln, lacc, armOf(ln, lacc, { $: "Jump", to: 0, args: [prim("-", U32, ref(ln), u32(1)), { $: "Thunk", body: prim("+", U32, { $: "Force", v: lacc, ty: U32 }, ref(ln)), ty: U32 }], ty: U32 })),
  );
  expect(validate(u)).toEqual([]);
  expect(nodeShow(u.defs.get("sum")!.body!)).toBe(
    "(loop ((n#2 u32 strict n#0) (acc#3 u32 lazy (pass acc#1))) (match (prim = n#2 0) (1 (force acc#3)) (_ (jump 0 (prim - n#2 1) (thunk (prim + (force acc#3) n#2))))))",
  );
});

test("the machine phase: what a thunk, a force and a jump may not do", () => {
  const bad = (body: (n: Var, acc: Var, ln: Var, lacc: Var) => Node) => validate(machine(body));
  // a lazy parameter read without a Force; a Force of a strict one
  expect(bad((n, acc) => prim("+", U32, ref(acc), { $: "Force", v: n, ty: U32 }))).toEqual([
    "sum: acc#1 is lazy and is read without a Force",
    "sum: Force of n#0, which is not a lazy parameter",
  ]);
  // a Thunk for a strict parameter; a Thunk that is no argument of a call
  expect(bad((n) => call("sum", U32, { $: "Thunk", body: ref(n), ty: U32 }, { $: "Let", v: { id: 99, hint: "t", ty: U32 }, val: { $: "Thunk", body: u32(1), ty: U32 }, body: u32(2), ty: U32 }))).toEqual([
    "sum: a call of sum passes a Thunk to parameter 1, which is not lazy",
    "sum: a Thunk that is not an argument of a call",
  ]);
  // a Jump outside a loop; one that is not last; one with the wrong count; one to an arm the loop has not
  expect(bad(() => ({ $: "Jump", to: 0, args: [], ty: U32 }))).toEqual(["sum: a Jump outside a Loop"]);
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, prim("+", U32, u32(1), { $: "Jump", to: 0, args: [ref(ln), { $: "Pass", v: lacc, ty: U32 }], ty: U32 })))).toEqual([
    "sum: a Jump that is not the last thing its Loop's round does",
  ]);
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, { $: "Jump", to: 1, args: [ref(ln)], ty: U32 }))).toEqual([
    "sum: a Jump to arm 1 of a Loop with 1",
    "sum: a Jump has 1 arguments for 2 parameters",
  ]);
  // a Jump inside a function value does not go round the loop outside it
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, { $: "Lam", params: [], body: { $: "Jump", to: 0, args: [ref(ln), u32(0)], ty: U32 }, ty: { k: "fn", params: [], ret: U32 } }))).toEqual([
    "sum: a Jump outside a Loop",
  ]);
});

test("the machine phase: several values only where they are expected; an arm binds no field", () => {
  const u = unit();
  u.phase = "machine";
  const VV: Ty = { k: "values", of: [U32, U32] };
  const w = fresh(u, "w", W64);
  const fld = (i: number): Node => ({ $: "Field", ctor: "W64", index: i, of: ref(w), ty: U32 });
  def(u, "split", [strict(w)], VV, { $: "Values", vals: [fld(0), fld(1)], ty: VV });
  const [a, b, c] = [fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "c", U32)];
  def(u, "ok", [strict(c!)], U32, { $: "BindValues", vars: [a!, b!], val: call("split", VV, { $: "Make", ctor: "W64", args: [ref(c!), ref(c!)], ty: W64 }), body: prim("+", U32, ref(a!), ref(b!)), ty: U32 });
  expect(validate(u)).toEqual([]);
  const [d, e, x, hi, lo] = [fresh(u, "d", U32), fresh(u, "e", NAT), fresh(u, "x", W64), fresh(u, "hi", U32), fresh(u, "lo", U32)];
  def(u, "bad1", [strict(x!)], U32, prim("+", U32, call("split", VV, ref(x!)), u32(1)));
  def(u, "bad2", [], U32, { $: "BindValues", vars: [d!], val: u32(1), body: ref(d!), ty: U32 });
  def(u, "bad3", [strict(e!)], U32, { $: "Field", ctor: "W64", index: 2, of: ref(e!), ty: U32 });
  const y = fresh(u, "y", W64);
  def(u, "bad4", [strict(y)], U32, { $: "Match", on: ref(y), arms: [{ pat: { k: "ctor", ctor: "W64", fields: [hi!, lo!] }, body: ref(hi!) }], ty: U32 });
  expect(validate(u)).toEqual([
    "bad1: Call gives several values where one is expected",
    "bad2: BindValues of a node that gives one value",
    "bad3: field 2 of W64, which has 2",
    "bad4: an arm for W64 binds fields in the machine phase",
  ]);
});
