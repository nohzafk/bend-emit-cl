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
  // R{a, b} and B{p: R, n}, each the one constructor of a type that is not Data
  u.types.set("R", { id: "R", module: "m", kind: "type", params: 0, ctors: ["m/R"] });
  u.types.set("B", { id: "B", module: "m", kind: "type", params: 0, ctors: ["m/B"] });
  u.ctors.set("m/R", { id: "m/R", type: "R", rep: "struct", fields: [{ name: "a", ty: U32 }, { name: "b", ty: U32 }] });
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

// B{K{a, b}, n} = o; <body(a, b, n)>, as the lowering writes a pattern in a pattern.
function nested(u: Unit, k: string, body: (a: Var, b: Var, n: Var) => Node): Node {
  const [o, t, g0, g1, t2, f0, f1, a, b, n] = ["o", "t", "f0", "f1", "t", "f0", "f1", "a", "b", "n"].map((h) => fresh(u, h, U32)) as Var[];
  const inner = lets(a!, ref(f0!), lets(b!, ref(f1!), lets(n!, ref(g1!), body(a!, b!, n!), "field"), "field"), "field");
  return lets(t!, ref(o!), { $: "Match", on: ref(t!), arms: [{ pat: { k: "ctor", ctor: "m/B", fields: [g0!, g1!] }, body: lets(t2!, ref(g0!), { $: "Match", on: ref(t2!), arms: [{ pat: { k: "ctor", ctor: k, fields: [f0!, f1!] }, body: inner }], ty: T }, "matched") }], ty: T }, "matched");
}
const run = (u: Unit, body: Node): { out: Node; said: string[] } => {
  const said: string[] = [];
  return { out: rebuild({ u, say: (s) => said.push(s), name: (v) => v.hint }, null as never, body), said };
};

test("rebuild: a record in a record, both made again as they were, is the outer one; a value the source did not name is the field it is", () => {
  // B{X{a, b}, n} = o; B{X{a, b}, n}
  const { out, said } = run(unit(), nested(unit(), "m/X", (a, b, n) => make("m/B", make("m/X", ref(a), ref(b)), ref(n))));
  expect(said).toEqual(["applied, the X made from a, b is field p of o itself", "applied, the B made from field p of o, n is o itself"]);
  // X is one of three constructors, so the Match on it stays; nothing reads its fields out
  expect(nodeShow(out)).toEndWith("(let (n#9 u32) f1#3 t#1)))))))))");
  const arm = ((((out as any).body.arms[0].body as any).body as any).arms[0].body) as Node;
  expect(roles(arm)).toEqual(["a:field-unread", "b:field-unread", "n:field-unread"]);
});

test("rebuild: a Match on a field whose arm reads nothing it binds is its arm, where the type has that one constructor", () => {
  // B{R{a, b}, n} = o; B{R{a, b}, n}
  const u = unit();
  const { out } = run(u, nested(u, "m/R", (a, b, n) => make("m/B", make("m/R", ref(a), ref(b)), ref(n))));
  expect(nodeShow(out)).toBe("(let (t#1 u32) o#0 (match t#1 ((m/B (f0#2 u32) (f1#3 u32)) (let (n#9 u32) f1#3 t#1))))");
  // an arm that reads a field keeps its Match: B{R{a, b}, n} = o; Cons{a, B{R{a, b}, n}}
  const u2 = unit();
  const kept = run(u2, nested(u2, "m/R", (a, b, n) => make("Cons", ref(a), make("m/B", make("m/R", ref(a), ref(b)), ref(n))))).out;
  expect(nodeShow(kept)).toContain("(match t#4 ((m/R (f0#5 u32) (f1#6 u32)) (let (a#7 u32) f0#5 ");
  expect(nodeShow(kept)).toEndWith("(make Cons a#7 t#1))))))))))");
});

test("rebuild: a record that is not Data is the matched variable for one make on a path, and for none in a function value", () => {
  const twice = (a: Var, b: Var): Node => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/R", ref(a), ref(b))], ty: T });
  const why = "a path of the def makes it more than once, and a record that is not Data may be written into";
  // R{a, b} = p; both(R{a, b}, R{a, b}): two records
  let u = unit();
  let t = taken(u, "m/R", twice);
  let before = t.d.body;
  expect(t.run().said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from a, b: ${why}`]);
  expect(t.d.body).toBe(before);
  // one in each arm of a Match: one on any path
  u = unit();
  const [y0, y1] = [fresh(u, "y0", U32), fresh(u, "y1", U32)];
  t = taken(u, "m/R", (a, b, _t, _p, q) => ({ $: "Match", on: ref(q), arms: [{ pat: { k: "ctor", ctor: "m/Y", fields: [y0, y1] }, body: make("m/R", ref(a), ref(b)) }, { pat: { k: "default" }, body: make("m/R", ref(a), ref(b)) }], ty: T }));
  let r = t.run();
  expect(r.said.length).toBe(2);
  expect(r.out).toContain("(match q#3 ((m/Y (y0#0 u32) (y1#1 u32)) t#4) (_ t#4))");
  // in a function value, which may run twice
  u = unit();
  t = taken(u, "m/R", (a, b) => ({ $: "Lam", params: [fresh(u, "x", U32)], body: make("m/R", ref(a), ref(b)), ty: T }));
  before = t.d.body;
  expect(t.run().said).toEqual(["declined: the R made from a, b: it is made in a function value, which may run more than once, and a record that is not Data may be written into"]);
  expect(t.d.body).toBe(before);
  // B{R{a, b}, n} = o; both(R{a, b}, B{R{a, b}, n}): the outer record holds the inner one, which would be given out twice
  u = unit();
  const both = run(u, nested(u, "m/R", (a, b, n) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/B", make("m/R", ref(a), ref(b)), ref(n))], ty: T })));
  expect(both.said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from a, b: ${why}`]);
  expect(nodeShow(both.out)).toContain("(prim both (make m/R a#7 b#8) (make m/B (make m/R a#7 b#8) n#9))");
  // a Data record is the variable as often as it is made (the test above, in a function value too)
});

test("rebuild: a native constructor made from its own fields is made", () => {
  const u = unit();
  const { d, run } = taken(u, "Cons", (a, b) => make("Cons", ref(a), ref(b)));
  const before = d.body;
  expect(run().said).toEqual([]);
  expect(d.body).toBe(before);
});

// R{a, b} = p; R{c, d} = q; <body(a, b, c, d)>: two records of a type that is not Data, each taken apart; the def reads a and b only if `readsP`.
function two(u: Unit, readsP: boolean, body: (a: Var, b: Var, c: Var, d: Var) => Node) {
  const [t2, g0, g1, c, dd] = ["t", "f0", "f1", "c", "d"].map((h) => fresh(u, h, U32)) as [Var, Var, Var, Var, Var];
  return taken(
    u,
    "m/R",
    (a, b, _t, _p, q) => lets(t2, ref(q), { $: "Match", on: ref(t2), arms: [{ pat: { k: "ctor", ctor: "m/R", fields: [g0, g1] }, body: lets(c, ref(g0), lets(dd, ref(g1), body(a, b, c, dd), "field"), "field") }], ty: T }, "matched"),
    [readsP, readsP],
  );
}

test("rebuild: a Match stays while its arm reads the matched value, and a Match on a parameter stays whatever its arm reads", () => {
  // B{R{a, b}, n} = o; both(R{a, b}, n): the inner record is given out, so the Match that names it stays
  const u = unit();
  const { out, said } = run(u, nested(u, "m/R", (a, b, n) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), ref(n)], ty: T })));
  expect(said).toEqual(["applied, the R made from a, b is field p of o itself"]);
  expect(nodeShow(out)).toContain("(let (t#4 u32) f0#2 (match t#4 ((m/R (f0#5 u32) (f1#6 u32))");
  expect(nodeShow(out)).toContain("(prim both t#4 n#9)");
  // R{a, b} = p; R{c, d} = q; R{c, d}: nothing reads p's fields, but the Match on p is what evaluates p
  const u2 = unit();
  const t = two(u2, false, (_a, _b, c, d) => make("m/R", ref(c), ref(d)));
  const r = t.run();
  expect(r.said).toEqual(["applied, the R made from c, d is q itself"]);
  expect(r.out).toStartWith("(let (t#7 (adt T)) p#5 (match t#7 ((m/R (f0#8 u32) (f1#9 u32)) ");
  expect(r.out).toEndWith("(let (c#3 u32) f0#1 (let (d#4 u32) f1#2 t#0))))))))))");
});

test("rebuild: a variable over the limit is refused, and another of the same def stands for its make", () => {
  // R{a, b} = p; R{c, d} = q; both(R{a, b}, R{a, b}, R{c, d})
  const u = unit();
  const t = two(u, true, (a, b, c, d) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/R", ref(a), ref(b)), make("m/R", ref(c), ref(d))], ty: T }));
  const why = "a path of the def makes it more than once, and a record that is not Data may be written into";
  const r = t.run();
  expect(r.said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from a, b: ${why}`, "applied, the R made from c, d is q itself"]);
  expect(r.out).toContain("(prim both (make m/R a#10 b#11) (make m/R a#10 b#11) t#0)");
});
