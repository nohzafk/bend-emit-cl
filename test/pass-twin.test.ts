import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Def, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { VAL, prod } from "../src/pass/sig.ts";
import type { Rep } from "../src/pass/sig.ts";
import { splitTwin } from "../src/pass/twin.ts";
import type { Give as Apart } from "../src/pass/twin.ts";

// A pair of two U32 and a pair of a U32 and such a pair; R{hi, lo}, a Data record.
const PP: Ty = { k: "pair", a: U32, b: U32, lin: false };
const P3: Ty = { k: "pair", a: U32, b: PP, lin: false };
const R: Ty = { k: "adt", id: "R", args: [] };
const pair = (...parts: Rep[]) => prod("pair", ...parts);
function unit(): Unit {
  const u = unitNew();
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.types.set("Sigma", { id: "Sigma", module: "m", kind: "data", params: 2, ctors: ["Tuple"] });
  u.ctors.set("Tuple", { id: "Tuple", type: "Sigma", rep: "native", fields: [{ name: "fst", ty: { k: "any" } }, { name: "snd", ty: { k: "any" } }] });
  u.types.set("R", { id: "R", module: "m", kind: "data", params: 0, ctors: ["R"] });
  u.ctors.set("R", { id: "R", type: "R", rep: "struct", fields: [{ name: "hi", ty: U32 }, { name: "lo", ty: U32 }] });
  return u;
}
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const tup = (ty: Ty, a: Node, b: Node): Node => ({ $: "Make", ctor: "Tuple", args: [a, b], ty });
const arm = (ctor: string, fields: Var[], body: Node): Arm => ({ pat: { k: "ctor", ctor, fields }, body });
const match = (on: Var, arms: Arm[]): Node => ({ $: "Match", on: ref(on), arms, ty: arms[0]!.body.ty });
const jump = (...args: Node[]): Node => ({ $: "Jump", to: 0, args, ty: U32 });

// The twin as a def of the unit beside its def, validated; its parameters and body as the dump shows them.
function twin(u: Unit, id: string, params: Var[], ret: Ty, body: Node, reps: Rep[], more: { loop?: boolean; lazy?: boolean[]; apart?: Apart; others?: string[] } = {}): string {
  const def = (k: string, ps: Var[], b: Node, loop: string[]): Def => ({ id: k, module: "m", params: ps.map((v) => ({ v, mode: "strict" })), ret, body: b, loop, inline: "no", open: false, origin: { def: k, file: "m.bend", line: 1, variant: null } });
  const loop = more.loop ? [id] : (more.others ?? []);
  u.defs.set(id, def(id, params, body, loop));
  const t = splitTwin(u, { id, params, body, loop }, reps, more.lazy ?? params.map(() => false), more.apart ? { give: more.apart } : {});
  if (typeof t === "string") return t;
  u.defs.set(id + "$t", def(id + "$t", t.params, t.body, more.loop ? [id + "$t"] : []));
  expect(validate(u)).toEqual([]);
  return `(${t.params.map((v) => v.hint).join(" ")}) [${t.of.join(" ")}] ${nodeShow(t.body)}`;
}

test("twin: a parameter taken apart is its parts, and a Match on it its arm over them", () => {
  const u = unit();
  const [k, r, a, w] = [fresh(u, "k", U32), fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "w", U32)];
  // f(k, r): (a, w) = r; (a, w + k)
  expect(twin(u, "f", [k, r], PP, match(r, [arm("Tuple", [a, w], tup(PP, ref(a), prim("+", ref(w), ref(k))))]), [VAL, pair(VAL, VAL)])).toMatch(
    /^\(k r\$f r\$s\) \[0 1 1\] \(make Tuple r\$f#\d+ \(prim \+ r\$s#\d+ k#\d+\)\)$/,
  );
  // the def's own body is as it was
  expect(nodeShow(u.defs.get("f")!.body!)).toBe("(match r#1 ((Tuple (a#2 u32) (w#3 u32)) (make Tuple a#2 (prim + w#3 k#0))))");
});

test("twin: where the body uses the parameter whole, the product is made there; a record's parts have its slots' names", () => {
  const u = unit();
  const [r, hi, lo] = [fresh(u, "r", R), fresh(u, "hi", U32), fresh(u, "lo", U32)];
  // g(r): R{hi, lo} = r; keep(r, hi)
  const body = match(r, [arm("R", [hi, lo], prim("keep", ref(r), ref(hi)))]);
  expect(twin(u, "g", [r], U32, body, [prod("R", VAL, VAL)])).toMatch(/^\(r\$hi r\$lo\) \[0 0\] \(prim keep \(make R r\$hi#\d+ r\$lo#\d+\) r\$hi#\d+\)$/);
});

test("twin: a product in a product, as deep as the signature says", () => {
  // h(r): (a, q) = r; (b, c) = q; a + b + c
  const h = (reps: Rep[]): string => {
    const u = unit();
    const [r, a, q, b, c] = [fresh(u, "r", P3), fresh(u, "a", U32), fresh(u, "q", PP), fresh(u, "b", U32), fresh(u, "c", U32)];
    return twin(u, "h", [r], U32, match(r, [arm("Tuple", [a, q], match(q, [arm("Tuple", [b, c], prim("+", ref(a), ref(b), ref(c)))]))]), reps);
  };
  expect(h([pair(VAL, pair(VAL, VAL))])).toMatch(/^\(r\$f r\$s\$f r\$s\$s\) \[0 0 0\] \(prim \+ r\$f#\d+ r\$s\$f#\d+ r\$s\$s#\d+\)$/);
  // one level: the inner pair is a part, and the Match on it stays
  expect(h([pair(VAL, VAL)])).toMatch(/^\(r\$f r\$s\) \[0 0\] \(match r\$s#\d+ \(\(Tuple \(b#\d+ u32\) \(c#\d+ u32\)\) \(prim \+ r\$f#\d+ b#\d+ c#\d+\)\)\)$/);
});

test("twin: a loop's Jump gives the parts: of a Make, or of a node that can be several values", () => {
  const VV: Ty = { k: "values", of: [U32, U32] };
  const apart: Apart = (c) => (c.$ === "Call" && c.def === "get" ? { ...c, def: "get$mv", ty: VV } : null);
  // go(n, r, x): (a, v) = r; go(<first>, <next>, x + v), with get and its twin that gives two values in the unit
  const go = (next: (a: Var, v: Var) => Node, first: (n: Var) => Node, lazy?: boolean[]): string => {
    const u = unit();
    const [p, q] = [fresh(u, "p", U32), fresh(u, "q", U32)];
    const def = (id: string, w: Var, ret: Ty, body: Node): Def => ({ id, module: "m", params: [{ v: w, mode: "strict" }], ret, body, loop: [], inline: "no", open: false, origin: { def: id, file: "m.bend", line: 1, variant: null } });
    u.defs.set("get", def("get", p, PP, tup(PP, ref(p), ref(p))));
    u.defs.set("get$mv", def("get$mv", q, VV, { $: "Values", vals: [ref(q), ref(q)], ty: VV }));
    const [n, r, x, a, v] = [fresh(u, "n", U32), fresh(u, "r", PP), fresh(u, "x", U32), fresh(u, "a", U32), fresh(u, "v", U32)];
    const body = match(r, [arm("Tuple", [a, v], jump(first(n), next(a, v), prim("+", ref(x), ref(v))))]);
    return twin(u, "go", [n, r, x], U32, body, [VAL, pair(VAL, VAL), VAL], { loop: true, apart, ...(lazy ? { lazy } : {}) });
  };
  const get = (a: Var): Node => ({ $: "Call", def: "get", args: [ref(a)], ty: PP });
  const less = (n: Var): Node => prim("-", ref(n), lit(1));
  // go(n, (v, a), x + v)
  expect(go((a, v) => tup(PP, ref(v), ref(a)), ref)).toMatch(/^\(n r\$f r\$s x\) \[0 1 1 2\] \(jump 0 n#\d+ r\$s#\d+ r\$f#\d+ \(prim \+ x#\d+ r\$s#\d+\)\)$/);
  // go(n - 1, get(a), x + v): get as two values; n - 1 is computed before it, so it is bound before it
  expect(go(get, less)).toMatch(
    /^\(n r\$f r\$s x\) \[0 1 1 2\] \(let \(#(\d+) u32\) \(prim - n#\d+ 1\) \(bind-values \(\(#(\d+) u32\) \(#(\d+) u32\)\) \(call get\$mv r\$f#\d+\) \(jump 0 #\1 #\2 #\3 \(prim \+ x#\d+ r\$s#\d+\)\)\)\)$/,
  );
  // an argument before it for a parameter that may hold a thunk is evaluated by nobody: it stays where it is
  expect(go(get, less, [true, false, false])).toMatch(/^\(n r\$f r\$s x\) \[0 1 1 2\] \(bind-values \(\(#(\d+) u32\) \(#(\d+) u32\)\) \(call get\$mv r\$f#\d+\) \(jump 0 \(prim - n#\d+ 1\) #\1 #\2 /);
});

test("twin: why there is none", () => {
  const u = unit();
  const [n, r, a, v] = [fresh(u, "n", U32), fresh(u, "r", PP), fresh(u, "a", U32), fresh(u, "v", U32)];
  const whole = match(r, [arm("Tuple", [a, v], jump(ref(n), { $: "Prim", op: "other", args: [], ty: PP }))]);
  // a value that is no product being made is read apart where it is; one for a parameter that may hold a thunk is not
  expect(twin(u, "go", [n, r], U32, whole, [VAL, pair(VAL, VAL)], { loop: true })).toMatch(/\(let \(#(\d+) \(pair u32 u32\)\) \(prim other\) \(match #\1 \(\(Tuple \(#(\d+) u32\) \(#(\d+) u32\)\) \(jump 0 n#\d+ #\2 #\3\)\)\)\)$/);
  expect(twin(unit(), "go", [n, r], U32, whole, [VAL, pair(VAL, VAL)], { loop: true, lazy: [false, true] })).toBe("the argument for parameter 2 at a call of itself may be left unevaluated");
  expect(twin(unit(), "go", [n, r], U32, whole, [VAL, pair(VAL, VAL)], { others: ["go", "back"] })).toBe("it is part of a loop that runs several defs");
  expect(twin(unit(), "go", [n, r], U32, lit(0), [pair(VAL, VAL), VAL])).toBe("parameter 1 is no pair");
  expect(twin(unit(), "go", [n, r], U32, lit(0), [VAL, prod("R", VAL, VAL)])).toBe("parameter 2 is no R");
  expect(twin(unit(), "go", [n, r], U32, lit(0), [VAL])).toBe("the signature is not of this def");
  expect(twin(unit(), "go", [n, r], U32, lit(0), [VAL, { k: "cur" }])).toBe("a cursor parameter");
});
