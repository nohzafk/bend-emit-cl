import { expect, test } from "bun:test";
import { showDef } from "../src/codegen/print-def.ts";
import { C } from "../src/context.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Var } from "../src/ir/node.ts";
import { BOOL, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { headTwin, TWINS, unitReset } from "../src/lower/heads.ts";
import { P } from "../src/lower/to-values.ts";
import { LIMITS } from "../src/pass/inline.ts";
import { reuseBody, reuseCells } from "../src/pass/reuse.ts";
import { file_new, reportRef } from "../src/report.ts";

const R: Ty = { k: "adt", id: "R", args: [] };
const one: Node = { $: "Lit", value: 1, ty: U32 };
const flag: Node = { $: "Lit", value: "t", ty: BOOL };
const field = (p: Var, index = 0): Node => ({ $: "Field", ctor: "R", index, of: ref(p), ty: U32 });
const make = (a: Node, b: Node): Node => ({ $: "Make", ctor: "R", args: [a, b], ty: R });
const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: R });
const letIn = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const pick = (c: Node, yes: Node, no: Node): Node => ({ $: "Prim", op: P.if, args: [c, yes, no], ty: R });
const match = (p: Var, body: Node): Node => ({ $: "Match", on: ref(p), arms: [{ pat: { k: "default" }, body }], ty: body.ty });
const rewrite = (body: Node, p: Var) => reuseBody(body, p, "R", "R", () => undefined);

test("reuse: a match and a late field read qualify; a same slot and its unused binding go", () => {
  const u = unitNew();
  const p = fresh(u, "p", R);
  const x = fresh(u, "x", U32);
  const made = letIn(x, field(p), make(ref(x), field(p, 1)));
  const result = rewrite(pick(flag, ref(p), match(p, made)), p);
  expect(result).toEqual({ body: pick(flag, ref(p), match(p, {
    $: "Fill", into: ref(p), ctor: "R", args: [field(p), field(p, 1)], same: [true, false], ty: R,
  })) });
});

test("reuse: declines whole, forced, passed, stored and delayed uses, and needs a read and a changed end", () => {
  const u = unitNew();
  const p = fresh(u, "p", R);
  const v = fresh(u, "unused", R);
  const h = fresh(u, "unused-field", U32);
  const arg = fresh(u, "arg", U32);
  const cons = make(field(p), one);
  const delay = (body: Node): Node => ({ $: "Thunk", body, ty: body.ty });
  const lam = (body: Node): Node => ({ $: "Lam", params: [arg], body, ty: R });
  const form = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: R });
  const cases: [Node, string][] = [
    [ref(p), "used whole"],
    [{ $: "Force", v: p, ty: R }, "in the Lisp form bforce"],
    [{ $: "Pass", v: p, ty: R }, "in the Lisp form bpass"],
    [call("other", ref(p)), "passed to " + reportRef("$other")],
    [{ $: "Make", ctor: "Tuple", args: [ref(p), ref(v)], ty: R }, "put into a pair"],
    [{ $: "Make", ctor: "Other", args: [ref(p)], ty: R }, "stored in a record"],
    [{ $: "Apply", f: lam(ref(v)), args: [ref(p)], ty: R }, "passed to a closure"],
    [form(P.the, ref(p), ref(v)), "in the Lisp form the"],
    [delay(cons), "inside a thunk"],
    [lam(cons), "inside a closure"],
    [delay(match(p, ref(v))), "inside a thunk"],
  ];
  const prev = { ...C };
  C.UNIT = u;
  u.ctors.set("Tuple", { id: "Tuple", type: "Tuple", rep: "native", fields: [] });
  C.FL = file_new({ tlds: {}, ctrs: {}, order: [], hols: 0, tmps: {} });
  try {
    for (const [use, why] of cases) {
      expect(rewrite(letIn(v, use, cons), p)).toEqual({ why: "it is used other than by reading its fields or being returned whole: it is " + why });
    }
  } finally {
    Object.assign(C, prev);
  }
  expect(rewrite(match(p, make(one, one)), p)).toEqual({ why: "no read of one of its fields" });
  const noEnd = "no end of the body makes a R or calls a def that returns one it makes";
  expect(rewrite(letIn(h, field(p), ref(p)), p)).toEqual({ why: noEnd });
  expect(rewrite({ $: "Loop", inits: [], entry: 0, arms: [{ params: [], body: cons }], ty: R }, p)).toEqual({ why: noEnd });
});

test("reuse: only the first parameter is filled, through a twin calling another twin", () => {
  const prev = { ...C };
  C.FL = file_new({ tlds: {}, ctrs: {}, order: [], hols: 0, tmps: {} });
  C.INLINE = { inline: new Set(["maker"]), exp: new Map([["via", LIMITS.caller + 1]]), size: new Map([["maker", LIMITS.huge + 1]]), single: new Set() };
  C.INLINE_FNS = new Set(["$maker"]);
  C.ARENA = false;
  C.REPORTING = false;
  C.IFACE_DIR = null;
  C.BASE_PKG = null;
  unitReset();
  try {
    const u = C.UNIT;
    u.phase = "machine";
    C.FL.book.ctrs.R = { k: "R", f: "R", n: 2, T: { $: "Ref", k: "R" } };
    u.types.set("R", { id: "R", module: "", kind: "type", params: 0, ctors: ["R"] });
    u.ctors.set("R", { id: "R", type: "R", rep: "struct", fields: [{ name: "a", ty: U32 }, { name: "b", ty: U32 }] });
    const def = (id: string, body: Node, ...params: Var[]): Def => {
      const d: Def = { id, module: "", params: params.map(v => ({ v, mode: "strict" })), ret: R, body, loop: [], inline: "no", open: false, origin: { def: id, file: "m.bend", line: 1, variant: null } };
      headTwin(d, "$" + id, id);
      return d;
    };
    const p = fresh(u, "p", R);
    const q = fresh(u, "q", R);
    const a = fresh(u, "a", U32);
    const b = fresh(u, "b", U32);
    const m = def("maker", make(ref(a), ref(b)), a, b);
    const x = fresh(u, "x", U32);
    const y = fresh(u, "y", U32);
    const via = def("via", call("maker", ref(x), ref(y)), x, y);
    const consumer = def("consumer", call("via", field(p), field(q)), p, q);
    const unused = def("unused", make(one, one));
    TWINS.clear(); // the four heads above stand for original defs
    const ds = [consumer, via, m, unused];
    const twins = reuseCells(ds.map(d => d.id));
    expect(twins).toEqual(new Map([["via", "via$r"], ["maker", "maker$r"]]));
    expect(consumer.body).toEqual(call("via$r", ref(p), field(p), field(q)));
    expect(showDef(consumer)).toContain("($via$r p (r-a p) (r-a q))");
    expect([...TWINS]).toEqual(["via$r", "maker$r"]);
    const vr = u.defs.get("via$r")!;
    const mr = u.defs.get("maker$r")!;
    expect(vr.body).toEqual(call("maker$r", ...vr.params.map(({ v }) => ref(v))));
    // a twin's declarations are its own body's: it calls $maker$r, which is not declared inline before it
    expect(showDef(vr)).not.toContain("notinline");
    expect(C.INLINE.inline.has(mr.id)).toBe(true);
    expect(C.INLINE.size.get(mr.id)).toBe(LIMITS.huge + 1);
    expect(C.INLINE.exp.get(vr.id)).toBe(LIMITS.caller + 1);
    expect(mr.body).toEqual({ $: "Fill", into: ref(mr.params[0]!.v), ctor: "R", args: mr.params.slice(1).map(({ v }) => ref(v)), same: [false, false], ty: R });
    expect([...C.REUSED]).toEqual(["R"]);
  } finally {
    C.FL.book.ctrs = {};
    unitReset();
    Object.assign(C, prev);
  }
});
