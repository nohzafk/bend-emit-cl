import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { clone, freeVars, fresh, ref, unitNew, uses } from "../src/ir/node.ts";
import type { Def, Node, Unit, Var } from "../src/ir/node.ts";
import { BOOL, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { P } from "../src/lower/to-values.ts";
import { toLoop } from "../src/pass/loops.ts";

const LIST: Ty = { k: "list", e: U32 };
function unit(): Unit {
  const u = unitNew();
  u.phase = "machine";
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.ctors.set("Cons", { id: "Cons", type: "List", rep: "native", fields: [{ name: "head", ty: U32 }, { name: "tail", ty: LIST }] });
  u.ctors.set("Nil", { id: "Nil", type: "List", rep: "native", fields: [] });
  u.ctors.set("True", { id: "True", type: "Bool", rep: "native", fields: [] });
  return u;
}
const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const cons = (h: Node, t: Node): Node => ({ $: "Make", ctor: "Cons", args: [h, t], ty: LIST });
const nil: Node = { $: "Make", ctor: "Nil", args: [], ty: LIST };
const field = (i: number, of: Var): Node => ({ $: "Field", ctor: "Cons", index: i, of: ref(of), ty: i === 0 ? U32 : LIST });
const lets = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
// every call, make and operation of these tests evaluates all its parts; a :beager does not count as one
const all = (n: Node): boolean => !(n.$ === "Prim" && n.op === P.eager);

// def f(xs, k): match xs: Nil: <end>; Cons: x = head, t = tail; <step(x, t, xs, k)>
function walk(u: Unit, step: (x: Var, t: Var, xs: Var, k: Var) => Node, end: Node = nil, ret: Ty = LIST): { d: Def; run: () => { said: string[]; res: ReturnType<typeof toLoop> } } {
  const [xs, k, x, t] = [fresh(u, "xs", LIST), fresh(u, "k", U32), fresh(u, "x", U32), fresh(u, "t", LIST)];
  const body: Node = { $: "Match", on: ref(xs), arms: [{ pat: { k: "ctor", ctor: "Nil", fields: [] }, body: end }, { pat: { k: "default" }, body: lets(x, field(0, xs), lets(t, field(1, xs), step(x, t, xs, k))) }], ty: ret };
  const d: Def = { id: "f", module: "m", params: [{ v: xs, mode: "strict" }, { v: k, mode: "strict" }], ret, body, loop: [], inline: "no", open: false, origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  u.defs.set("g", { ...d, id: "g", body: null, params: [{ v: fresh(u, "a", U32), mode: "strict" }, { v: fresh(u, "b", LIST), mode: "lazy" }] });
  return {
    d,
    run: () => {
      const said: string[] = [];
      const res = toLoop(u, d, (s) => said.push(s), all);
      if (res) d.body = res.loop;
      expect(validate(u)).toEqual([]);
      return { said, res };
    },
  };
}
const jumpsOf = (n: Node, out: Extract<Node, { $: "Jump" }>[] = []): typeof out => {
  if (n.$ === "Jump") out.push(n);
  if (n.$ === "Let") jumpsOf(n.body, out);
  if (n.$ === "Match") n.arms.forEach((a) => jumpsOf(a.body, out));
  return out;
};

test("loops: a call of itself under a make is a Jump with a frame that saves what the rest of the make reads", () => {
  const u = unit();
  const { run } = walk(u, (x, t, _xs, k) => cons(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k))));
  const { res, said } = run();
  expect(said).toEqual([]);
  expect([res!.jumps, res!.calls, res!.was]).toEqual([1, 0, false]);
  const { arms, frames, inits } = res!.loop;
  // the round has parameters of its own, and the def's start it
  expect(inits.map(nodeShow)).toEqual(["xs#0", "k#1"]);
  expect(arms[0]!.params.map((p) => p.v.hint)).toEqual(["xs", "k"]);
  expect(arms[0]!.params.map((p) => p.v.id)).not.toContain(0);
  const [j] = jumpsOf(arms[0]!.body);
  expect(j!.frame).toBe(0);
  expect(j!.args.map((a) => (a as Extract<Node, { $: "Var" }>).v.hint)).toEqual(["t", "k"]);
  // the hole reads x, the round's k and r; t is read by the call only, so it is not saved
  expect(frames!.sites.map((s) => s.saved.map((v) => v.hint))).toEqual([["x", "k"]]);
  expect(nodeShow(frames!.sites[0]!.hole)).toBe(`(make Cons (prim add x#2 k#${arms[0]!.params[1]!.v.id}) $r#${frames!.r.id})`);
});

test("loops: a call that is the whole value is a Jump without a frame; with no frame the loop has none", () => {
  const u = unit();
  // under a declared type and under the end of a Bool.pick, which becomes a Match so that the round can end there
  const { run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), prim(P.the, LIST, { $: "Lit", value: "list", ty: U32 }, call("f", LIST, ref(t), ref(k))), cons(ref(x), nil)));
  const { res } = run();
  expect([res!.jumps, res!.calls]).toEqual([1, 0]);
  expect(res!.loop.frames).toBeUndefined();
  const js = jumpsOf(res!.loop.arms[0]!.body);
  expect(js.map((j) => j.frame)).toEqual([undefined]);
  expect(nodeShow(res!.loop.arms[0]!.body)).toContain("(match (prim eq x#2 k#");
});

test("loops: a call in the other end of a Bool.pick is found as well", () => {
  const u = unit();
  const { run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), nil), cons(ref(x), call("f", LIST, ref(t), ref(k)))));
  const { res } = run();
  expect([res!.jumps, res!.calls, res!.loop.frames!.sites.length]).toEqual([1, 0, 1]);
});

test("loops: two sites have a frame each; a site with two calls takes the last, and the other stays a call", () => {
  const u = unit();
  const { run } = walk(u, (x, t, xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), call("f", LIST, ref(t), ref(k))), call("g", LIST, call("f", LIST, ref(xs), ref(x)), call("f", LIST, ref(t), ref(x)))));
  // g takes two values here
  const g = u.defs.get("g")!;
  g.params = g.params.map((p) => ({ v: p.v, mode: "strict" }));
  const { res } = run();
  expect([res!.jumps, res!.calls]).toEqual([2, 0]);
  const fr = res!.loop.frames!;
  expect(jumpsOf(res!.loop.arms[0]!.body).map((j) => j.frame)).toEqual([0, 1]);
  expect(fr.sites.map((s) => s.saved.map((v) => v.hint))).toEqual([["x"], ["xs", "x"]]);
  // the first call of the second site is in its hole: a call still, made when the frame is taken off
  expect(nodeShow(fr.sites[1]!.hole)).toContain("(call g (call f xs#");
});

test("loops: a call of itself that is not always evaluated, or whose result is bound first, leaves the def as it is", () => {
  const cases: [string, (x: Var, t: Var, xs: Var, k: Var, u: Unit) => Node, string][] = [
    ["under a thunk", (x, t, _xs, k) => call("g", LIST, ref(x), { $: "Thunk", body: call("f", LIST, ref(t), ref(k)), ty: LIST }), "under a form the pass does not know"],
    ["under an operation that may not evaluate it", (_x, t, _xs, k) => prim(P.eager, LIST, call("f", LIST, ref(t), ref(k))), "under a form the pass does not know"],
    ["bound to a name", (x, t, _xs, k, u) => ((v) => lets(v, call("f", LIST, ref(t), ref(k)), cons(ref(x), ref(v))))(fresh(u, "v", LIST)), "no value it returns holds a call of itself"],
  ];
  for (const [what, step, why] of cases) {
    const u = unit();
    const { d, run } = walk(u, (x, t, xs, k) => step(x, t, xs, k, u));
    const before = d.body;
    const { res, said } = run();
    expect(res, what).toBeNull();
    expect(d.body, what).toBe(before);
    expect(said.length, what).toBe(1);
    expect(said[0], what).toContain("declined: ");
    expect(said[0], what).toContain(why);
  }
  // a def that does not call itself is no candidate: nothing is said
  const u = unit();
  const { run } = walk(u, (x) => cons(ref(x), nil));
  expect(run()).toEqual({ res: null, said: [] });
});

test("loops: a loop of one def with a call of itself left takes frames; one of several defs is left", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => cons(ref(x), call("f", LIST, ref(t), ref(k))));
  // as the lowering leaves a def that also calls itself last: its body is the loop
  const params = d.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty), mode: p.mode }));
  const body = clone(u, d.body!, new Map(d.params.map((p, i) => [p.v, params[i]!.v])));
  const loop: Node = { $: "Loop", arms: [{ params, body }], entry: 0, inits: d.params.map((p) => ref(p.v)), ty: LIST };
  d.body = loop;
  const { res } = run();
  expect([res!.was, res!.jumps, res!.loop.arms[0]!.params]).toEqual([true, 1, params]);
  expect(res!.loop.frames!.sites.length).toBe(1);
  // again: a loop with frames is done
  expect(run().res).toBeNull();

  const v = unit();
  const w = walk(v, (x, t, _xs, k) => cons(ref(x), call("f", LIST, ref(t), ref(k))));
  const ps = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty), mode: p.mode }));
  const qs = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty), mode: p.mode }));
  w.d.body = { $: "Loop", arms: [{ params: ps, body: clone(v, w.d.body!, new Map(w.d.params.map((p, i) => [p.v, ps[i]!.v]))) }, { params: qs, body: nil }], entry: 0, inits: w.d.params.map((p) => ref(p.v)), ty: LIST };
  const r = w.run();
  expect(r.res).toBeNull();
  expect(r.said).toEqual(["declined: it is part of a loop that runs several defs"]);
});

test("loops: the validator on frames: what a Jump saves is in scope, its site exists, a hole reads only r and what was saved", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => cons(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k))));
  const { res } = run();
  const loop = res!.loop;
  const fr = loop.frames!;
  const errs = (frames: typeof fr, body: Node = loop.arms[0]!.body): string[] => {
    d.body = { ...loop, arms: [{ params: loop.arms[0]!.params, body }], frames };
    return validate(u);
  };
  expect(errs(fr)).toEqual([]);
  // a hole that reads a variable of the round that its frame did not save
  expect(errs({ r: fr.r, sites: [{ saved: [fr.sites[0]!.saved[0]!], hole: fr.sites[0]!.hole }] })).toEqual([`f: k#${loop.arms[0]!.params[1]!.v.id} is read outside its scope`]);
  // a frame that saves a variable that is not bound where the Jump is
  const stray = fresh(u, "stray", U32);
  expect(errs({ r: fr.r, sites: [{ saved: [...fr.sites[0]!.saved, stray], hole: fr.sites[0]!.hole }] })).toEqual([`f: a Jump that saves stray#${stray.id}, which is not in scope there`]);
  // a Jump to a site the loop does not have
  expect(errs({ r: fr.r, sites: [] })).toEqual(["f: a Jump that leaves frame 0 in a Loop with 0", "f: a Loop with frames and no site"]);
  // no site at all, and frames in a loop of two arms
  d.body = { ...loop, arms: [{ params: loop.arms[0]!.params, body: nil }], frames: { r: fr.r, sites: [] } };
  expect(validate(u)).toEqual(["f: a Loop with frames and no site"]);
  const other = loop.arms[0]!.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty), mode: p.mode }));
  d.body = { ...loop, arms: [...loop.arms, { params: other, body: nil }] };
  expect(validate(u)).toEqual(["f: a Loop with frames and 2 arms"]);
  // a hole is outside the round: it does not read a parameter of the def either
  const [xs0] = d.params.map((p) => p.v);
  expect(errs({ r: fr.r, sites: [{ saved: fr.sites[0]!.saved, hole: cons(prim("len", U32, ref(xs0!)), fr.sites[0]!.hole) }] })).toEqual([`f: xs#${xs0!.id} is read outside its scope`]);
  // the loop binds r, and its holes are parts of it
  d.body = loop;
  expect(freeVars(loop).has(fr.r)).toBe(false);
  expect(uses(loop, fr.r)).toBe(1);
  // a copy of the loop has its own r, and its frames save the copy's variables
  const copy = clone(u, loop);
  d.body = lets(fresh(u, "unused", LIST), loop, copy);
  expect(validate(u)).toEqual([]);
});
