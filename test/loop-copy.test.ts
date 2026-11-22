// A framed loop's copy, and what a frame saves, on shapes no Bend source gives today: sites in any order, a
// site no arm reaches, a framed Loop inside an arm or a hole.
import { expect, test } from "bun:test";
import "../src/emit-cl.ts";
import { children, clone, fresh, ref, unitNew, withChildren } from "../src/ir/node.ts";
import type { Def, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { toLoop } from "../src/pass/loops.ts";

const OPS = { all: () => true, piece: () => null, name: (v: Var) => v.hint, held: () => false };
const lit: Node = { $: "Lit", value: 0, ty: U32 };
const bind = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: U32 });
function unit(): Unit {
  const u = unitNew();
  u.phase = "machine";
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  return u;
}
const def = (u: Unit, n: Var, body: Node): Def => {
  const d: Def = { id: "f", module: "m", params: [{ v: n, mode: "strict" }], ret: U32, body, loop: [], inline: "no", origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  return d;
};
/** let v = f(n); let w = f(n); let z = f(n); w, as a loop of three frames, each saved by the one before. */
function chain() {
  const u = unit();
  const [n, v, w, z] = ["n", "v", "w", "z"].map((h) => fresh(u, h, U32)) as [Var, Var, Var, Var];
  const call = (): Node => ({ $: "Call", def: "f", args: [ref(n)], ty: U32 });
  const d = def(u, n, bind(v, call(), bind(w, call(), bind(z, call(), ref(w)))));
  const loop = toLoop(u, d, () => {}, OPS)!.loop;
  /** What the validator says of the loop, and of its copy. */
  const both = (x: Node): [string[], string[]] => {
    d.body = x;
    const before = validate(u);
    d.body = clone(u, x);
    return [before, validate(u)];
  };
  /** A framed Loop of its own, whose one Jump leaves its frame 0. */
  const nested = (): Node => {
    const p = fresh(u, "p", U32), r = fresh(u, "$r", U32);
    return { $: "Loop", entry: 0, inits: [lit], ty: U32, arms: [{ params: [{ v: p, mode: "strict" }], body: { $: "Jump", to: 0, args: [ref(p)], ty: U32, frame: 0 } }], frames: { r, sites: [{ saved: [], hole: ref(r) }] } };
  };
  return { u, loop, both, nested };
}

test("copy: the sites of a chain of three frames in any order", () => {
  for (const ix of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { loop, both } = chain();
    const renumber = (n: Node): Node => {
      const x = withChildren(n, children(n).map(renumber));
      return x.$ === "Jump" && x.frame !== undefined ? { ...x, frame: ix.indexOf(x.frame) } : x;
    };
    const sites = ix.map((i) => ({ ...loop.frames!.sites[i]!, hole: renumber(loop.frames!.sites[i]!.hole) }));
    expect(both({ ...loop, arms: loop.arms.map((a) => ({ ...a, body: renumber(a.body) })), frames: { ...loop.frames!, sites } })).toEqual([[], []]);
  }
});

test("copy: a chain no arm reaches is still copied from its first frame on", () => {
  const { loop, both } = chain();
  expect(both({ ...loop, arms: loop.arms.map((a) => ({ ...a, body: lit })) })).toEqual([[], []]);
});

test("copy: the frame numbers of a Loop inside an arm or a hole are its own", () => {
  const a = chain();
  expect(a.both({ ...a.loop, arms: a.loop.arms.map((x) => ({ ...x, body: bind(fresh(a.u, "inner", U32), a.nested(), x.body) })) })).toEqual([[], []]);
  const b = chain();
  const sites = b.loop.frames!.sites.slice();
  sites[sites.length - 1] = { ...sites.at(-1)!, hole: bind(fresh(b.u, "inner", U32), b.nested(), sites.at(-1)!.hole) };
  expect(b.both({ ...b.loop, frames: { ...b.loop.frames!, sites } })).toEqual([[], []]);
});

test("frames: what a Loop inside the rest saves in its own frames is saved by the frame for the rest", () => {
  for (const read of [true, false]) {
    const u = unit();
    const [n, a, v, p, r] = ["n", "a", "v", "p", "$r"].map((h) => fresh(u, h, U32)) as [Var, Var, Var, Var, Var];
    const inner: Node = { $: "Loop", entry: 0, inits: [ref(v)], ty: U32, arms: [{ params: [{ v: p, mode: "strict" }], body: { $: "Jump", to: 0, args: [ref(p)], ty: U32, frame: 0 } }], frames: { r, sites: [{ saved: [a], hole: ref(read ? a : r) }] } };
    const d = def(u, n, { $: "Loop", entry: 0, inits: [ref(n)], ty: U32, arms: [{ params: [{ v: a, mode: "strict" }], body: bind(v, { $: "Call", def: "f", args: [ref(a)], ty: U32 }, inner) }] });
    expect(validate(u)).toEqual([]);
    const out = toLoop(u, d, () => {}, OPS)!.loop;
    d.body = out;
    expect(validate(u)).toEqual([]);
    expect(out.frames!.sites[0]!.saved.map((x) => x.hint)).toEqual(["a"]);
  }
});
