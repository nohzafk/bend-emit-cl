import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { rebuild } from "../src/pass/rebuild.ts";

// X{a, b} and Y{a, b} of one type T; a list's Cons, which is no struct; a constructor without fields.
const T: Ty = { k: "adt", id: "T", args: [] };
function unit(): Unit {
  const u = unitNew();
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.types.set("T", { id: "T", module: "m", kind: "data", params: 0, ctors: ["m/X", "m/Y", "m/Z"] });
  for (const k of ["m/X", "m/Y"]) u.ctors.set(k, { id: k, type: "T", rep: "struct", fields: [{ name: "a", ty: U32 }, { name: "b", ty: U32 }] });
  u.ctors.set("m/B", { id: "m/B", type: "B", rep: "struct", fields: [{ name: "p", ty: T }, { name: "n", ty: U32 }] });
  u.ctors.set("m/Z", { id: "m/Z", type: "T", rep: "struct", fields: [] });
  u.ctors.set("Cons", { id: "Cons", type: "List", rep: "native", fields: [{ name: "head", ty: U32 }, { name: "tail", ty: T }] });
  return u;
}
const make = (ctor: string, ...args: Node[]): Node => ({ $: "Make", ctor, args, ty: T });
const lets = (v: Var, val: Node, body: Node, role?: "matched" | "field" | "field-unread"): Node => ({ $: "Let", v, val, body, ty: body.ty, ...(role ? { role } : {}) });

// def f(p, q): t = p; match t: X{f0, f1}: a = f0; b = f1; <body(a, b, t, p, q)>, as the lowering writes `X{a, b} = p`.
function taken(u: Unit, ctor: string, body: (a: Var, b: Var, t: Var, p: Var, q: Var) => Node, read: [boolean, boolean] = [true, true]): { d: Def; run: () => { out: string; said: string[] } } {
  const [p, q, t, f0, f1, a, b] = ["p", "q", "t", "f0", "f1", "a", "b"].map((h) => fresh(u, h, h.length === 1 && h !== "a" && h !== "b" ? T : U32)) as [Var, Var, Var, Var, Var, Var, Var];
  const inner = lets(a, ref(f0), lets(b, ref(f1), body(a, b, t, p, q), read[1] ? "field" : "field-unread"), read[0] ? "field" : "field-unread");
  const whole = lets(t, ref(p), { $: "Match", on: ref(t), arms: [{ pat: { k: "ctor", ctor, fields: [f0, f1] }, body: inner }], ty: T }, "matched");
  const d: Def = { id: "f", module: "m", params: [{ v: p, mode: "strict" }, { v: q, mode: "strict" }], ret: T, body: whole, loop: [], inline: "no", open: false, origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  const run = () => {
    const said: string[] = [];
    d.body = rebuild({ u, say: (s) => said.push(s), name: (v) => v.hint }, d, d.body!);
    expect(validate(u)).toEqual([]);
    return { out: nodeShow(d.body!), said };
  };
  return { d, run };
}
const HEAD = "(let (t#2 (adt T)) p#0 (match t#2 ((m/X (f0#3 u32) (f1#4 u32)) (let (a#5 u32) f0#3 (let (b#6 u32) f1#4 ";
const roles = (n: Node, out: string[] = []): string[] => {
  if (n.$ === "Let") out.push(`${n.v.hint}:${n.role ?? "-"}`), roles(n.body, out);
  if (n.$ === "Match") roles(n.arms[0]!.body, out);
  return out;
};

test("rebuild: a record made from the fields of one matched variable, in order, is that variable", () => {
  const u = unit();
  const { d, run } = taken(u, "m/X", (a, b) => make("m/X", ref(a), ref(b)));
  const r = run();
  expect(r.out).toBe(HEAD + "t#2)))))");
  // the names only the make read are read no more: nothing reads the fields out
  expect(roles(d.body!)).toEqual(["t:matched", "a:field-unread", "b:field-unread"]);
  // the report names the variable the match is on as the def does
  expect(r.said).toEqual(["applied, the X made from a, b is p itself"]);
  // again: nothing to do, and the node is the one it was given
  const before = d.body;
  expect(run().said).toEqual([]);
  expect(d.body).toBe(before);
});

test("rebuild: a field read besides keeps its name; a function value and a let's value are followed", () => {
  const u = unit();
  const { d, run } = taken(u, "m/X", (a, b) => {
    const [x, v] = [fresh(u, "x", U32), fresh(u, "v", T)];
    return lets(v, { ...make("m/X", ref(a), ref(b)), data: true }, { $: "Lam", params: [x], body: make("Cons", ref(a), make("m/X", ref(a), ref(b))), ty: T });
  });
  const r = run();
  expect(r.out).toBe(HEAD + "(let (v#8 (adt T)) t#2 (lam ((x#7 u32)) (make Cons a#5 t#2)))" + ")))))");
  expect(roles(d.body!)).toEqual(["t:matched", "a:field", "b:field-unread", "v:-"]);
  expect(r.said.length).toBe(2);
  // the variable that stands for a Data value says so, as the make did
  const val = (((d.body as Extract<Node, { $: "Let" }>).body as Extract<Node, { $: "Match" }>).arms[0]!.body as any).body.body.val;
  expect(val.data).toBe(true);
});

test("rebuild: any other make is made", () => {
  const cases: [string, Parameters<typeof taken>[2], string, string[]][] = [
    ["another constructor's fields", (a, b) => make("m/Y", ref(a), ref(b)), "(make m/Y a#5 b#6)", []],
    ["another order", (a, b) => make("m/X", ref(b), ref(a)), "(make m/X b#6 a#5)", ["declined: the X made from b, a: its fields are not in the order they were read in"]],
    ["a field twice", (a) => make("m/X", ref(a), ref(a)), "(make m/X a#5 a#5)", ["declined: the X made from a, a: its fields are not in the order they were read in"]],
    ["a field changed", (a, b) => make("m/X", ref(a), { $: "Prim", op: "u32_add", args: [ref(b), { $: "Lit", value: 1, ty: U32 }], ty: U32 }), "(make m/X a#5 (prim u32_add b#6 1))", []],
    ["a variable that is no field", (a, _b, _t, _p, q) => make("m/X", ref(a), ref(q)), "(make m/X a#5 q#1)", []],
    ["a native constructor", (a, b) => make("Cons", ref(a), ref(b)), "(make Cons a#5 b#6)", []],
    ["a constructor without fields", () => make("m/Z"), "(make m/Z)", []],
  ];
  for (const [why, body, want, said] of cases) {
    const u = unit();
    const { d, run } = taken(u, "m/X", body);
    const before = d.body;
    const r = run();
    expect(r.out, why).toBe(HEAD + want + ")))))");
    expect(r.said, why).toEqual(said);
    expect(d.body, why).toBe(before);
  }
});

test("rebuild: fields of two records are a new record; a field the arm binds out of place is where it was read", () => {
  const u = unit();
  // X{a, b} = p; X{c, d} = q; X{a, d}
  const [t2, g0, g1, c, dd] = ["t", "f0", "f1", "c", "d"].map((h) => fresh(u, h, h === "t" ? T : U32)) as [Var, Var, Var, Var, Var];
  const { run } = taken(u, "m/X", (a, _b, _t, _p, q) =>
    lets(t2, ref(q), { $: "Match", on: ref(t2), arms: [{ pat: { k: "ctor", ctor: "m/X", fields: [g0, g1] }, body: lets(c, ref(g0), lets(dd, ref(g1), make("m/X", ref(a), ref(dd)), "field"), "field-unread") }], ty: T }, "matched"),
  );
  expect(run().said).toEqual(["declined: the X made from a, d: its fields are read from more than one record: p, q"]);
  // an arm that binds only field 1, as the first argument of the make: field 1 where field 0 goes
  const u2 = unit();
  const [p, t, f1] = [fresh(u2, "p", T), fresh(u2, "t", T), fresh(u2, "f1", U32)];
  const body: Node = lets(t, ref(p), { $: "Match", on: ref(t), arms: [{ pat: { k: "ctor", ctor: "m/X", fields: [f1], at: [1] }, body: make("m/X", ref(f1), ref(f1)) }], ty: T }, "matched");
  const said: string[] = [];
  expect(rebuild({ u: u2, say: (s) => said.push(s), name: (v) => v.hint }, null as never, body)).toBe(body);
  expect(said).toEqual(["declined: the X made from field b of p, field b of p: its fields are not in the order they were read in"]);
});

test("rebuild: a record in a record, both made again as they were, is the outer one; a value the source did not name is the field it is", () => {
  const u = unit();
  // B{X{a, b}, n} = o; B{X{a, b}, n}
  const [o, t, g0, g1, t2, f0, f1, a, b, n] = ["o", "t", "f0", "f1", "t", "f0", "f1", "a", "b", "n"].map((h) => fresh(u, h, U32)) as Var[];
  const inner = lets(a!, ref(f0!), lets(b!, ref(f1!), lets(n!, ref(g1!), make("m/B", make("m/X", ref(a!), ref(b!)), ref(n!)), "field"), "field"), "field");
  const body = lets(t!, ref(o!), { $: "Match", on: ref(t!), arms: [{ pat: { k: "ctor", ctor: "m/B", fields: [g0!, g1!] }, body: lets(t2!, ref(g0!), { $: "Match", on: ref(t2!), arms: [{ pat: { k: "ctor", ctor: "m/X", fields: [f0!, f1!] }, body: inner }], ty: T }, "matched") }], ty: T }, "matched");
  const said: string[] = [];
  const out = rebuild({ u, say: (s) => said.push(s), name: (v) => v.hint }, null as never, body);
  expect(said).toEqual(["applied, the X made from a, b is field p of o itself", "applied, the B made from field p of o, n is o itself"]);
  expect(nodeShow(out)).toEndWith("(let (n#9 u32) f1#3 t#1)))))))))");
  const arm = ((((out as any).body.arms[0].body as any).body as any).arms[0].body) as Node;
  expect(roles(arm)).toEqual(["a:field-unread", "b:field-unread", "n:field-unread"]);
});
