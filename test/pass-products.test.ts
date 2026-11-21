import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Def, Node, Unit, Var } from "../src/ir/node.ts";
import { BOOL, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { products } from "../src/pass/products.ts";
import type { ProdDef } from "../src/pass/products.ts";
import { suffix } from "../src/pass/sig.ts";

// A pair of two U32; W{hi, lo}, a Data record; a pair of an U32 and a W; V{a, b}, a Data record of two W.
const PP: Ty = { k: "pair", a: U32, b: U32, lin: false };
const W: Ty = { k: "adt", id: "W", args: [] };
const PW: Ty = { k: "pair", a: U32, b: W, lin: false };
const V: Ty = { k: "adt", id: "V", args: [] };
function unit(): Unit {
  const u = unitNew();
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.types.set("Sigma", { id: "Sigma", module: "m", kind: "data", params: 2, ctors: ["Tuple"] });
  u.ctors.set("Tuple", { id: "Tuple", type: "Sigma", rep: "native", fields: [{ name: "fst", ty: { k: "any" } }, { name: "snd", ty: { k: "any" } }] });
  u.types.set("W", { id: "W", module: "m", kind: "data", params: 0, ctors: ["W"] });
  u.ctors.set("W", { id: "W", type: "W", rep: "struct", fields: [{ name: "hi", ty: U32 }, { name: "lo", ty: U32 }] });
  u.types.set("V", { id: "V", module: "m", kind: "data", params: 0, ctors: ["V"] });
  u.ctors.set("V", { id: "V", type: "V", rep: "struct", fields: [{ name: "a", ty: W }, { name: "b", ty: W }] });
  return u;
}
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const make = (ctor: string, ty: Ty, ...args: Node[]): Node => ({ $: "Make", ctor, args, ty, data: true });
const arm = (ctor: string, fields: Var[], body: Node): Arm => ({ pat: { k: "ctor", ctor, fields }, body });
const match = (on: Var, arms: Arm[]): Node => ({ $: "Match", on: ref(on), arms, ty: arms[0]!.body.ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const jump = (ty: Ty, ...args: Node[]): Node => ({ $: "Jump", to: 0, args, ty });
const let_ = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const zero = (on: Var, then: Node, pred: Var, other: Node): Node => ({ $: "Match", on: ref(on), num: "U32", arms: [{ pat: { k: "lit", value: 0 }, body: then }, { pat: { k: "default" }, body: let_(pred, prim("-", ref(on), lit(1)), other) }], ty: then.ty }) as Node;

type In = { id: string; params: Var[]; ret: Ty; body: Node; loop?: boolean; lazy?: boolean[]; with?: string[] };
// The pass over the defs; its bodies and twins as defs of the unit, validated. What each def and twin became, and the notes.
function run(u: Unit, ins: In[], unsafe: (a: Node) => boolean = () => false): { show: (id: string) => string; twins: string[]; notes: string[] } {
  const defs: ProdDef[] = ins.map((d) => ({ id: d.id, params: d.params, ret: d.ret, body: d.body, loop: d.loop ? [d.id] : (d.with ?? []), lazy: d.lazy ?? d.params.map(() => false) }));
  const def = (k: string, ps: Var[], lazy: readonly boolean[], ret: Ty, b: Node, loop: readonly string[]): Def => ({ id: k, module: "m", params: ps.map((v, i) => ({ v, mode: lazy[i] ? "lazy" : "strict" })), ret, body: b, loop: [...loop], inline: "no", origin: { def: k, file: "m.bend", line: 1, variant: null } });
  const pr = products(u, defs, { pairPrim: (n) => n.$ === "Prim" && n.op === "divmod", pick: (n) => n.$ === "Prim" && n.op === ":if", safe: (a) => !unsafe(a), fn: (d, sig) => d + (sig ? suffix(sig) : ""), local: (v) => v.hint });
  for (const d of defs) u.defs.set(d.id, def(d.id, [...d.params], d.lazy, d.ret, pr.bodies.get(d.id)!, d.loop));
  for (const t of pr.twins.values()) u.defs.set(t.id, def(t.id, t.params, t.lazy, t.ret, t.body, defs.find((d) => d.id === t.of)!.loop.length > 0 ? [t.id] : []));
  expect(validate(u)).toEqual([]);
  const names = new Map([...pr.twins.values()].map((t) => [t.id, t.of + suffix(t.sig)]));
  return {
    show: (id) => {
      const k = [...names].find(([, n]) => n === id)?.[0] ?? id;
      return nodeShow(u.defs.get(k)!.body!).replace(/#\d+/g, "");
    },
    twins: [...names.values()].sort(),
    notes: pr.notes.map((n) => `${n.def}: ${n.text}`),
  };
}

test("products: a call that makes the argument of a parameter only read apart calls a twin that takes the parts; the def stays", () => {
  const u = unit();
  const [r, a, b, x] = [fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "x", U32)];
  const out = run(u, [
    { id: "sum", params: [r], ret: U32, body: match(r, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))]) },
    { id: "use", params: [x], ret: U32, body: call("sum", U32, make("Tuple", PP, ref(x), lit(1))) },
  ]);
  expect(out.twins).toEqual(["sum$s0"]);
  expect(out.show("use")).toBe("(call sum$s0 x 1)");
  expect(out.show("sum$s0")).toBe("(prim + r$f r$s)");
  expect(out.show("sum")).toBe("(match r ((Tuple (a u32) (b u32)) (prim + a b)))");
  expect(out.notes).toContain("sum: applied, twin sum$s0 takes r apart");
});

test("products: a parameter used whole stays whole, and the note says where", () => {
  const u = unit();
  const [r, a, b, x] = [fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "x", U32)];
  const out = run(u, [
    { id: "keep", params: [r], ret: U32, body: match(r, [arm("Tuple", [a, b], prim("store", ref(r), ref(a)))]) },
    { id: "use", params: [x], ret: U32, body: call("keep", U32, make("Tuple", PP, ref(x), lit(1))) },
  ]);
  expect(out.twins).toEqual([]);
  expect(out.show("use")).toBe("(call keep (make Tuple x 1))");
  expect(out.notes).toEqual(["keep: declined: parameter r: it is used whole in the operation store"]);
});

test("products: a result made at the body's end and taken apart by the caller comes as values", () => {
  const u = unit();
  const [x, y, z, p, a, b] = [fresh(u, "x", U32), fresh(u, "y", U32), fresh(u, "z", U32), fresh(u, "p", PP), fresh(u, "a", U32), fresh(u, "b", U32)];
  const out = run(u, [
    { id: "mk", params: [x], ret: PP, body: make("Tuple", PP, ref(x), prim("+", ref(x), lit(1))) },
    { id: "use", params: [y], ret: U32, body: let_(p, call("mk", PP, ref(y)), match(p, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))])) },
    // the result handed on whole: the def itself is called
    { id: "pass", params: [z], ret: PP, body: call("mk", PP, ref(z)) },
  ]);
  expect(out.twins).toEqual(["mk$mv"]);
  expect(out.show("mk$mv")).toMatch(/^\(let \(\S* u32\) \(prim \+ x 1\) \(values x \S+\)\)$|^\(values x \(prim \+ x 1\)\)$/);
  expect(out.show("use")).toBe("(bind-values ((p$f u32) (p$s u32)) (call mk$mv y) (prim + p$f p$s))");
  expect(out.show("pass")).toBe("(call mk z)");
});

test("products: a part handed on to the result is given as deep as it is read; a loop over it keeps every part in a slot", () => {
  const u = unit();
  const [v, a, b, m] = [fresh(u, "v", V), fresh(u, "a", W), fresh(u, "b", W), fresh(u, "m", U32)];
  const [w, hi, lo, k] = [fresh(u, "w", W), fresh(u, "hi", U32), fresh(u, "lo", U32), fresh(u, "k", U32)];
  const [n, acc, p, va, vb, h2, l2, h3, l3] = [fresh(u, "n", U32), fresh(u, "acc", V), fresh(u, "p", U32), fresh(u, "va", W), fresh(u, "vb", W), fresh(u, "h2", U32), fresh(u, "l2", U32), fresh(u, "h3", U32), fresh(u, "l3", U32)];
  const out = run(u, [
    // round(w, k) = W{hi + k, lo}
    { id: "round", params: [w, k], ret: W, body: match(w, [arm("W", [hi, lo], make("W", W, prim("+", ref(hi), ref(k)), ref(lo)))]) },
    // lane(v, m) = V{b, round(a, m)}: b goes on as it is
    { id: "lane", params: [v, m], ret: V, body: match(v, [arm("V", [a, b], make("V", V, ref(b), call("round", W, ref(a), ref(m))))]) },
    // fold(n, acc): 0 -> the sum of acc's four words; else fold(n - 1, lane(acc, n))
    {
      id: "fold",
      params: [n, acc],
      ret: U32,
      loop: true,
      body: zero(n, match(acc, [arm("V", [va, vb], match(va, [arm("W", [h2, l2], match(vb, [arm("W", [h3, l3], prim("+", ref(h2), ref(l2), ref(h3), ref(l3)))]))]))]), p, jump(U32, ref(p), call("lane", V, ref(acc), ref(n)))),
    },
  ]);
  const twin = out.twins.find((t) => t.startsWith("fold$"))!;
  // every word of acc is a parameter of the loop's twin, and no round of it makes a record
  expect(u.defs.get([...u.defs.keys()].find((k2) => k2 !== "fold" && k2.startsWith("fold"))!)!.params.length).toBe(5);
  expect(out.show(twin)).not.toContain("(make ");
  expect(out.show(twin)).toContain("(jump 0 ");
  // lane's twin hands b's two words on and takes round's as values
  const lane = out.twins.find((t) => t.startsWith("lane$s0") && t.includes("$mv"))!;
  expect(out.show(lane)).not.toContain("(make ");
  expect(out.show(lane)).toMatch(/\(values v\$b\$hi v\$b\$lo /);
  // the def goes on in the twin from its first round
  expect(out.show("fold")).toContain(`(call ${twin} `);
});

test("products: an arm that does not read a part says nothing of how deep it is read", () => {
  const u = unit();
  const [n, r, x, w, x2, w2, hi, lo, p, y] = [fresh(u, "n", U32), fresh(u, "r", PW), fresh(u, "x", U32), fresh(u, "w", W), fresh(u, "x2", U32), fresh(u, "w2", W), fresh(u, "hi", U32), fresh(u, "lo", U32), fresh(u, "p", U32), fresh(u, "y", U32)];
  const out = run(u, [
    // f(n, r): 0 -> (x, _) = r; x.  else -> (x2, w2) = r; W{hi, lo} = w2; hi + lo + x2
    { id: "f", params: [n, r], ret: U32, body: zero(n, match(r, [arm("Tuple", [x, w], ref(x))]), p, match(r, [arm("Tuple", [x2, w2], match(w2, [arm("W", [hi, lo], prim("+", ref(hi), ref(lo), ref(x2)))]))])) },
    { id: "use", params: [y], ret: U32, body: call("f", U32, ref(y), make("Tuple", PW, ref(y), make("W", W, ref(y), lit(2)))) },
  ]);
  expect(out.twins).toEqual(["f$s1s"]);
  expect(out.show("use")).toBe("(call f$s1s y y y 2)");
});

test("products: a product made, bound and only read apart is not made", () => {
  const u = unit();
  const [x, q, w, hi, lo] = [fresh(u, "x", U32), fresh(u, "q", W), fresh(u, "w", W), fresh(u, "hi", U32), fresh(u, "lo", U32)];
  const out = run(u, [
    { id: "sum", params: [w], ret: U32, body: match(w, [arm("W", [hi, lo], prim("+", ref(hi), ref(lo)))]) },
    // g(x): q = W{x, 1}; sum(q) + sum(q)
    { id: "g", params: [x], ret: U32, body: let_(q, make("W", W, ref(x), lit(1)), prim("+", call("sum", U32, ref(q)), call("sum", U32, ref(q)))) },
  ]);
  expect(out.show("g")).toBe("(prim + (call sum$s0 x 1) (call sum$s0 x 1))");
});

test("products: an argument for a parameter that may hold a thunk is taken apart only when evaluating it early is safe", () => {
  const go = (unsafe: boolean) => {
    const u = unit();
    const [n, r, a, b, x] = [fresh(u, "n", U32), fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "x", U32)];
    const p = fresh(u, "p", U32);
    return run(
      u,
      [
        { id: "f", params: [n, r], ret: U32, lazy: [false, true], body: zero(n, lit(0), p, match(r, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))])) },
        { id: "use", params: [x], ret: U32, body: call("f", U32, ref(x), make("Tuple", PP, prim("div", lit(1), ref(x)), lit(1))) },
      ],
      (a2) => unsafe && nodeShow(a2).includes("div"),
    );
  };
  expect(go(false).twins).toEqual(["f$s1"]);
  expect(go(true).twins).toEqual([]);
  expect(go(true).show("use")).toBe("(call f x (make Tuple (prim div 1 x) 1))");
});

test("products: a def in a loop of several defs keeps its parameters whole", () => {
  const u = unit();
  const [r, a, b, x, q] = [fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "x", U32), fresh(u, "q", U32)];
  const out = run(u, [
    { id: "even", params: [r], ret: U32, with: ["even", "odd"], body: match(r, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))]) },
    { id: "odd", params: [q], ret: U32, with: ["even", "odd"], body: ref(q) },
    { id: "use", params: [x], ret: U32, body: call("even", U32, make("Tuple", PP, ref(x), lit(1))) },
  ]);
  expect(out.twins).toEqual([]);
  expect(out.notes).toEqual(["even: declined: parameter r: the def is in a loop of several defs"]);
});

test("products: a later end that makes a nested result enables a deeper result twin", () => {
  const u = unit();
  const [n, pred, x, hi, lo] = ["n", "pred", "x", "hi", "lo"].map((hint) => fresh(u, hint, U32));
  const [p, w] = [fresh(u, "p", PW), fresh(u, "w", W)];
  const whole: Node = { $: "Prim", op: "opaque-word", args: [ref(n)], ty: W };
  const out = run(u, [
    { id: "make-word", params: [n], ret: PW, body: zero(n, make("Tuple", PW, lit(0), whole), pred, make("Tuple", PW, ref(pred), make("W", W, ref(n), lit(1)))) },
    { id: "use", params: [], ret: U32, body: let_(p, call("make-word", PW, lit(2)), match(p, [arm("Tuple", [x, w], match(w, [arm("W", [hi, lo], prim("+", ref(x), ref(hi), ref(lo)))]))])) },
  ]);
  expect(out.show("use")).toBe("(bind-values ((p$f u32) (p$s$hi u32) (p$s$lo u32)) (call make-word$mvs 2) (prim + p$f p$s$hi p$s$lo))");
});

test("products: result twins propagate through calls to later defs", () => {
  const u = unit();
  const [x, y, a, b] = ["x", "y", "a", "b"].map((hint) => fresh(u, hint, U32));
  const p = fresh(u, "p", PP);
  const out = run(u, [
    { id: "forward", params: [x], ret: PP, body: call("pair", PP, ref(x)) },
    { id: "pair", params: [y], ret: PP, body: make("Tuple", PP, ref(y), lit(1)) },
    { id: "use", params: [], ret: U32, body: let_(p, call("forward", PP, lit(2)), match(p, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))])) },
  ]);
  expect(out.show("use")).toBe("(bind-values ((p$f u32) (p$s u32)) (call forward$mv 2) (prim + p$f p$s))");
  expect(out.show("forward$mv")).toBe("(call pair$mv x)");
});

test("products: a loop twin does not hop if that would drop an existing split", () => {
  const u = unit();
  const [n, pred, a0, a1, b0, b1] = ["n", "pred", "a0", "a1", "b0", "b1"].map((hint) => fresh(u, hint, U32));
  const [a, b, seed] = ["a", "b", "seed"].map((hint) => fresh(u, hint, PP));
  const out = run(u, [
    {
      id: "walk", params: [n, a, b], ret: U32, loop: true,
      body: zero(n, match(a, [arm("Tuple", [a0, a1], match(b, [arm("Tuple", [b0, b1], prim("+", ref(a0), ref(a1), ref(b0), ref(b1)))]))]), pred,
        jump(U32, ref(pred), { $: "Prim", op: "opaque-pair", args: [ref(pred)], ty: PP }, make("Tuple", PP, ref(pred), lit(1)))),
    },
    { id: "use", params: [seed], ret: U32, body: call("walk", U32, lit(2), make("Tuple", PP, lit(3), lit(4)), ref(seed)) },
  ]);
  expect(out.show("use")).toBe("(call walk$s1 2 3 4 seed)");
  // The next round makes b but not a. Keep the twin's split of a by reading the new a apart.
  expect(out.show("walk$s1")).toContain("(jump 0 ");
  expect(out.show("walk$s1")).not.toContain("(call walk$s2 ");
});

test("products: a choice with a Jump declines a multiple-value result twin", () => {
  const u = unit();
  const [again, pred] = ["again", "pred"].map((hint) => fresh(u, hint, BOOL));
  const [p, a, b] = [fresh(u, "p", PP), fresh(u, "a", U32), fresh(u, "b", U32)];
  const stop: Node = { $: "Lit", value: false, ty: BOOL };
  const out = run(u, [
    { id: "choose", params: [again], ret: PP, loop: true, body: { $: "Prim", op: ":if", args: [ref(again), jump(PP, stop), make("Tuple", PP, lit(1), lit(2))], ty: PP } },
    { id: "use", params: [pred], ret: U32, body: let_(p, call("choose", PP, ref(pred)), match(p, [arm("Tuple", [a, b], prim("+", ref(a), ref(b)))])) },
  ]);
  expect(out.notes).toContain("choose: declined: twin choose$mv: an end of its body is a choice that holds a Jump");
  expect(out.show("use")).toContain("(call choose pred)");
});
