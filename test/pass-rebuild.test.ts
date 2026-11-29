import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, readsVar, ref, unitNew } from "../src/ir/node.ts";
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
  for (const k of ["m/X", "m/Y"])
    u.ctors.set(k, {
      id: k,
      type: "T",
      rep: "struct",
      fields: [
        { name: "a", ty: U32 },
        { name: "b", ty: U32 },
      ],
    });
  // R{a, b} and B{p: R, n}, each the one constructor of a type that is not Data
  u.types.set("R", { id: "R", module: "m", kind: "type", params: 0, ctors: ["m/R"] });
  u.types.set("B", { id: "B", module: "m", kind: "type", params: 0, ctors: ["m/B"] });
  u.ctors.set("m/R", {
    id: "m/R",
    type: "R",
    rep: "struct",
    fields: [
      { name: "a", ty: U32 },
      { name: "b", ty: U32 },
    ],
  });
  u.ctors.set("m/B", {
    id: "m/B",
    type: "B",
    rep: "struct",
    fields: [
      { name: "p", ty: T },
      { name: "n", ty: U32 },
    ],
  });
  u.ctors.set("m/Z", { id: "m/Z", type: "T", rep: "struct", fields: [] });
  u.ctors.set("Cons", {
    id: "Cons",
    type: "List",
    rep: "native",
    fields: [
      { name: "head", ty: U32 },
      { name: "tail", ty: { k: "any" } },
    ],
  });
  return u;
}
const make = (ctor: string, ...args: Node[]): Node => ({ $: "Make", ctor, args, ty: T });
const lets = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const match = (on: Var, ctor: string, fields: Var[], body: Node): Node => ({ $: "Match", on: ref(on), arms: [{ pat: { k: "ctor", ctor, fields }, body }], ty: body.ty });

// def f(p, q): X{a, b} = p; <body(a, b, p, q)>.
function taken(u: Unit, ctor: string, body: (a: Var, b: Var, p: Var, q: Var) => Node): { d: Def; run: () => { out: string; said: string[] } } {
  const [p, q, a, b] = [fresh(u, "p", T), fresh(u, "q", { k: "any" }), fresh(u, "a", U32), fresh(u, "b", U32)];
  const whole = match(p, ctor, [a, b], body(a, b, p, q));
  const d: Def = { id: "f", module: "m", params: [{ v: p }, { v: q }], ret: T, body: whole, loop: [], inline: "no", origin: { def: "f", file: "m.bend", line: 1, variant: null } };
  u.defs.set("f", d);
  const run = () => {
    const said: string[] = [];
    d.body = rebuild({ u, say: (s) => said.push(s), name: (v) => v.hint }, d, d.body!);
    expect(validate(u)).toEqual([]);
    return { out: nodeShow(d.body!), said };
  };
  return { d, run };
}
const HEAD = "(match p#0 ((m/X (a#2 u32) (b#3 u32)) ";
function firstCtorArm(n: Node) {
  if (n.$ !== "Match") throw new Error("expected a Match");
  const arm = n.arms[0];
  if (arm?.pat.k !== "ctor") throw new Error("expected a constructor arm");
  return { body: arm.body, fields: arm.pat.fields };
}
const fieldReads = ({ body, fields }: ReturnType<typeof firstCtorArm>): boolean[] => fields.map((f) => readsVar(body, f));

test("rebuild: a record made from the fields of one matched variable, in order, is that variable", () => {
  const u = unit();
  const { d, run } = taken(u, "m/X", (a, b) => make("m/X", ref(a), ref(b)));
  const r = run();
  expect(r.out).toBe(HEAD + "p#0))");
  // the names only the make read are read no more: nothing reads the fields out
  expect(fieldReads(firstCtorArm(d.body!))).toEqual([false, false]);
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
  expect(r.out).toBe(HEAD + "(let (v#5 (adt T)) p#0 (lam ((x#4 u32)) (make Cons a#2 p#0)))))");
  const arm = firstCtorArm(d.body!);
  expect(fieldReads(arm)).toEqual([true, false]);
  expect(r.said.length).toBe(2);
  // the variable that stands for a Data value says so, as the make did
  expect(arm.body).toMatchObject({ $: "Let", val: { $: "Var", v: d.params[0]!.v, data: true } });
});

test("rebuild: any other make is made", () => {
  const cases: [string, Parameters<typeof taken>[2], string, string[]][] = [
    ["another constructor's fields", (a, b) => make("m/Y", ref(a), ref(b)), "(make m/Y a#2 b#3)", []],
    ["another order", (a, b) => make("m/X", ref(b), ref(a)), "(make m/X b#3 a#2)", ["declined: the X made from b, a: its fields are not in the order they were read in"]],
    ["a field twice", (a) => make("m/X", ref(a), ref(a)), "(make m/X a#2 a#2)", ["declined: the X made from a, a: its fields are not in the order they were read in"]],
    ["a field changed", (a, b) => make("m/X", ref(a), { $: "Prim", op: "u32_add", args: [ref(b), { $: "Lit", value: 1, ty: U32 }], ty: U32 }), "(make m/X a#2 (prim u32_add b#3 1))", []],
    ["a variable that is no field", (a, _b, _p, q) => make("m/X", ref(a), ref(q)), "(make m/X a#2 q#1)", []],
    ["a constructor without fields", () => make("m/Z"), "(make m/Z)", []],
  ];
  for (const [why, body, want, said] of cases) {
    const u = unit();
    const { d, run } = taken(u, "m/X", body);
    const before = d.body;
    const r = run();
    expect(r.out, why).toBe(HEAD + want + "))");
    expect(r.said, why).toEqual(said);
    expect(d.body, why).toBe(before);
  }
});

test("rebuild: fields of two records are a new record; a field the arm binds out of place is where it was read", () => {
  const u = unit();
  // X{a, b} = p; X{c, d} = q; X{a, d}
  const [c, d] = [fresh(u, "c", U32), fresh(u, "d", U32)];
  const { run } = taken(u, "m/X", (a, _b, _p, q) => match(q, "m/X", [c, d], make("m/X", ref(a), ref(d))));
  expect(run().said).toEqual(["declined: the X made from a, d: its fields are read from more than one record: p, q"]);
  // an arm that binds only field 1, as the first argument of the make: field 1 where field 0 goes
  const u2 = unit();
  const [p, f1] = [fresh(u2, "p", T), fresh(u2, "", U32)];
  const body: Node = { $: "Match", on: ref(p), arms: [{ pat: { k: "ctor", ctor: "m/X", fields: [f1], at: [1] }, body: make("m/X", ref(f1), ref(f1)) }], ty: T };
  const said: string[] = [];
  expect(rebuild({ u: u2, say: (s) => said.push(s), name: (v) => v.hint }, null as never, body)).toBe(body);
  expect(said).toEqual(["declined: the X made from field b of p, field b of p: its fields are not in the order they were read in"]);
});

// B{K{a, b}, n} = o; <body(a, b, n)>, as the lowering writes a pattern in a pattern.
function nested(u: Unit, k: string, body: (a: Var, b: Var, n: Var) => Node): Node {
  const [o, p, n, a, b] = [fresh(u, "o", { k: "adt", id: "B", args: [] }), fresh(u, "", { k: "adt", id: k === "m/R" ? "R" : "T", args: [] }), fresh(u, "n", U32), fresh(u, "a", U32), fresh(u, "b", U32)];
  return match(o, "m/B", [p, n], match(p, k, [a, b], body(a, b, n)));
}
const run = (u: Unit, body: Node): { out: Node; said: string[] } => {
  const said: string[] = [];
  return { out: rebuild({ u, say: (s) => said.push(s), name: (v) => v.hint }, null as never, body), said };
};

test("rebuild: a record in a record, both made again as they were, is the outer one; a value the source did not name is the field it is", () => {
  // B{X{a, b}, n} = o; B{X{a, b}, n}
  const u = unit();
  const { out, said } = run(
    u,
    nested(u, "m/X", (a, b, n) => make("m/B", make("m/X", ref(a), ref(b)), ref(n))),
  );
  expect(said).toEqual(["applied, the X made from a, b is field p of o itself", "applied, the B made from field p of o, n is o itself"]);
  // X is one of three constructors, so the Match on it stays; nothing reads its fields out
  expect(nodeShow(out)).toBe("(match o#0 ((m/B (#1 (adt T)) (n#2 u32)) (match #1 ((m/X (a#3 u32) (b#4 u32)) o#0))))");
  const outer = firstCtorArm(out);
  expect(fieldReads(outer)).toEqual([true, false]);
  expect(fieldReads(firstCtorArm(outer.body))).toEqual([false, false]);
});

test("rebuild: a Match on a field whose arm reads nothing it binds is its arm, where the type has that one constructor", () => {
  // B{R{a, b}, n} = o; B{R{a, b}, n}
  const u = unit();
  const { out } = run(
    u,
    nested(u, "m/R", (a, b, n) => make("m/B", make("m/R", ref(a), ref(b)), ref(n))),
  );
  expect(nodeShow(out)).toBe("(match o#0 ((m/B (#1 (adt R)) (n#2 u32)) o#0))");
  // an arm that reads a field keeps its Match: B{R{a, b}, n} = o; Cons{a, B{R{a, b}, n}}
  const u2 = unit();
  const kept = run(
    u2,
    nested(u2, "m/R", (a, b, n) => make("Cons", ref(a), make("m/B", make("m/R", ref(a), ref(b)), ref(n)))),
  ).out;
  expect(nodeShow(kept)).toBe("(match o#0 ((m/B (#1 (adt R)) (n#2 u32)) (match #1 ((m/R (a#3 u32) (b#4 u32)) (make Cons a#3 o#0)))))");
  expect(fieldReads(firstCtorArm(firstCtorArm(kept).body))).toEqual([true, false]);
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
  t = taken(u, "m/R", (a, b, _p, q) => ({
    $: "Match",
    on: ref(q),
    arms: [
      { pat: { k: "ctor", ctor: "m/Y", fields: [y0, y1] }, body: make("m/R", ref(a), ref(b)) },
      { pat: { k: "default" }, body: make("m/R", ref(a), ref(b)) },
    ],
    ty: T,
  }));
  let r = t.run();
  expect(r.said.length).toBe(2);
  expect(r.out).toContain("(match q#3 ((m/Y (y0#0 u32) (y1#1 u32)) p#2) (_ p#2))");
  // in a function value, which may run twice
  u = unit();
  t = taken(u, "m/R", (a, b) => ({ $: "Lam", params: [fresh(u, "x", U32)], body: make("m/R", ref(a), ref(b)), ty: T }));
  before = t.d.body;
  expect(t.run().said).toEqual(["declined: the R made from a, b: it is made in a function value, which may run more than once, and a record that is not Data may be written into"]);
  expect(t.d.body).toBe(before);
  // B{R{a, b}, n} = o; both(R{a, b}, B{R{a, b}, n}): the outer record holds the inner one, which would be given out twice
  u = unit();
  const both = run(
    u,
    nested(u, "m/R", (a, b, n) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/B", make("m/R", ref(a), ref(b)), ref(n))], ty: T })),
  );
  expect(both.said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from a, b: ${why}`]);
  expect(nodeShow(both.out)).toContain("(prim both (make m/R a#3 b#4) (make m/B (make m/R a#3 b#4) n#2))");
  // two Matches on p, each with its own name for the matched value: still one record
  u = unit();
  {
    const [p, a, b, c, d, s1, s2] = [fresh(u, "p", T), fresh(u, "a", U32), fresh(u, "b", U32), fresh(u, "c", U32), fresh(u, "d", U32), fresh(u, "", T), fresh(u, "", T)];
    const inner: Node = { $: "Match", on: ref(p), self: s2, arms: [{ pat: { k: "ctor", ctor: "m/R", fields: [c, d] }, body: { $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/R", ref(c), ref(d))], ty: T } }], ty: T };
    const body: Node = { $: "Match", on: ref(p), self: s1, arms: [{ pat: { k: "ctor", ctor: "m/R", fields: [a, b] }, body: inner }], ty: T };
    const two = run(u, body);
    expect(two.said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from c, d: ${why}`]);
  }
  // a Data record is the variable as often as it is made (the test above, in a function value too)
});

test("rebuild: a native constructor made from its own fields is made", () => {
  const u = unit();
  const { d, run } = taken(u, "Cons", (a, b) => make("Cons", ref(a), ref(b)));
  const before = d.body;
  expect(run().said).toEqual([]);
  expect(d.body).toBe(before);
});

// R{a, b} = p; R{c, d} = q; <body(a, b, c, d)>: two records of a type that is not Data, each taken apart.
function two(u: Unit, body: (a: Var, b: Var, c: Var, d: Var) => Node) {
  const [c, d] = [fresh(u, "c", U32), fresh(u, "d", U32)];
  return taken(u, "m/R", (a, b, _p, q) => match(q, "m/R", [c, d], body(a, b, c, d)));
}

test("rebuild: a Match on a field goes if only the matched value is read; a Match on a parameter stays", () => {
  // B{R{a, b}, n} = o; both(R{a, b}, n): the outer arm still binds the inner record given out.
  const u = unit();
  const { out, said } = run(
    u,
    nested(u, "m/R", (a, b, n) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), ref(n)], ty: T })),
  );
  expect(said).toEqual(["applied, the R made from a, b is field p of o itself"]);
  expect(nodeShow(out)).toBe("(match o#0 ((m/B (#1 (adt R)) (n#2 u32)) (prim both #1 n#2)))");
  expect(fieldReads(firstCtorArm(out))).toEqual([true, true]);
  // R{a, b} = p; R{c, d} = q; R{c, d}: nothing reads p's fields, but the Match on p is what evaluates p
  const u2 = unit();
  const t = two(u2, (_a, _b, c, d) => make("m/R", ref(c), ref(d)));
  const r = t.run();
  expect(r.said).toEqual(["applied, the R made from c, d is q itself"]);
  expect(r.out).toBe("(match p#2 ((m/R (a#4 u32) (b#5 u32)) (match q#3 ((m/R (c#0 u32) (d#1 u32)) q#3))))");
  expect(fieldReads(firstCtorArm(t.d.body!))).toEqual([false, false]);
});

test("rebuild: a variable over the limit is refused, and another of the same def stands for its make", () => {
  // R{a, b} = p; R{c, d} = q; both(R{a, b}, R{a, b}, R{c, d})
  const u = unit();
  const t = two(u, (a, b, c, d) => ({ $: "Prim", op: "both", args: [make("m/R", ref(a), ref(b)), make("m/R", ref(a), ref(b)), make("m/R", ref(c), ref(d))], ty: T }));
  const why = "a path of the def makes it more than once, and a record that is not Data may be written into";
  const r = t.run();
  expect(r.said).toEqual([`declined: the R made from a, b: ${why}`, `declined: the R made from a, b: ${why}`, "applied, the R made from c, d is q itself"]);
  expect(r.out).toContain("(prim both (make m/R a#4 b#5) (make m/R a#4 b#5) q#3)");
});
