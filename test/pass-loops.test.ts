import { expect, test } from "bun:test";
// Initialize the emitter from its entry point before importing the passes it loads.
import "../src/emit-cl.ts";
import { nodeShow } from "../src/ir/dump.ts";
import { children, clone, freeVars, fresh, ref, unitNew, uses, withChildren } from "../src/ir/node.ts";
import type { Def, Node, Unit, Var } from "../src/ir/node.ts";
import { ANY, BOOL, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { P } from "../src/codegen/templates.ts";
import { toBuilder, toLoop } from "../src/pass/loops.ts";
import type { Ops } from "../src/pass/loops.ts";

const LIST: Ty = { k: "list", e: U32 };
function unit(): Unit {
  const u = unitNew();
  u.phase = "machine";
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.ctors.set("Cons", {
    id: "Cons",
    type: "List",
    rep: "native",
    fields: [
      { name: "head", ty: U32 },
      { name: "tail", ty: LIST },
    ],
  });
  u.ctors.set("Nil", { id: "Nil", type: "List", rep: "native", fields: [] });
  u.ctors.set("SCon", {
    id: "SCon",
    type: "String",
    rep: "native",
    fields: [
      { name: "head", ty: U32 },
      { name: "tail", ty: LIST },
    ],
  });
  u.ctors.set("True", { id: "True", type: "Bool", rep: "native", fields: [] });
  u.ctors.set("Box", {
    id: "Box",
    type: "Box",
    rep: "struct",
    fields: [
      { name: "head", ty: U32 },
      { name: "tail", ty: LIST },
    ],
  });
  return u;
}
const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const cons = (h: Node, t: Node): Node => ({ $: "Make", ctor: "Cons", args: [h, t], ty: LIST });
const nil: Node = { $: "Make", ctor: "Nil", args: [], ty: LIST };
// a constructor of two fields that is no list cell: a frame's hole, where a cons would be a cell loop's
const box = (h: Node, t: Node): Node => ({ $: "Make", ctor: "Box", args: [h, t], ty: LIST });
const field = (i: number, of: Var): Node => ({ $: "Field", ctor: "Cons", index: i, of: ref(of), ty: i === 0 ? U32 : LIST });
const lets = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
// every call, make and operation of these tests evaluates all its parts; a :beager does not count as one. An SCon
// puts a character in front of its second part, the operation append a string.
const ops: Ops = {
  all: () => true,
  piece: (n) => (n.$ === "Make" && n.ctor === "SCon" ? true : n.$ === "Prim" && n.op === "append" ? false : null),
  cell: (n) => n.$ === "Make" && n.ctor === "Cons",
  name: (v) => v.hint,
  held: () => false,
};
const scon = (c: Node, rest: Node): Node => ({ $: "Make", ctor: "SCon", args: [c, rest], ty: LIST });

// def f(xs, k): match xs: Nil: <end>; Cons: x = head, t = tail; <step(x, t, xs, k)>
function walk(u: Unit, step: (x: Var, t: Var, xs: Var, k: Var) => Node, end: Node = nil, ret: Ty = LIST): { d: Def; run: () => { said: string[]; fwd: string[]; res: ReturnType<typeof toLoop> } } {
  const [xs, k, x, t] = [fresh(u, "xs", LIST), fresh(u, "k", U32), fresh(u, "x", U32), fresh(u, "t", LIST)];
  const body: Node = {
    $: "Match",
    on: ref(xs),
    arms: [
      { pat: { k: "ctor", ctor: "Nil", fields: [] }, body: end },
      { pat: { k: "default" }, body: lets(x, field(0, xs), lets(t, field(1, xs), step(x, t, xs, k))) },
    ],
    ty: ret,
  };
  const d: Def = { id: "f", module: "m", params: [{ v: xs }, { v: k }], ret, body, loop: [], inline: "no", origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  u.defs.set("g", { ...d, id: "g", body: null, params: [{ v: fresh(u, "a", U32) }, { v: fresh(u, "b", LIST) }] });
  return {
    d,
    run: () => {
      // said: what the frames pass says; fwd: the buffer's
      const said: string[] = [];
      const fwd: string[] = [];
      const res = toLoop(u, d, (pass, s) => (pass === "fwd" ? fwd : said).push(s), ops);
      if (res) d.body = res.loop;
      expect(validate(u)).toEqual([]);
      return { said, fwd, res };
    },
  };
}
const jumpsOf = (n: Node, out: Extract<Node, { $: "Jump" }>[] = []): typeof out => {
  if (n.$ === "Jump") out.push(n);
  if (n.$ === "Let") jumpsOf(n.body, out);
  if (n.$ === "Match") n.arms.forEach((a) => jumpsOf(a.body, out));
  return out;
};

function buildWithCompoundArg(position: "before" | "after") {
  const u = unit();
  const n = fresh(u, "n", U32);
  const acc = fresh(u, "acc", LIST);
  const next = prim("add", U32, ref(n), { $: "Lit", value: 1, ty: U32 });
  const put = scon(ref(n), ref(acc));
  const init: Node = { $: "Lit", value: 65, ty: U32 };
  const loop: Extract<Node, { $: "Loop" }> = {
    $: "Loop",
    arms: [
      {
        params: (position === "before" ? [n, acc] : [acc, n]).map((v) => ({ v })),
        body: { $: "Jump", to: 0, args: position === "before" ? [next, put] : [put, next], ty: LIST },
      },
    ],
    entry: 0,
    inits: position === "before" ? [init, nil] : [nil, init],
    ty: LIST,
  };
  const said: string[] = [];
  const built = toBuilder(
    u,
    loop,
    (text) => said.push(text),
    (k, v) => v?.hint ?? String(k),
    ops,
  );
  if (built === null) throw new Error(`Expected a builder loop: ${said.join("; ")}`);
  return { body: built.arms[0]!.body, next };
}

test("builder: binds a compound Jump argument before it puts the character in the buffer", () => {
  const { body, next } = buildWithCompoundArg("before");
  if (body.$ !== "BindValues") throw new Error("Expected a binding for the preceding argument");
  expect(body.vars).toHaveLength(1);
  if (body.val.$ !== "Values") throw new Error("Expected a one-value binding before the buffer operation");
  expect(body.val.vals).toHaveLength(1);
  expect(body.val.vals[0]).toBe(next);

  const buffer = body.body;
  if (buffer.$ !== "BindValues" || buffer.body.$ !== "Jump") throw new Error("Expected a buffer binding around the Jump");
  expect(buffer.val).toMatchObject({ $: "Prim", op: P.sbCon });
  const arg = buffer.body.args[0];
  if (arg?.$ !== "Var") throw new Error("Expected the Jump to read the preceding argument's binding");
  expect(arg.v).toBe(body.vars[0]);
});

test("builder: a piece bound to a name whose one read is the Jump's argument goes into the buffer", () => {
  const build = (reads: 1 | 2) => {
    const u = unit();
    const [n, acc, v] = [fresh(u, "n", U32), fresh(u, "acc", LIST), fresh(u, "v", LIST)];
    const next = prim("add", U32, ref(n), { $: "Lit", value: 1, ty: U32 });
    // the second read is in the other argument, as nothing but a piece may be the string's
    const jump: Node = { $: "Jump", to: 0, args: [reads === 2 ? prim("len", U32, ref(v)) : next, ref(v)], ty: LIST };
    const loop: Extract<Node, { $: "Loop" }> = { $: "Loop", arms: [{ params: [n, acc].map((p) => ({ v: p })), body: lets(v, scon(ref(n), ref(acc)), jump) }], entry: 0, inits: [{ $: "Lit", value: 65, ty: U32 }, nil], ty: LIST };
    return toBuilder(
      u,
      loop,
      () => {},
      (k, p) => p?.hint ?? String(k),
      ops,
    );
  };
  const built = build(1);
  if (built === null) throw new Error("Expected a builder loop");
  expect(built.own).toBeDefined();
  // the name is gone, and the character is put in the buffer
  const has = (x: Node, f: (y: Node) => boolean): boolean => f(x) || children(x).some((c) => has(c, f));
  expect(has(built.arms[0]!.body, (x) => x.$ === "Let" && x.v.hint === "v")).toBe(false);
  expect(has(built.arms[0]!.body, (x) => x.$ === "Prim" && x.op === P.sbCon)).toBe(true);
  // read twice, the name stays and the loop is as it was
  expect(build(2)).toBeNull();
});

test("builder: leaves a compound Jump argument after the string argument in the Jump", () => {
  const { body, next } = buildWithCompoundArg("after");
  if (body.$ !== "BindValues" || body.body.$ !== "Jump") throw new Error("Expected only a buffer binding around the Jump");
  expect(body.val).toMatchObject({ $: "Prim", op: P.sbCon });
  expect(body.body.args[1]).toBe(next);
});

test("loops: a call of itself under a make is a Jump with a frame that saves what the rest of the make reads", () => {
  const u = unit();
  const { run } = walk(u, (x, t, _xs, k) => box(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k))));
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
  expect(nodeShow(frames!.sites[0]!.hole)).toBe(`(make Box (prim add x#2 k#${arms[0]!.params[1]!.v.id}) $r#${frames!.r.id})`);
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
  const { run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), nil), box(ref(x), call("f", LIST, ref(t), ref(k)))));
  const { res } = run();
  expect([res!.jumps, res!.calls, res!.loop.frames!.sites.length]).toEqual([1, 0, 1]);
});

test("loops: two sites have a frame each; a site with two calls takes the last, and the other stays a call", () => {
  const u = unit();
  const { run } = walk(u, (x, t, xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), call("f", LIST, ref(t), ref(k))), call("g", LIST, call("f", LIST, ref(xs), ref(x)), call("f", LIST, ref(t), ref(x)))));
  // g takes two values here
  const g = u.defs.get("g")!;
  g.params = g.params.map((p) => ({ v: fresh(u, p.v.hint, LIST) }));
  const { res } = run();
  expect([res!.jumps, res!.calls]).toEqual([2, 0]);
  const fr = res!.loop.frames!;
  expect(jumpsOf(res!.loop.arms[0]!.body).map((j) => j.frame)).toEqual([0, 1]);
  expect(fr.sites.map((s) => s.saved.map((v) => v.hint))).toEqual([["x"], ["xs", "x"]]);
  // the first call of the second site is in its hole: a call still, made when the frame is taken off
  expect(nodeShow(fr.sites[1]!.hole)).toContain("(call g (call f xs#");
});

test("loops: a loop of one def with a call of itself left takes frames; one of several defs is left", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => box(ref(x), call("f", LIST, ref(t), ref(k))));
  // as the lowering leaves a def that also calls itself last: its body is the loop
  const params = d.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty) }));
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
  const ps = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty) }));
  const qs = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty) }));
  w.d.body = {
    $: "Loop",
    arms: [
      { params: ps, body: clone(v, w.d.body!, new Map(w.d.params.map((p, i) => [p.v, ps[i]!.v]))) },
      { params: qs, body: nil },
    ],
    entry: 0,
    inits: w.d.params.map((p) => ref(p.v)),
    ty: LIST,
  };
  const r = w.run();
  expect(r.res).toBeNull();
  expect(r.said).toEqual(["declined: it is part of a loop that runs several defs"]);
});

test("loops: the validator on frames: what a Jump saves is in scope, its site exists, a hole reads only r and what was saved", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => box(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k))));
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
  const other = loop.arms[0]!.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty) }));
  d.body = { ...loop, arms: [...loop.arms, { params: other, body: nil }] };
  expect(validate(u)).toEqual(["f: a Loop with frames and 2 arms"]);
  // a hole is outside the round: it does not read a parameter of the def either
  const [xs0] = d.params.map((p) => p.v);
  expect(errs({ r: fr.r, sites: [{ saved: fr.sites[0]!.saved, hole: box(prim("len", U32, ref(xs0!)), fr.sites[0]!.hole) }] })).toEqual([`f: xs#${xs0!.id} is read outside its scope`]);
  // the loop binds r, and its holes are parts of it
  d.body = loop;
  expect(freeVars(loop).has(fr.r)).toBe(false);
  expect(uses(loop, fr.r)).toBe(1);
  // a copy of the loop has its own r, and its frames save the copy's variables
  const copy = clone(u, loop);
  d.body = lets(fresh(u, "unused", LIST), loop, copy);
  expect(validate(u)).toEqual([]);
});

test("loops: characters and strings in front of the call are a Jump with pieces, in a loop over a buffer", () => {
  const u = unit();
  // SCon{x, "ab" ++ f(t, k)} under a declared type, and the stored call the lowering writes
  const { run } = walk(u, (x, t, _xs, k) => scon(ref(x), prim(P.store, LIST, prim("append", LIST, { $: "Lit", value: "ab", ty: LIST }, prim(P.the, LIST, { $: "Lit", value: "bend-string", ty: U32 }, call("f", LIST, ref(t), ref(k)))))));
  const { res, said, fwd } = run();
  expect(fwd).toEqual(["applied, the pieces in front of its call of itself are written forward into a buffer, in a loop"]);
  expect(said).toEqual(["declined: Forward String writes it as a loop over a buffer"]);
  expect([res!.kind, res!.jumps, res!.calls, res!.loop.buffer, res!.loop.frames]).toEqual(["buffer", 1, 0, true, undefined]);
  const [j] = jumpsOf(res!.loop.arms[0]!.body);
  expect(nodeShow(j!)).toBe(`(jump 0 (pieces (char x#2) (string (lit list "ab"))) t#3 k#${res!.loop.arms[0]!.params[1]!.v.id})`);
});

test("loops: a call bound to a name and read at each end behind pieces: the Let is temporaries for what it evaluated", () => {
  const u = unit();
  const r = fresh(u, "r", LIST);
  // r = SCon{x + 1, f(t, k + 1)}; pick(x == k, "&" ++ r, SCon{x, r})
  const { run } = walk(u, (x, t, _xs, k) =>
    lets(r, scon(prim("add", U32, ref(x), { $: "Lit", value: 1, ty: U32 }), call("f", LIST, ref(t), prim("add", U32, ref(k), { $: "Lit", value: 1, ty: U32 }))), prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), prim("append", LIST, { $: "Lit", value: "&", ty: LIST }, ref(r)), scon(ref(x), ref(r)))),
  );
  const { res } = run();
  expect([res!.kind, res!.jumps]).toEqual(["buffer", 2]);
  const text = nodeShow(res!.loop.arms[0]!.body);
  const kk = res!.loop.arms[0]!.params[1]!.v.id;
  // the piece and the argument are evaluated where the Let was, in that order; r is gone
  expect(text).toContain(`(let (fwd$0#`);
  expect(text).toMatch(new RegExp(`\\(let \\(fwd\\$0#\\d+ u32\\) \\(prim add x#\\d+ 1\\) \\(let \\(fwd\\$1#\\d+ u32\\) \\(prim add k#${kk} 1\\) \\(match`));
  expect(text).not.toContain("r#");
  // each end writes its own pieces, then the binding's
  const js = jumpsOf(res!.loop.arms[0]!.body).map((j) => nodeShow(j).replace(/#\d+/g, ""));
  expect(js).toEqual(['(jump 0 (pieces (string (lit list "&")) (char fwd$0)) t fwd$1)', "(jump 0 (pieces (char x) (char fwd$0)) t fwd$1)"]);
});

test("loops: a bound call that an end does not end in, or that is read elsewhere, is a frame loop, not a buffer loop", () => {
  const cases: [string, (x: Var, t: Var, k: Var, r: Var) => Node, string | null][] = [
    ["an end without it", (x, _t, k, r) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), scon(ref(x), ref(r)), nil), "on some path a value it returns does not end in r, the call of itself bound to it"],
    ["read by a call", (x, _t, _k, r) => scon(ref(x), call("g", LIST, ref(x), ref(r))), null],
    [
      "tested",
      (x, _t, _k, r) => ({
        $: "Match",
        on: ref(r),
        arms: [
          { pat: { k: "ctor", ctor: "Nil", fields: [] }, body: nil },
          { pat: { k: "default" }, body: scon(ref(x), ref(r)) },
        ],
        ty: LIST,
      }),
      "the result of its call of itself is read other than at the end of a value it returns",
    ],
  ];
  for (const [what, step, why] of cases) {
    const u = unit();
    const r = fresh(u, "r", LIST);
    const { run } = walk(u, (x, t, _xs, k) => lets(r, call("f", LIST, ref(t), ref(k)), step(x, t, k, r)));
    const g = u.defs.get("g")!;
    g.params = g.params.map((p) => ({ v: p.v }));
    const { res, fwd, said } = run();
    expect(res?.kind, what).toBe("frames");
    expect(
      res?.loop.frames?.sites.map((site) => site.ends),
      what,
    ).toEqual([true]);
    // the buffer is said to be declined where a piece is in front of the call or of the name
    expect(fwd, what).toEqual(why === null ? [] : [`declined: ${why}`]);
    expect(said, what).toEqual([]);
  }
  // no end without the call: nothing ends the string, and frames take the def
  const u = unit();
  const { run } = walk(u, (x, t, _xs, k) => scon(ref(x), call("f", LIST, ref(t), ref(k))), scon({ $: "Lit", value: 0, ty: U32 }, call("f", LIST, nil, { $: "Lit", value: 0, ty: U32 })));
  const { res, fwd } = run();
  expect(fwd).toEqual(["declined: every value it returns holds a call of itself: none ends the string"]);
  expect(res!.kind).toBe("frames");
});

test("loops: the validator on a buffer: pieces only in a loop that has one, and no frames beside it", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => scon(ref(x), call("f", LIST, ref(t), ref(k))));
  const loop = run().res!.loop;
  d.body = { ...loop, buffer: undefined };
  expect(validate(u)).toEqual(["f: a Jump that writes pieces in a Loop without a buffer"]);
  d.body = { ...loop, frames: { r: fresh(u, "$r", LIST), sites: [{ saved: [], hole: nil }] } };
  expect(validate(u)).toEqual(["f: a Loop with a buffer and frames"]);
  // a piece is a part of the Jump: a copy of the loop keeps it
  d.body = loop;
  expect(nodeShow(clone(u, loop))).toContain("(pieces (char x#");
});

test("loops: a Match of one arm on the bound call tests nothing; a Fail is an end without the call", () => {
  const u = unit();
  const r = fresh(u, "r", LIST);
  const { run } = walk(u, (x, t, _xs, k) => lets(r, call("f", LIST, ref(t), ref(k)), { $: "Match", on: ref(r), arms: [{ pat: { k: "default" }, body: scon(ref(x), ref(r)) }], ty: LIST }), { $: "Fail", ty: LIST });
  const { res, fwd } = run();
  expect(fwd).toEqual(["applied, the pieces in front of its call of itself are written forward into a buffer, in a loop"]);
  expect(nodeShow(res!.loop.arms[0]!.body)).not.toContain("r#");
});

test("loops: no buffer when the call is in its own arguments or in a piece, when a second call is bound, or when an end fails with one bound", () => {
  const cases: [string, (x: Var, t: Var, k: Var, u: Unit) => Node, string][] = [
    ["in its own arguments", (x, t, k) => scon(ref(x), call("f", LIST, call("f", LIST, ref(t), ref(k)), ref(k))), "a value it returns uses its call of itself other than as the string after characters and strings in front of it"],
    ["in a piece", (_x, t, k) => prim("append", LIST, call("f", LIST, ref(t), ref(k)), call("f", LIST, ref(t), ref(k))), "a value it returns uses its call of itself other than as the string after characters and strings in front of it"],
    ["a second bound call", (x, t, k, u) => ((r, q) => lets(r, call("f", LIST, ref(t), ref(k)), lets(q, scon(ref(x), call("f", LIST, ref(t), ref(k))), scon(ref(x), ref(r)))))(fresh(u, "r", LIST), fresh(u, "q", LIST)), "q is bound to a call of itself while r holds another"],
    ["a second call at an end", (x, t, k, u) => ((r) => lets(r, call("f", LIST, ref(t), ref(k)), scon(ref(x), call("f", LIST, ref(t), ref(k)))))(fresh(u, "r", LIST)), "a value it returns calls itself again while r holds a call of itself"],
    ["an end that fails", (x, t, k, u) => ((r) => lets(r, call("f", LIST, ref(t), ref(k)), prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), scon(ref(x), ref(r)), { $: "Fail", ty: LIST })))(fresh(u, "r", LIST)), "on some path a value it returns does not end in r, the call of itself bound to it"],
  ];
  for (const [what, step, why] of cases) {
    const u = unit();
    const { run } = walk(u, (x, t, _xs, k) => step(x, t, k, u));
    const { res, fwd } = run();
    expect(fwd, what).toEqual([`declined: ${why}`]);
    expect(res?.kind, what).not.toBe("buffer");
  }
});

test("loops: a def that was a loop keeps its own Jump, which writes nothing; a loop of several defs is told of both passes", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), scon(ref(x), call("f", LIST, ref(t), ref(k))), nil));
  const params = d.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty) }));
  const first = clone(u, d.body!, new Map(d.params.map((p, i) => [p.v, params[i]!.v])));
  // its first end is the loop's next round already
  const own: Node = { $: "Jump", to: 0, args: params.map((p) => ref(p.v)), ty: LIST };
  const body = first.$ === "Match" ? { ...first, arms: [{ pat: first.arms[0]!.pat, body: own }, first.arms[1]!] } : first;
  d.body = { $: "Loop", arms: [{ params, body }], entry: 0, inits: d.params.map((p) => ref(p.v)), ty: LIST };
  const { res } = run();
  expect([res!.kind, res!.was]).toEqual(["buffer", true]);
  expect(jumpsOf(res!.loop.arms[0]!.body).map((j) => j.pieces?.length)).toEqual([undefined, 1]);

  const v = unit();
  const w = walk(v, (x, t, _xs, k) => scon(ref(x), call("f", LIST, ref(t), ref(k))));
  const ps = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty) }));
  const qs = w.d.params.map((p) => ({ v: fresh(v, p.v.hint, p.v.ty) }));
  w.d.body = {
    $: "Loop",
    arms: [
      { params: ps, body: clone(v, w.d.body!, new Map(w.d.params.map((p, i) => [p.v, ps[i]!.v]))) },
      { params: qs, body: nil },
    ],
    entry: 0,
    inits: w.d.params.map((p) => ref(p.v)),
    ty: LIST,
  };
  const r = w.run();
  expect([r.res, r.fwd, r.said]).toEqual([null, ["declined: it is part of a loop that runs several defs"], ["declined: it is part of a loop that runs several defs"]]);
});

const listMatch = (on: Node, empty: Node, other: Node): Node => ({
  $: "Match",
  on,
  arms: [
    { pat: { k: "ctor", ctor: "Nil", fields: [] }, body: empty },
    { pat: { k: "default" }, body: other },
  ],
  ty: other.ty,
});
const listResult = (r: Var): Node => prim(P.the, LIST, { $: "Lit", value: "list", ty: { k: "any" } }, ref(r));

test("loops: a bound call leaves an ends frame for the value after the binding", () => {
  const u = unit();
  const v = fresh(u, "v", LIST);
  const { run } = walk(u, (x, t, _xs, k) => lets(v, call("f", LIST, ref(t), ref(k)), cons(ref(x), ref(v))));
  const { res } = run();
  const { arms, frames } = res!.loop;
  const [j] = jumpsOf(arms[0]!.body);
  expect(j).toMatchObject({ to: 0, frame: 0 });
  expect(j!.args.map((a) => a.$ === "Var" && a.v.hint)).toEqual(["t", "k"]);
  const x = frames!.sites[0]!.saved[0]!;
  expect(x.hint).toBe("x");
  expect(frames!.sites).toEqual([{ ends: true, saved: [x], hole: lets(v, listResult(frames!.r), cons(ref(x), ref(v))) }]);
});

test("loops: an ends frame saves the arguments of a tail Jump in its Match", () => {
  const u = unit();
  const v = fresh(u, "v", LIST);
  const { d, run } = walk(u, (_x, t, _xs, k) => lets(v, call("f", LIST, ref(t), ref(k)), listMatch(ref(v), call("f", LIST, ref(t), ref(k)), ref(v))));
  const { res } = run();
  const loop = res!.loop;
  const { arms, frames } = loop;
  const [j] = jumpsOf(arms[0]!.body);
  const site = frames!.sites[0]!;
  expect(site.ends).toBe(true);
  expect(site.saved.map((s) => s.hint)).toEqual(["t", "k"]);
  expect(site.hole).toEqual(lets(v, listResult(frames!.r), listMatch(ref(v), { $: "Jump", to: 0, args: site.saved.map(ref), ty: LIST }, ref(v))));
  expect(j).toEqual({ $: "Jump", to: 0, args: site.saved.map(ref), ty: LIST, frame: 0 });
  // Replacing a child of the Loop must keep the hole a valid round end.
  const rebuilt = withChildren(loop, [...children(loop).slice(0, -1), { ...site.hole }]);
  if (rebuilt.$ !== "Loop") throw new Error("expected a Loop");
  expect(rebuilt.frames!.sites[0]!.ends).toBe(true);
  d.body = rebuilt;
  expect(validate(u)).toEqual([]);
});

test("loops: a frame saves what the next frame needs unless the rest binds it", () => {
  const u = unit();
  const [v, w] = [fresh(u, "v", LIST), fresh(u, "w", LIST)];
  const { run } = walk(u, (x, t, _xs, k) => {
    const finish = listMatch(ref(v), ref(w), cons(ref(x), ref(w)));
    return lets(v, call("f", LIST, ref(t), ref(k)), lets(w, call("f", LIST, ref(v), ref(k)), finish));
  });
  const { res } = run();
  const { arms, frames } = res!.loop;
  const [outerJump] = jumpsOf(arms[0]!.body);
  const outer = frames!.sites[outerJump!.frame!]!;
  const [innerJump] = jumpsOf(outer.hole);
  const inner = frames!.sites[innerJump!.frame!]!;
  const x = inner.saved[1]!;
  expect(x.hint).toBe("x");
  expect(frames!.sites).toHaveLength(2);
  expect(innerJump!.frame).not.toBe(outerJump!.frame);
  expect(inner).toEqual({ ends: true, saved: [v, x], hole: lets(w, listResult(frames!.r), listMatch(ref(v), ref(w), cons(ref(x), ref(w)))) });
  const k = arms[0]!.params[1]!.v;
  expect(outer).toEqual({ ends: true, saved: [k, x], hole: lets(v, listResult(frames!.r), { $: "Jump", to: 0, args: [ref(v), ref(k)], ty: LIST, frame: innerJump!.frame }) });
});

test("loops: a strict make in a binding reads r where the call was and saves its other operand", () => {
  const u = unit();
  const v = fresh(u, "v", LIST);
  const { run } = walk(u, (x, t, _xs, k) => lets(v, cons(ref(x), call("f", LIST, ref(t), ref(k))), ref(v)));
  const { res } = run();
  const frames = res!.loop.frames!;
  const x = frames.sites[0]!.saved[0]!;
  expect(x.hint).toBe("x");
  expect(frames.sites).toEqual([{ ends: true, saved: [x], hole: lets(v, cons(ref(x), listResult(frames.r)), ref(v)) }]);
});

test("loops: a loop giving several values leaves a Let alone", () => {
  const u = unit();
  const vv: Ty = { k: "values", of: [LIST, U32] };
  const v = fresh(u, "v", LIST);
  const [a, b] = [fresh(u, "a", LIST), fresh(u, "b", U32)];
  const end: Node = { $: "Values", vals: [nil, { $: "Lit", value: 0, ty: U32 }], ty: vv };
  const { d, run } = walk(
    u,
    (_x, t, _xs, k) => {
      const val: Node = { $: "BindValues", vars: [a, b], val: call("f", vv, ref(t), ref(k)), body: ref(a), ty: LIST };
      return lets(v, val, call("f", vv, ref(v), ref(k)));
    },
    end,
    vv,
  );
  const { res } = run();
  expect([res!.jumps, res!.calls]).toEqual([1, 1]);
  expect(res!.loop.frames).toBeUndefined();

  // A direct several-value call in a Let is not valid machine IR; exercise the pass's guard in isolation.
  d.body = lets(v, call("f", vv, ...d.params.map((p) => ref(p.v))), end);
  const said: string[] = [];
  expect(toLoop(u, d, (_pass, text) => said.push(text), ops)).toBeNull();
  expect(said).toEqual(["declined: no value it returns and no name bound on the way to one holds a call of itself: each call left is in an argument of the next round, or gives several values"]);
});

test("loops: a copy of a loop whose frame saves what another frame's rest binds is in scope, and keeps its ends", () => {
  // def f(n): v = f(n); w = f(n); v  -- the inner frame saves v, which the outer frame's rest binds
  const u = unit();
  const [n, v, w] = [fresh(u, "n", U32), fresh(u, "v", U32), fresh(u, "w", U32)];
  const self = (): Node => call("f", U32, ref(n));
  const d: Def = { id: "f", module: "m", params: [{ v: n }], ret: U32, body: lets(v, self(), lets(w, self(), ref(v))), loop: [], inline: "no", origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  const loop = toLoop(u, d, () => {}, ops)!.loop;
  d.body = loop;
  expect(validate(u)).toEqual([]);
  const copy = clone(u, loop);
  if (copy.$ !== "Loop" || !copy.frames) throw new Error("expected a loop with frames");
  d.body = copy;
  expect(validate(u)).toEqual([]);
  expect(copy.frames.sites.map((s) => s.ends)).toEqual([true, true]);
  // what the copy saves is what the copy binds
  const saved = copy.frames.sites.flatMap((s) => s.saved);
  expect(saved.length).toBeGreaterThan(0);
  for (const s of saved) expect(loop.frames!.sites.flatMap((x) => x.saved)).not.toContain(s);
});

test("loops: a loop inside the rest of a round keeps its own Jumps and frames", () => {
  // def f(n): v = f(n); <a loop with a frame of its own, started with v>
  const u = unit();
  const [n, v, p, r] = [fresh(u, "n", U32), fresh(u, "v", U32), fresh(u, "p", U32), fresh(u, "$r", U32)];
  const inner: Node = { $: "Loop", entry: 0, inits: [ref(v)], ty: U32, arms: [{ params: [{ v: p }], body: { $: "Jump", to: 0, args: [ref(p)], ty: U32, frame: 0 } }], frames: { r, sites: [{ saved: [], hole: ref(r) }] } };
  const d: Def = { id: "f", module: "m", params: [{ v: n }], ret: U32, body: lets(v, call("f", U32, ref(n)), inner), loop: [], inline: "no", origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  const res = toLoop(u, d, () => {}, ops)!;
  d.body = res.loop;
  expect(validate(u)).toEqual([]);
  // one site, the outer loop's: it saves nothing, since the inner loop's frame is not its own
  expect(res.loop.frames!.sites.map((s) => [s.ends, s.saved])).toEqual([[true, []]]);
});

test("loops: a call in what a choice tests first is in a hole; one in what the test chooses is not", () => {
  const test = (c: Node): Node => prim("eq", BOOL, c, nil);
  const found: [string, (x: Var, t: Var, k: Var) => Node][] = [
    ["the test of a Bool.pick", (x, t, k) => prim(P.if, LIST, test(call("f", LIST, ref(t), ref(k))), cons(ref(x), nil), nil)],
    ["the first of an and under it", (x, t, k) => prim(P.if, LIST, prim(P.and, BOOL, test(call("f", LIST, ref(t), ref(k))), prim("eq", BOOL, ref(x), ref(k))), cons(ref(x), nil), nil)],
    ["the first of an or under it", (x, t, k) => prim(P.if, LIST, prim(P.or, BOOL, test(call("f", LIST, ref(t), ref(k))), prim("eq", BOOL, ref(x), ref(k))), cons(ref(x), nil), nil)],
  ];
  for (const [what, value] of found) {
    const u = unit();
    const v = fresh(u, "v", LIST);
    const { run } = walk(u, (x, t, _xs, k) => lets(v, value(x, t, k), cons(ref(x), ref(v))));
    const { res } = run();
    const sites = res!.loop.frames!.sites;
    expect(sites.length, what).toBe(1);
    expect(sites[0]!.ends, what).toBe(true);
    // r is where the call was, and no call of the def is left
    expect(nodeShow(sites[0]!.hole), what).toContain("$r");
    expect(res!.calls, what).toBe(0);
  }
  const left: [string, (x: Var, t: Var, k: Var) => Node][] = [
    ["the second of an and", (x, t, k) => prim(P.if, LIST, prim(P.and, BOOL, prim("eq", BOOL, ref(x), ref(k)), test(call("f", LIST, ref(t), ref(k)))), cons(ref(x), nil), nil)],
    ["a side of a Bool.pick", (x, t, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), call("f", LIST, ref(t), ref(k)), nil)],
  ];
  for (const [what, value] of left) {
    const u = unit();
    const v = fresh(u, "v", LIST);
    const { d, run } = walk(u, (x, t, _xs, k) => lets(v, value(x, t, k), cons(ref(x), ref(v))));
    const before = d.body;
    const { res } = run();
    expect(res, what).toBeNull();
    expect(d.body, what).toBe(before);
  }
});

test("loops: a Bool.pick that goes round at an end on a test that holds a call: the choice is the frame's rest", () => {
  const u = unit();
  const { run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, call("f", LIST, ref(t), ref(k)), nil), call("f", LIST, ref(t), ref(x)), nil));
  const { res } = run();
  expect([res!.jumps, res!.calls]).toEqual([2, 0]);
  const sites = res!.loop.frames!.sites;
  expect(sites.map((s) => s.ends)).toEqual([true]);
  // the rest is the choice: r in its test, the next round with no frame at one end
  const rest = sites[0]!.hole;
  if (rest.$ !== "Match") throw new Error("expected the choice as a Match");
  expect(nodeShow(rest.on)).toContain("$r");
  expect(jumpsOf(rest).map((j) => j.frame)).toEqual([undefined]);
  // the frame saves what the next round's arguments read
  expect(sites[0]!.saved.map((v) => v.hint).sort()).toEqual(["t", "x"]);
});

// ---- Cell loops: every frame's hole a list cell in front of r ----

const kindOf = (res: ReturnType<typeof toLoop>): [string | undefined, boolean, boolean] => [res?.kind, res?.loop.cells === true, res?.loop.frames !== undefined];

test("cells: a call of itself in the tail of a cons is a Jump with a cell, in a loop with no frames", () => {
  const u = unit();
  // pick(x == k, f(t, k), cons(x + k, f(t, k))): one Jump without a cell, one with
  const { run } = walk(u, (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), call("f", LIST, ref(t), ref(k)), cons(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k)))));
  const { res, said } = run();
  expect(said).toEqual([]);
  expect(kindOf(res)).toEqual(["cells", true, false]);
  expect([res!.jumps, res!.calls, res!.was]).toEqual([2, 0, false]);
  const kk = res!.loop.arms[0]!.params[1]!.v.id;
  const js = jumpsOf(res!.loop.arms[0]!.body);
  expect(js.map((j) => j.frame)).toEqual([undefined, undefined]);
  // the cell's value is computed in the round, before the arguments: it is the Jump's first part
  expect(js.map(nodeShow)).toEqual([`(jump 0 t#3 k#${kk})`, `(jump 0 (cell (prim add x#2 k#${kk})) t#3 k#${kk})`]);
  expect(nodeShow(children(js[1]!)[0]!)).toBe(`(prim add x#2 k#${kk})`);
  // a loop with cells is done: it is not made again
  expect(run().res).toBeNull();
});

test("cells: a declared type around the cell or around the call does not hide it", () => {
  const listTy = (n: Node): Node => prim(P.the, LIST, { $: "Lit", value: "list", ty: { k: "any" } }, n);
  for (const step of [(x: Var, t: Var, k: Var) => listTy(cons(ref(x), call("f", LIST, ref(t), ref(k)))), (x: Var, t: Var, k: Var) => cons(ref(x), listTy(call("f", LIST, ref(t), ref(k))))]) {
    const u = unit();
    const { run } = walk(u, (x, t, _xs, k) => step(x, t, k));
    const { res } = run();
    expect(kindOf(res)).toEqual(["cells", true, false]);
    expect(nodeShow(jumpsOf(res!.loop.arms[0]!.body)[0]!)).toStartWith("(jump 0 (cell x#2) t#3 k#");
  }
});

test("cells: a call under a binding in the tail: the cell's value is bound first, as it is written first", () => {
  const u = unit();
  const v = fresh(u, "v", U32);
  // cons(x + k, (v = k + 1; f(t, v)))
  const { run } = walk(u, (x, t, _xs, k) => cons(prim("add", U32, ref(x), ref(k)), lets(v, prim("add", U32, ref(k), { $: "Lit", value: 1, ty: U32 }), call("f", LIST, ref(t), ref(v)))));
  const { res } = run();
  expect(kindOf(res)).toEqual(["cells", true, false]);
  const text = nodeShow(res!.loop.arms[0]!.body).replace(/#\d+/g, "");
  expect(text).toContain("(let ($fl0 u32) (prim add x k) (let (v u32) (prim add k 1) (jump 0 (cell $fl0) t v)))");
});

test("cells: anything but a cons in front of r at every site with a frame and one value stays a frame loop", () => {
  const vv: Ty = { k: "values", of: [LIST, U32] };
  const cases: [string, (x: Var, t: Var, xs: Var, k: Var, u: Unit) => Node, Node?, Ty?][] = [
    ["another constructor", (x, t, _xs, k) => box(ref(x), call("f", LIST, ref(t), ref(k)))],
    ["a cons at one site and another constructor at the other", (x, t, _xs, k) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), call("f", LIST, ref(t), ref(k))), box(ref(x), call("f", LIST, ref(t), ref(k))))],
    ["a cons in front of a cons in front of r", (x, t, _xs, k) => cons(ref(x), cons(ref(k), call("f", LIST, ref(t), ref(k))))],
    ["a cons at one site and a bound call (an ends site) at the other", (x, t, _xs, k, u) => ((v) => prim(P.if, LIST, prim("eq", BOOL, ref(x), ref(k)), cons(ref(x), call("f", LIST, ref(t), ref(k))), lets(v, call("f", LIST, ref(t), ref(k)), cons(ref(x), ref(v)))))(fresh(u, "v", LIST))],
    ["a cell's value that calls the def", (x, t, xs, k) => cons(prim("len", U32, call("f", LIST, ref(xs), ref(x))), call("f", LIST, ref(t), ref(k)))],
    [
      "several values",
      (x, t, _xs, k, u) => ((a, b): Node => ({ $: "BindValues", vars: [a, b], val: call("f", vv, ref(t), ref(k)), body: { $: "Values", vals: [cons(ref(x), ref(a)), ref(b)], ty: vv }, ty: vv }))(fresh(u, "a", LIST), fresh(u, "b", U32)),
      { $: "Values", vals: [nil, { $: "Lit", value: 0, ty: U32 }], ty: vv },
      vv,
    ],
  ];
  for (const [what, step, end, ret] of cases) {
    const u = unit();
    const { run } = walk(u, (x, t, xs, k) => step(x, t, xs, k, u), end, ret);
    const { res } = run();
    expect(kindOf(res), what).toEqual(["frames", false, true]);
  }
});

test("cells: the validator refuses a loop with cells of several values, a cell outside one, and cells beside frames or a buffer", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => cons(ref(x), call("f", LIST, ref(t), ref(k))));
  const loop = run().res!.loop;
  const vv: Ty = { k: "values", of: [LIST, U32] };
  d.body = { ...loop, ty: vv };
  expect(validate(u)).toContain("f: a Loop with cells that gives several values");
  d.body = { ...loop, cells: undefined };
  expect(validate(u)).toEqual(["f: a Jump that makes a cell in a Loop without cells"]);
  d.body = { ...loop, frames: { r: fresh(u, "$r", LIST), sites: [{ saved: [], hole: nil }] } };
  expect(validate(u)).toEqual(["f: a Loop with cells and frames"]);
  d.body = { ...loop, buffer: true };
  expect(validate(u)).toEqual(["f: a Loop with cells and a buffer"]);
  d.body = loop;
  expect(validate(u)).toEqual([]);
});

test("cells: a cons in front of r in a def whose result is no List (a type that depends on an argument: List on one arm, U32 on the other) stays a frame loop", () => {
  const u = unit();
  // f(xs, k) = match xs: Nil -> 42; x <> t -> x <> f(t, k), with the result erased to any
  const { run } = walk(u, (x, t, _xs, k) => cons(ref(x), call("f", LIST, ref(t), ref(k))), { $: "Lit", value: 42, ty: U32 }, ANY);
  const { res } = run();
  expect(kindOf(res)).toEqual(["frames", false, true]);
  expect(res!.loop.ty).toEqual(ANY);
});

test("cells: the validator refuses a loop with cells that gives no List", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => cons(ref(x), call("f", LIST, ref(t), ref(k))));
  const loop = run().res!.loop;
  expect(loop.cells).toBe(true);
  for (const ty of [ANY, U32]) {
    d.body = { ...loop, ty };
    expect(validate(u)).toContain("f: a Loop with cells that gives no List");
  }
  d.body = loop;
  expect(validate(u)).toEqual([]);
});

test("cells: the dump shows the loop's cells and the Jump's cell, and a copy or a rebuild keeps them", () => {
  const u = unit();
  const { d, run } = walk(u, (x, t, _xs, k) => cons(prim("add", U32, ref(x), ref(k)), call("f", LIST, ref(t), ref(k))));
  const loop = run().res!.loop;
  const text = nodeShow(loop);
  expect(text).toContain("(cells)");
  expect(text).toMatch(/\(jump 0 \(cell \(prim add x#2 k#\d+\)\) t#3 k#\d+\)/);
  // the same tree over its own children is the same tree
  expect(nodeShow(withChildren(loop, children(loop)))).toBe(text);
  // a copy has variables of its own, and the same shape
  const copy = clone(u, loop);
  expect(nodeShow(copy).replace(/#\d+/g, "")).toBe(text.replace(/#\d+/g, ""));
  d.body = lets(fresh(u, "unused", LIST), loop, copy);
  expect(validate(u)).toEqual([]);
});

test("cells: the builder leaves a loop with cells alone", () => {
  const u = unit();
  const [n, acc] = [fresh(u, "n", U32), fresh(u, "acc", LIST)];
  const next = prim("add", U32, ref(n), { $: "Lit", value: 1, ty: U32 });
  const loop: Extract<Node, { $: "Loop" }> = { $: "Loop", arms: [{ params: [n, acc].map((v) => ({ v })), body: { $: "Jump", to: 0, args: [next, scon(ref(n), ref(acc))], ty: LIST, cell: ref(n) } }], entry: 0, inits: [{ $: "Lit", value: 65, ty: U32 }, nil], ty: LIST, cells: true };
  const said: string[] = [];
  expect(
    toBuilder(
      u,
      loop,
      (s) => said.push(s),
      (k, v) => v?.hint ?? String(k),
      ops,
    ),
  ).toBeNull();
  expect(said).toEqual(["declined: parameter acc: its loop has variables of its own or more than one form: another pass (Heap Frames, Forward String) made it"]);
});
