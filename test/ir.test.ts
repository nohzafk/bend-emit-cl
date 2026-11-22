import { expect, test } from "bun:test";
import "../src/emit-cl.ts"; // Initialize the emitter before importing its codegen modules.
import { formOf } from "../src/codegen/form.ts";
import { show } from "../src/codegen/print.ts";
import { C } from "../src/context.ts";
import { sx_parse } from "../src/opt/strictness.ts";
import { defShow, nodeShow, unitShow } from "../src/ir/dump.ts";
import { clone, fresh, freeVars, ref, subst, unitNew, uses, varShow } from "../src/ir/node.ts";
import type { Def, Node, Param, Pat, Unit, Var } from "../src/ir/node.ts";
import { BOOL, NAT, U32, tyFits } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { readTy } from "../src/lower/heads.ts";

const W64: Ty = { k: "adt", id: "W64", args: [] };
const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const u32 = (value: number): Node => ({ $: "Lit", value, ty: U32 });

function unit(): Unit {
  const u = unitNew();
  u.modules.set("kit/hash/hash", { id: "kit/hash/hash", pkg: "bend.kit.hash.hash", file: "hash.bend" });
  u.types.set("W64", { id: "W64", module: "kit/hash/hash", kind: "data", params: 0, ctors: ["W64"] });
  u.ctors.set("W64", { id: "W64", type: "W64", rep: "struct", fields: [{ name: "hi", ty: U32 }, { name: "lo", ty: U32 }] });
  return u;
}
function def(u: Unit, id: string, params: Param[], ret: Ty, body: Node | null, more: Partial<Def> = {}): Def {
  const d: Def = { id, module: "kit/hash/hash", params, ret, body, loop: [], inline: "no", origin: { def: id, file: "hash.bend", line: 13, variant: null }, ...more };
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

test("the value phase has no thunk, no loop, no field read", () => {
  const u = unit();
  const p = fresh(u, "p", U32);
  def(u, "f", [lazy(p)], U32, { $: "Force", v: p, ty: U32 });
  const q = fresh(u, "q", U32);
  def(u, "g", [lazy(q)], U32, ref(q)); // a lazy parameter is read as it is: the phase has no Force
  const r = fresh(u, "r", U32);
  def(u, "h", [strict(r)], U32, call("g", U32, { $: "Thunk", body: u32(1), ty: U32 }));
  def(u, "i", [], U32, call("g", U32, { $: "Pass", v: r, ty: U32 }));
  expect(validate(u)).toEqual(["f: Force in the value phase", "h: Thunk in the value phase", "i: Pass in the value phase"]);
  // several values are of both phases: a def gives two, a call of it names them
  const v = unit();
  const VV: Ty = { k: "values", of: [U32, U32] };
  const [a, b, c] = [fresh(v, "a", U32), fresh(v, "b", U32), fresh(v, "c", U32)];
  def(v, "two", [strict(c)], VV, { $: "Values", vals: [ref(c), u32(1)], ty: VV });
  def(v, "sum", [], U32, { $: "BindValues", vars: [a, b], val: call("two", VV, u32(2)), body: prim("+", U32, ref(a), ref(b)), ty: U32 });
  def(v, "bad", [], U32, prim("+", U32, call("two", VV, u32(2)), u32(1)));
  // the defs of a loop give as many values each
  const [m, n] = [fresh(v, "m", U32), fresh(v, "n", U32)];
  def(v, "l1", [strict(m)], VV, { $: "Jump", to: 1, args: [ref(m)], ty: VV }, { loop: ["l1", "l2"] });
  def(v, "l2", [strict(n)], U32, ref(n), { loop: ["l1", "l2"] });
  expect(validate(v)).toEqual(["bad: Call gives several values where one is expected", "l1: it gives 2 value(s) and l2, of its loop, 1", "l2: it gives 1 value(s) and l1, of its loop, 2"]);
  // a loop with frames gives one value, and goes round from under no BindValues
  const fl = unit();
  fl.phase = "machine";
  const [fa, fr, fb, fc] = [fresh(fl, "a", U32), fresh(fl, "$r", U32), fresh(fl, "b", U32), fresh(fl, "c", U32)];
  const round: Node = { $: "BindValues", vars: [fb, fc], val: { $: "Values", vals: [u32(1), u32(2)], ty: VV }, body: { $: "Jump", to: 0, args: [ref(fb)], ty: VV, frame: 0 }, ty: VV };
  def(fl, "fl", [strict(fresh(fl, "p", U32))], VV, { $: "Loop", arms: [{ params: [strict(fa)], body: round }], entry: 0, inits: [u32(0)], ty: VV, frames: { r: fr, sites: [{ saved: [], hole: ref(fr) }] } });
  expect(validate(fl)).toEqual(["fl: a Loop with frames whose result variables are not as many as the values it gives"]);
  // a machine-phase unit keeps a value-phase body of two values
  const w = unit();
  w.phase = "machine";
  const two: Node = { $: "Values", vals: [u32(1), u32(2)], ty: VV };
  def(w, "two", [], VV, two, { values: two });
  expect(validate(w)).toEqual([]);
});

test("a loop of two defs: each arm has its own parameters, and a Jump has those of the arm it goes to", () => {
  const u = unit();
  u.phase = "machine";
  // f(n) -> g(n, x); g(n, x: lazy) -> f(n)
  const [n, fn, gn, gx] = [fresh(u, "n", U32), fresh(u, "n", U32), fresh(u, "n", U32), fresh(u, "x", W64)];
  const loop = (fromG: Node[]): Node => ({
    $: "Loop",
    entry: 0,
    inits: [ref(n!)],
    arms: [
      { params: [strict(fn!)], body: { $: "Jump", to: 1, args: [ref(fn!), { $: "Thunk", body: { $: "Make", ctor: "W64", args: [ref(fn!), ref(fn!)], ty: W64 }, ty: W64 }], ty: U32 } },
      { params: [strict(gn!), lazy(gx!)], body: { $: "Jump", to: 0, args: fromG, ty: U32 } },
    ],
    ty: U32,
  });
  const d = def(u, "f", [strict(n!)], U32, loop([ref(gn!)]), { loop: ["f", "g"] });
  def(u, "g", [], U32, null, { loop: ["f", "g"] });
  expect(validate(u)).toEqual([]);
  expect(nodeShow(d.body!)).toBe("(loop (start 0 n#0) (((n#1 u32 strict)) (jump 1 n#1 (thunk (make W64 n#1 n#1)))) (((n#2 u32 strict) (x#3 (adt W64) lazy)) (jump 0 n#2)))");
  const c = clone(u, d.body!);
  expect(nodeShow(c)).toBe("(loop (start 0 n#0) (((n#4 u32 strict)) (jump 1 n#4 (thunk (make W64 n#4 n#4)))) (((n#5 u32 strict) (x#6 (adt W64) lazy)) (jump 0 n#5)))");
  // an arm does not see the other arm's parameters
  d.body = loop([ref(fn!)]);
  expect(validate(u)).toEqual(["f: n#1 is read outside its scope"]);
  d.loop = ["g", "nope"];
  d.body = u32(1);
  expect(validate(u)).toEqual(["f: its loop names nope, which is not in the unit", "f: its loop does not name it"]);
});

test("two variables are two ids; a variable holds one value; subst of a Force", () => {
  const u = unit();
  const x = fresh(u, "x", U32);
  def(u, "f", [strict(x), strict({ ...x })], U32, u32(1));
  def(u, "g", [strict({ id: 50, hint: "vv", ty: { k: "values", of: [U32, U32] } })], U32, u32(1));
  const y = fresh(u, "y", U32);
  def(u, "h", [strict(y)], U32, ref(y));
  def(u, "i", [], U32, ref(y));
  def(u, "j", [strict(y)], U32, u32(1));
  expect(validate(u)).toEqual([
    "f: x#0 has the id of x#0",
    "g: vv#50 holds several values",
    "i: y#1 is read outside its scope",
    "j: y#1 is bound twice, also in h",
  ]);
  const z = fresh(u, "z", U32);
  expect(nodeShow(subst({ $: "Force", v: y, ty: U32 }, new Map([[y, ref(z)]])))).toBe("(force z#2)");
  expect(() => subst({ $: "Pass", v: y, ty: U32 }, new Map([[y, u32(1)]]))).toThrow("ir: subst of Pass y#1 by a Lit");
  expect(nodeShow({ $: "Lit", value: -0, ty: { k: "f32" } })).toBe("(lit f32 -0)");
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
  arms: [{ params: [strict(ln), lazy(lacc)], body: arm }],
  entry: 0,
  inits: [ref(n), { $: "Pass", v: acc, ty: U32 }],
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
    "(loop (start 0 n#0 (pass acc#1)) (((n#2 u32 strict) (acc#3 u32 lazy)) (match (prim = n#2 0) (1 (force acc#3)) (_ (jump 0 (prim - n#2 1) (thunk (prim + (force acc#3) n#2)))))))",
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
  ]);
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, { $: "Jump", to: 0.5, args: [], ty: U32 }))).toEqual(["sum: a Jump to arm 0.5 of a Loop with 1"]);
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, { $: "Jump", to: 0, args: [ref(ln)], ty: U32 }))).toEqual(["sum: a Jump to arm 0 has 1 arguments for 2 parameters"]);
  // a Jump inside a thunk does not go round the loop either; a Pass of a variable out of scope
  expect(bad((n, acc, ln, lacc) => loopOf(n, acc, ln, lacc, { $: "Jump", to: 0, args: [ref(ln), { $: "Thunk", body: { $: "Jump", to: 0, args: [], ty: U32 }, ty: U32 }], ty: U32 }))).toEqual(["sum: a Jump outside a Loop"]);
  expect(bad((n, acc, ln, lacc) => ({ $: "Let", v: { id: 98, hint: "r", ty: U32 }, val: loopOf(n, acc, ln, lacc, u32(1)), body: call("sum", U32, u32(1), { $: "Pass", v: lacc, ty: U32 }), ty: U32 }))).toEqual([
    "sum: acc#3 is read outside its scope",
  ]);
  // a loop's start: the count and the modes are those of the arm it starts at
  expect(bad((n, acc, ln, lacc) => ({ ...loopOf(n, acc, ln, lacc, u32(1)), inits: [{ $: "Pass", v: acc, ty: U32 }], entry: 0 }) as Node)).toEqual([
    "sum: a Loop's start has 1 arguments for 2 parameters",
    "sum: a Loop's start passes a Pass to parameter 1, which is not lazy",
  ]);
  expect(bad((n, acc, ln, lacc) => ({ ...loopOf(n, acc, ln, lacc, u32(1)), entry: 1 }) as Node)).toEqual(["sum: a Loop that starts at arm 1 of 1"]);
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
  // a def of one value whose body is a Values typed as one; a Values typed as three; a call typed as one value of a def of two
  def(u, "bad5", [], U32, { $: "Values", vals: [u32(1), u32(2)], ty: U32 });
  def(u, "bad6", [], VV, { $: "Values", vals: [u32(1), u32(2)], ty: { k: "values", of: [U32, U32, U32] } });
  const z = fresh(u, "z", W64);
  def(u, "bad7", [strict(z)], U32, call("split", U32, ref(z)));
  // a def of two values, one end of which gives one; a Fail stands for any count
  const k = fresh(u, "k", U32);
  def(u, "bad8", [strict(k)], VV, { $: "Match", on: ref(k), arms: [{ pat: { k: "lit", value: 0 }, body: u32(1) }, { pat: { k: "lit", value: 1 }, body: { $: "Fail", ty: U32 } }, { pat: { k: "default" }, body: { $: "Values", vals: [u32(1), u32(2)], ty: VV } }], ty: VV });
  const [m, ok] = [fresh(u, "m", { k: "f32" }), fresh(u, "ok", BOOL)];
  def(u, "prim2", [], BOOL, { $: "BindValues", vars: [m!, ok!], val: prim("f32-read-raw", { k: "values", of: [{ k: "f32" }, BOOL] }), body: ref(ok!), ty: BOOL });
  const [s, t] = [fresh(u, "s", U32), fresh(u, "t", U32)];
  def(u, "bad9", [], U32, { $: "BindValues", vars: [s!, t!], val: { $: "Values", vals: [u32(1), u32(2), u32(3)], ty: { k: "values", of: [U32, U32, U32] } }, body: ref(s!), ty: U32 });
  def(u, "bad10", [], U32, { $: "Make", ctor: "Nope", args: [], ty: W64 });
  expect(validate(u)).toEqual([
    "bad1: Call gives several values where one is expected",
    "bad2: Lit gives one value where 1 are expected",
    "bad3: field 2 of W64, which has 2",
    "bad4: an arm for W64 binds fields in the machine phase",
    "bad5: Values of 2 is typed as one value",
    "bad6: Values of 2 is typed as 3 values",
    "bad7: a call of split is typed as one value, and the def returns 2",
    "bad8: Lit gives one value where 2 are expected",
    "bad9: Values gives 3 values where 2 are expected",
    "bad10: Make of Nope, which is not in the unit",
  ]);
});

test("the machine phase: a parameter that is lazy to its body and is passed no thunk takes a Pass of a value, no Thunk", () => {
  const u = unit();
  u.phase = "machine";
  const [p, s, l] = [fresh(u, "p", U32), fresh(u, "s", U32), fresh(u, "l", U32)];
  def(u, "g", [{ v: p!, mode: "value" }], U32, ref(p!));
  const pass = (v: Var): Node => ({ $: "Pass", v, ty: U32 });
  const body: Node = prim("+", U32, call("g", U32, pass(s!)), prim("+", U32, call("g", U32, pass(l!)), call("g", U32, { $: "Thunk", body: u32(1), ty: U32 })));
  def(u, "f", [strict(s!), lazy(l!)], U32, body);
  expect(validate(u)).toEqual(["f: a call of g passes l#2, which may hold a thunk, to parameter 1, which holds none", "f: a call of g passes a Thunk to parameter 1, which is not lazy"]);
});

test("the value phase: a def of a loop ends in a Jump to a def of that loop", () => {
  const u = unit();
  const [n, m, x, y] = [fresh(u, "n", U32), fresh(u, "m", U32), fresh(u, "x", U32), fresh(u, "y", U32)];
  const jump = (to: number, ...args: Node[]): Node => ({ $: "Jump", to, args, ty: U32 });
  // f(n) -> g(n, 1); g(m, x) -> f(m)
  const f = def(u, "f", [strict(n)], U32, jump(1, ref(n), u32(1)), { loop: ["f", "g"] });
  const g = def(u, "g", [strict(m), lazy(x)], U32, jump(0, ref(m)), { loop: ["f", "g"] });
  expect(validate(u)).toEqual([]);
  expect(nodeShow(f.body!)).toBe("(jump 1 n#0 1)");
  f.body = jump(1, ref(n));
  g.body = jump(2, ref(m));
  expect(validate(u)).toEqual(["f: a Jump to arm 1 has 1 arguments for 2 parameters", "g: a Jump to arm 2 of a Loop with 2"]);
  // not where the def ends; inside a function value the def has ended
  f.body = prim("u32_add", U32, jump(1, ref(n), u32(1)), u32(1));
  g.body = { $: "Lam", params: [y], body: jump(0, ref(y)), ty: U32 };
  expect(validate(u)).toEqual(["f: a Jump that is not the last thing its Loop's round does", "g: a Jump in a def that is in no loop, or in a function value"]);
  def(u, "h", [], U32, jump(0));
  f.body = g.body = u32(0);
  expect(validate(u)).toEqual(["h: a Jump in a def that is in no loop, or in a function value"]);
});

test("the value phase: an arm binds fields of its constructor, each once; a row of a number binds its parts", () => {
  const u = unit();
  const [a, lo, hi, p] = [fresh(u, "a", W64), fresh(u, "lo", U32), fresh(u, "hi", U32), fresh(u, "p", NAT)];
  const on = (pat: Pat, body: Node): Node => ({ $: "Match", on: ref(a), arms: [{ pat, body }], ty: U32 });
  const d = def(u, "f", [strict(a)], U32, on({ k: "ctor", ctor: "W64", fields: [lo], at: [1] }, ref(lo)));
  expect(validate(u)).toEqual([]);
  expect(nodeShow(d.body!)).toBe("(match a#0 ((W64 (lo#1 u32)) lo#1))");
  d.body = on({ k: "ctor", ctor: "W64", fields: [lo, hi], at: [1, 1] }, ref(lo));
  expect(validate(u)).toEqual(["f: an arm for W64, which has 2 fields, binds 2 at 1 1"]);
  d.body = on({ k: "ctor", ctor: "W64", fields: [lo], at: [2] }, ref(lo));
  expect(validate(u)).toEqual(["f: an arm for W64, which has 2 fields, binds 1 at 2"]);
  // a Nat's predecessor
  const n = fresh(u, "n", NAT);
  const g = def(u, "g", [strict(n)], NAT, { $: "Match", on: ref(n), arms: [{ pat: { k: "lit", value: 0 }, body: ref(n) }, { pat: { k: "lit", value: 1, fields: [p] }, body: ref(p) }], ty: NAT, num: "Nat" });
  d.body = u32(0);
  expect(validate(u)).toEqual([]);
  // a copy binds its own, and keeps what the node says beside its parts
  const c = clone(u, g.body!) as Extract<Node, { $: "Match" }>;
  expect(c.num).toBe("Nat");
  expect(nodeShow(c)).toBe("(match n#4 (0 n#4) (1 p#5))");
  u.phase = "machine";
  expect(validate(u)).toEqual(["g: an arm for 1 binds fields in the machine phase"]);
});

test("a machine-phase unit keeps a def's value-phase body, which is checked as one", () => {
  const u = unit();
  u.phase = "machine";
  const [p, x] = [fresh(u, "p", W64), fresh(u, "x", U32)];
  const values: Node = { $: "Match", on: ref(p), arms: [{ pat: { k: "ctor", ctor: "W64", fields: [x] }, body: ref(x) }], ty: U32 };
  const machine: Node = { $: "Match", on: { $: "Force", v: p, ty: W64 }, arms: [{ pat: { k: "ctor", ctor: "W64", fields: [] }, body: { $: "Field", ctor: "W64", index: 0, of: { $: "Force", v: p, ty: W64 }, ty: U32 } }], ty: U32 };
  const d = def(u, "f", [lazy(p)], U32, machine, { values });
  expect(validate(u)).toEqual([]);
  d.values = { $: "Force", v: p, ty: W64 };
  expect(validate(u)).toEqual(["f: in the value phase: Force in the value phase"]);
  // the two bodies share the def's parameters and nothing else
  d.values = values;
  d.body = { $: "Let", v: x, val: u32(0), body: ref(x), ty: U32 };
  expect(validate(u)).toEqual(["f: x#1 is bound twice"]);
  u.phase = "values";
  d.body = u32(0);
  expect(validate(u)).toEqual(["f: it keeps a value-phase body beside its body, which is one"]);
});

test("withChildren and subst keep what a node says beside its parts", () => {
  const u = unit();
  const [x, y] = [fresh(u, "x", U32), fresh(u, "y", U32)];
  const get: Node = { $: "Prim", op: "array_get", args: [ref(x), u32(0)], ty: U32, elem: "bend-u32", data: true };
  const out = subst(get, new Map([[x, ref(y)]])) as Extract<Node, { $: "Prim" }>;
  expect(out).not.toBe(get);
  expect([out.elem, out.data, nodeShow(out)]).toEqual(["bend-u32", true, "(prim array_get y#1 0)"]);
  const lets: Node = { $: "Let", v: fresh(u, "t", U32), val: ref(x), body: u32(0), ty: U32, more: true };
  const changed = subst(lets, new Map([[x, ref(y)]]));
  expect(changed).toMatchObject({ $: "Let", val: ref(y), more: true });
});

test("types: a value stands only where its type fits, as far as both show", () => {
  const LIST = (e: Ty): Ty => ({ k: "list", e });
  const ANYT: Ty = { k: "any" };
  expect(tyFits(U32, U32)).toBe(true);
  expect(tyFits(U32, NAT)).toBe(false);
  // a Char is its code
  expect(tyFits({ k: "char" }, U32)).toBe(true);
  expect(tyFits(ANYT, W64)).toBe(true);
  expect(tyFits(LIST(U32), LIST(ANYT))).toBe(true);
  expect(tyFits(LIST(U32), LIST(NAT))).toBe(false);
  expect(tyFits(W64, { k: "adt", id: "Other", args: [] })).toBe(false);
  // a pair's grade does not show in a def that takes it as a parameter
  expect(tyFits({ k: "pair", a: U32, b: NAT, lin: false }, { k: "pair", a: U32, b: NAT, lin: true })).toBe(true);
  expect(tyFits({ k: "pair", a: U32, b: NAT, lin: false }, { k: "pair", a: NAT, b: NAT, lin: false })).toBe(false);

  const u = unit();
  const [a, n, x] = [fresh(u, "a", W64), fresh(u, "n", NAT), fresh(u, "x", U32)];
  def(u, "g", [strict(fresh(u, "p", U32))], U32, null);
  const f = def(u, "f", [strict(a), strict(n)], U32, call("g", U32, u32(1)));
  expect(validate(u)).toEqual([]);
  f.body = call("g", U32, ref(n));
  expect(validate(u)).toEqual(["f: a call of g passes nat to parameter 1, which is u32"]);
  f.body = call("g", NAT, u32(1));
  expect(validate(u)).toEqual(["f: a call of g is typed nat, and the def returns u32"]);
  f.body = { $: "Let", v: x, val: ref(n), body: ref(x), ty: U32 };
  expect(validate(u)).toEqual(["f: x#2 is bound to a value typed nat"]);
  f.body = { $: "Var", v: n, ty: U32 };
  expect(validate(u)).toEqual(["f: n#1 is read as u32"]);
  f.body = { $: "Let", v: x, val: u32(0), body: { $: "Make", ctor: "W64", args: [ref(x), ref(n)], ty: W64 }, ty: W64 };
  expect(validate(u)).toEqual(["f: Make of W64 has nat for field 2, which is u32"]);
});

function fillUnit() {
  const u = unit();
  u.phase = "machine";
  u.types.get("W64")!.kind = "type";
  const c = fresh(u, "c", W64);
  const a = fresh(u, "a", U32);
  const fill: Extract<Node, { $: "Fill" }> = { $: "Fill", into: ref(c), ctor: "W64", args: [ref(a), u32(2)], ty: W64 };
  const d = def(u, "fill", [strict(c), strict(a)], W64, fill);
  return { u, d, fill };
}

function expectFillText(u: Unit, fill: Node, text: string) {
  const { UNIT, SYMTAB } = C;
  C.UNIT = u;
  C.SYMTAB = { fl: C.FL, ctor: new Map([["W64", "w64"]]), type: new Map() };
  try {
    expect(show(fill)).toBe(text);
    expect([formOf(fill)]).toEqual(sx_parse(show(fill)));
  } finally {
    Object.assign(C, { UNIT, SYMTAB });
  }
}

test("Fill prints bare arguments in a progn", () => {
  const { u, fill } = fillUnit();
  expectFillText(u, fill, "(cl:progn (setf (w64-hi c) a (w64-lo c) 2) c)");
});

test("Fill binds compound arguments in order before writing", () => {
  const { u, fill } = fillUnit();
  fill.args = [prim("u32_add", U32, u32(3), u32(4)), prim("u32_add", U32, u32(5), u32(6))];
  expectFillText(u, fill, "(let (($u0 (logand #xffffffff (+ 3 4))) ($u1 (logand #xffffffff (+ 5 6)))) (setf (w64-hi c) $u0 (w64-lo c) $u1) c)");
});

test("Fill skips same fields", () => {
  const { u, fill } = fillUnit();
  expectFillText(u, { ...fill, same: [true, false] }, "(cl:progn (setf (w64-lo c) 2) c)");
  expectFillText(u, { ...fill, same: [true, true] }, "(cl:progn c)");
});

test("the validator accepts a Fill of a linear record", () => {
  const { u, fill } = fillUnit();
  fill.same = [true, false];
  expect(validate(u)).toEqual([]);
});

test("the validator rejects a Fill whose target is not a Var", () => {
  const { u, fill } = fillUnit();
  fill.into = { $: "Make", ctor: fill.ctor, args: fill.args, ty: W64 };
  expect(validate(u)).toEqual(["fill: a Fill whose target is not a Var"]);
});

test("the validator rejects a Fill of the wrong ADT", () => {
  const { u, d, fill } = fillUnit();
  u.types.set("Other", { id: "Other", module: d.module, kind: "type", params: 0, ctors: [] });
  const other = fresh(u, "other", { k: "adt", id: "Other", args: [] });
  d.params.push(strict(other));
  fill.into = ref(other);
  expect(validate(u)).toEqual(["fill: a Fill of W64 into (adt Other), not W64"]);
});

test("the validator rejects a Fill of a non-linear type", () => {
  const { u } = fillUnit();
  u.types.get("W64")!.kind = "data";
  expect(validate(u)).toEqual(["fill: a Fill of W64 whose type W64 is not linear"]);
});

test("the validator rejects a Fill inside a Lam", () => {
  const { u, d, fill } = fillUnit();
  const arg = fresh(u, "x", U32);
  d.ret = { k: "fn", params: [U32], ret: W64 };
  d.body = { $: "Lam", params: [arg], body: fill, ty: d.ret };
  expect(validate(u)).toEqual(["fill: a Fill inside a Lam", "fill: a read of Fill target c#0 inside a Lam"]);
});

test("the validator rejects a Fill inside a Thunk", () => {
  const { u, d, fill } = fillUnit();
  const arg = fresh(u, "x", W64);
  def(u, "force", [lazy(arg)], W64, { $: "Force", v: arg, ty: W64 });
  d.body = call("force", W64, { $: "Thunk", body: fill, ty: W64 });
  expect(validate(u)).toEqual([
    "fill: a Fill into c#0 that is not an end",
    "fill: a Fill inside a Thunk",
    "fill: a read of Fill target c#0 inside a Thunk",
  ]);
});

test("the validator rejects a Fill with the wrong number of same flags", () => {
  const { u, fill } = fillUnit();
  fill.same = [true];
  expect(validate(u)).toEqual(["fill: a Fill with 1 same flags for 2 fields"]);
});

test("the validator accepts two field reads before a final Fill", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params[0]!.v;
  d.params[0] = { v: c, mode: "value" };
  const hi = fresh(u, "hi", U32);
  const lo = fresh(u, "lo", U32);
  fill.args = [ref(lo), ref(hi)];
  d.body = {
    $: "Let", v: hi, val: { $: "Field", of: ref(c), ctor: "W64", index: 0, ty: U32 }, ty: W64,
    body: { $: "Let", v: lo, val: { $: "Field", of: ref(c), ctor: "W64", index: 1, ty: U32 }, body: fill, ty: W64 },
  };
  expect(validate(u)).toEqual([]);
});

test("the validator accepts matching, filling, returning or handing on a record at a def's ends", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params[0]!.v;
  const x = fresh(u, "x", W64);
  def(u, "identity", [strict(x)], W64, ref(x));
  u.types.get("W64")!.ctors.push("OtherW64");
  u.ctors.set("OtherW64", { id: "OtherW64", type: "W64", rep: "struct", fields: [] });
  d.body = { $: "Match", on: ref(c), ty: W64, arms: [
    { pat: { k: "ctor", ctor: "W64", fields: [] }, body: fill },
    { pat: { k: "ctor", ctor: "OtherW64", fields: [] }, body: ref(c) },
    { pat: { k: "default" }, body: call("identity", W64, ref(c)) },
  ] };
  expect(validate(u)).toEqual([]);
});

test("the validator rejects a Fill in a Let's value", () => {
  const { u, d, fill } = fillUnit();
  const x = fresh(u, "x", W64);
  d.body = { $: "Let", v: x, val: fill, body: ref(x), ty: W64 };
  expect(validate(u)).toEqual(["fill: a Fill into c#0 that is not an end"]);
});

test("the validator rejects a Fill into a Let-bound variable", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params.shift()!.v;
  d.body = { $: "Let", v: c, val: { $: "Make", ctor: "W64", args: [u32(1), u32(2)], ty: W64 }, body: fill, ty: W64 };
  expect(validate(u)).toEqual(["fill: a Fill target c#0 is not a non-lazy parameter"]);
});

test("the validator rejects a Fill into a lazy parameter", () => {
  const { u, d } = fillUnit();
  d.params[0]!.mode = "lazy";
  expect(validate(u)).toEqual([
    "fill: a Fill target c#0 is not a non-lazy parameter",
    "fill: c#0 is lazy and is read without a Force",
  ]);
});

test("the validator rejects passing a filled record to a non-tail Call", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params[0]!.v;
  const x = fresh(u, "x", W64);
  const y = fresh(u, "y", W64);
  def(u, "identity", [strict(x)], W64, ref(x));
  d.body = { $: "Let", v: y, val: call("identity", W64, ref(c)), body: fill, ty: W64 };
  expect(validate(u)).toEqual(["fill: an unsupported read of Fill target c#0"]);
});

test("the validator rejects reading a filled record's field inside a Thunk", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params[0]!.v;
  const x = fresh(u, "x", U32);
  const y = fresh(u, "y", U32);
  def(u, "force", [lazy(x)], U32, { $: "Force", v: x, ty: U32 });
  const field: Node = { $: "Field", of: ref(c), ctor: "W64", index: 0, ty: U32 };
  d.body = { $: "Let", v: y, val: call("force", U32, { $: "Thunk", body: field, ty: U32 }), body: fill, ty: W64 };
  expect(validate(u)).toEqual(["fill: a read of Fill target c#0 inside a Thunk"]);
});

test("the validator rejects matching a filled record inside a Lam", () => {
  const { u, d, fill } = fillUnit();
  const c = d.params[0]!.v;
  const f = fresh(u, "f", { k: "fn", params: [], ret: U32 });
  const match: Node = { $: "Match", on: ref(c), arms: [{ pat: { k: "default" }, body: u32(0) }], ty: U32 };
  d.body = { $: "Let", v: f, val: { $: "Lam", params: [], body: match, ty: f.ty }, body: fill, ty: W64 };
  expect(validate(u)).toEqual(["fill: a read of Fill target c#0 inside a Lam"]);
});

test("the validator limits filled record reads to targets in the machine body", () => {
  const { u, d } = fillUnit();
  const c = d.params[0]!.v;
  const x = fresh(u, "x", W64);
  const y = fresh(u, "y", W64);
  def(u, "identity", [strict(x)], W64, ref(x));
  d.values = { $: "Let", v: y, val: call("identity", W64, ref(c)), body: ref(y), ty: W64 };
  expect(validate(u)).toEqual([]);
  d.body = d.values;
  delete d.values;
  expect(validate(u)).toEqual([]);
});

test("the IR dump shows same fields of a Fill and own slots of a Loop", () => {
  const { u, fill } = fillUnit();
  const body = { ...fill, same: [false, true] };
  expect(nodeShow(body)).toBe("(fill c#0 W64 a#1 (same 2))");
  expect(clone(u, body)).toMatchObject({ same: [false, true] });
  expect(nodeShow({ $: "Loop", entry: 0, inits: [], arms: [], ty: W64, own: 1 })).toBe("(loop (start 0) (own 1))");
});

test("the validator rejects a Fill at the end of a Loop that is not the def's end", () => {
  const { u, d, fill } = fillUnit();
  const c = (fill.into as Extract<Node, { $: "Var" }>).v;
  const x = fresh(u, "x", W64);
  const loop: Node = { $: "Loop", arms: [{ params: [], body: fill }], entry: 0, inits: [], ty: W64 };
  d.ret = U32;
  d.body = { $: "Let", v: x, val: loop, body: { $: "Field", of: ref(c), ctor: "W64", index: 0, ty: U32 }, ty: U32 };
  expect(validate(u)).toEqual(["fill: a Fill into " + varShow(c) + " that is not an end"]);
});

test("the validator accepts a Fill at the end of a Loop that is the def's end", () => {
  const { u, d, fill } = fillUnit();
  d.body = { $: "Loop", arms: [{ params: [], body: fill }], entry: 0, inits: [], ty: W64 };
  expect(validate(u)).toEqual([]);
});

test("a Force says the type of what the parameter holds once forced, unless it is not known", () => {
  const u = unit();
  u.phase = "machine";
  const p = fresh(u, "p", U32);
  const q = fresh(u, "q", { k: "any" });
  const force = (v: Var): Node => ({ $: "Force", v, ty: v.ty });
  expect(show(force(p))).toBe("(the bend-u32 (bforce p))");
  expect(formOf(force(p))).toEqual(["the", "bend-u32", ["bforce", "p"]]);
  expect(show(force(q))).toBe("(bforce q)");
  expect(formOf(force(q))).toEqual(["bforce", "q"]);
});

test("a read is told a scalar, a list, a vector, a pair or a record of one constructor, not a string or one of several structs", () => {
  const u = unit();
  const prev = C.UNIT;
  C.UNIT = u;
  try {
    u.types.set("Sum", { id: "Sum", module: "", kind: "data", params: 0, ctors: ["A", "B"] });
    expect(readTy(U32)).toBe("bend-u32");
    expect(readTy({ k: "list", e: U32 })).toBe("list");
    expect(readTy({ k: "string" })).toBe(null);
    expect(readTy({ k: "any" })).toBe(null);
    expect(readTy({ k: "adt", id: "Sum", args: [] })).toBe(null);
  } finally {
    C.UNIT = prev;
  }
});

test("the machine phase: an ends frame is a round with its own scope", () => {
  const u = unit();
  u.phase = "machine";
  const [n, r, stray] = [fresh(u, "n", U32), fresh(u, "$r", U32), fresh(u, "stray", U32)];
  const jump = (arg: Node, ty: Ty = U32): Extract<Node, { $: "Jump" }> => ({ $: "Jump", to: 0, args: [arg], ty });
  const site = { ends: true as const, saved: [], hole: jump(ref(r)) };
  const loop: Extract<Node, { $: "Loop" }> = {
    $: "Loop", arms: [{ params: [strict(n)], body: { ...jump(ref(n)), frame: 0 } }], entry: 0,
    inits: [u32(1)], ty: U32, frames: { r, sites: [site] },
  };
  const d = def(u, "round", [], U32, loop);
  expect(validate(u)).toEqual([]);

  d.body = { ...loop, frames: { r, sites: [{ saved: [], hole: site.hole }] } };
  expect(validate(u)).toEqual(["round: a Jump outside a Loop"]);

  d.body = { ...loop, frames: { r, sites: [{ ...site, hole: { ...site.hole, frame: 1 } }, { saved: [stray], hole: ref(stray) }] } };
  expect(validate(u)).toEqual([
    "round: a Jump that saves " + varShow(stray) + ", which is not in scope there",
  ]);

  const vv: Ty = { k: "values", of: [U32, U32] };
  const rs = [fresh(u, "$ra", U32), fresh(u, "$rb", U32)];
  d.ret = vv;
  d.body = {
    ...loop, ty: vv, arms: [{ params: [strict(n)], body: { ...jump(ref(n), vv), frame: 0 } }],
    frames: { r, rs, sites: [{ ...site, hole: jump(ref(r), vv) }] },
  };
  expect(validate(u)).toEqual(["round: a site that is the rest of a round in a Loop that gives several values"]);
});
