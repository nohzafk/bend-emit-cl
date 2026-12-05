import { expect, test } from "bun:test";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Def, Node, Unit, Var } from "../src/ir/node.ts";
import { BOOL, CHAR, NAT, STRING, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { validate } from "../src/ir/validate.ts";
import { cursors } from "../src/pass/cursor.ts";
import type { CurDef, CurOps } from "../src/pass/cursor.ts";
import { suffix } from "../src/pass/sig.ts";

function unit(): Unit {
  const u = unitNew();
  u.modules.set("m", { id: "m", pkg: "bend.m", file: "m.bend" });
  u.types.set("String", { id: "String", module: "m", kind: "data", params: 0, ctors: ["SNil", "SCon"] });
  u.ctors.set("SNil", { id: "SNil", type: "String", rep: "native", fields: [] });
  u.ctors.set("SCon", {
    id: "SCon",
    type: "String",
    rep: "native",
    fields: [
      { name: "head", ty: CHAR },
      { name: "tail", ty: STRING },
    ],
  });
  return u;
}

const lit = (value: number, ty: Ty = U32): Node => ({ $: "Lit", value, ty });
const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
const call = (def: string, ty: Ty, ...args: Node[]): Node => ({ $: "Call", def, args, ty });
const jump = (ty: Ty, ...args: Node[]): Node => ({ $: "Jump", to: 0, args, ty });
const snil = (): Node => ({ $: "Lit", value: "", ty: STRING });
const sMatch = (on: Var, arms: Arm[]): Node => ({ $: "Match", on: ref(on), arms, ty: arms[0]!.body.ty });
const nilArm = (body: Node): Arm => ({ pat: { k: "ctor", ctor: "SNil", fields: [] }, body });
const conArm = (h: Var, t: Var, body: Node): Arm => ({ pat: { k: "ctor", ctor: "SCon", fields: [h, t] }, body });
const defArm = (body: Node): Arm => ({ pat: { k: "default" }, body });

const OPS: CurOps = {
  span: ":bstr-span",
  end: ":idx-end",
  head: ":cur-head",
  next: ":idx-next",
  slice: ":cur-slice",
  len: "string_length",
  curLen: ":cur-len",
  pick: ":if",
  fn: (d, sig) => d + (sig ? suffix(sig) : ""),
  local: (v) => v.hint,
};

type In = { id: string; params: Var[]; ret: Ty; body: Node; loop?: boolean; with?: string[] };

function run(u: Unit, ins: In[]): { show: (id: string) => string; twins: string[]; notes: string[] } {
  const defs: CurDef[] = ins.map((d) => ({ id: d.id, params: d.params, ret: d.ret, body: d.body, loop: d.loop ? [d.id] : (d.with ?? []) }));
  const mkDef = (k: string, ps: Var[], ret: Ty, body: Node, loop: readonly string[]): Def => ({
    id: k,
    module: "m",
    params: ps.map((v) => ({ v })),
    ret,
    body,
    loop: [...loop],
    inline: "no",
    origin: { def: k, file: "m.bend", line: 1, variant: null },
  });
  const cr = cursors(u, defs, OPS);
  for (const d of defs) {
    const rewritten = cr.bodies.get(d.id);
    u.defs.set(d.id, mkDef(d.id, [...d.params], d.ret, rewritten ?? d.body, rewritten ? [] : d.loop));
  }
  const byId = new Map(defs.map((d) => [d.id, d]));
  for (const t of cr.twins.values()) {
    const orig = byId.get(t.of)!;
    u.defs.set(t.id, mkDef(t.id, t.params, t.ret, t.body, orig.loop.length > 0 ? [t.id] : []));
  }
  expect(validate(u)).toEqual([]);
  const names = new Map([...cr.twins.values()].map((t) => [t.id, t.of + suffix(t.sig)]));
  return {
    show: (id) => {
      const k = [...names].find(([, n]) => n === id)?.[0] ?? id;
      return nodeShow(u.defs.get(k)!.body!).replace(/#\d+/g, "");
    },
    twins: [...names.values()].sort(),
    notes: cr.notes.map((n) => `${n.def}: ${n.text}`),
  };
}

test("cursor: a walker spans its string once, threads a cursor triple, and rewrites string_length", () => {
  const u = unit();
  const [s, acc, h, t] = [fresh(u, "s", STRING), fresh(u, "acc", NAT), fresh(u, "h", CHAR), fresh(u, "t", STRING)];
  const out = run(u, [
    {
      id: "walk",
      params: [s, acc],
      ret: NAT,
      loop: true,
      body: sMatch(s, [nilArm(prim("+", NAT, ref(acc), prim("string_length", NAT, ref(s)))), conArm(h, t, jump(NAT, ref(t), prim("+", NAT, ref(acc), lit(1, NAT))))]),
    },
  ]);
  expect(out.twins).toEqual(["walk$cur0"]);
  expect(out.show("walk")).toContain("(prim :bstr-span s)");
  expect(out.show("walk")).toContain("(call walk$cur0 ");
  expect(out.show("walk$cur0")).toContain("(prim :idx-end ");
  expect(out.show("walk$cur0")).toContain("(prim :idx-next ");
  expect(out.show("walk$cur0")).toContain("(prim :cur-len ");
  expect(out.show("walk$cur0")).not.toContain(":cur-slice");
  expect(out.notes).toEqual(["walk: applied, string s carried as a cursor"]);
});

test("cursor: a reader and suffix helper get cursor/suffix twins so the walker never slices", () => {
  const u = unit();
  const [rs, rh, rt] = [fresh(u, "rs", STRING), fresh(u, "rh", CHAR), fresh(u, "rt", STRING)];
  const [ss, sh, st] = [fresh(u, "ss", STRING), fresh(u, "sh", CHAR), fresh(u, "st", STRING)];
  const [ws, wh, wt, acc, rest] = [fresh(u, "ws", STRING), fresh(u, "wh", CHAR), fresh(u, "wt", STRING), fresh(u, "acc", U32), fresh(u, "rest", STRING)];
  const out = run(u, [
    {
      id: "head_is_a",
      params: [rs],
      ret: BOOL,
      body: sMatch(rs, [nilArm({ $: "Lit", value: false, ty: BOOL }), conArm(rh, rt, prim("=", BOOL, ref(rh), lit(97, CHAR)))]),
    },
    {
      id: "skip_one",
      params: [ss],
      ret: STRING,
      body: sMatch(ss, [nilArm(snil()), conArm(sh, st, ref(st))]),
    },
    {
      id: "count",
      params: [ws, acc],
      ret: U32,
      loop: true,
      body: sMatch(ws, [
        nilArm(ref(acc)),
        conArm(wh, wt, {
          $: "Let",
          v: rest,
          val: call("skip_one", STRING, ref(wt)),
          body: jump(U32, ref(rest), prim(":if", U32, call("head_is_a", BOOL, ref(rest)), prim("+", U32, ref(acc), lit(1)), ref(acc))),
          ty: U32,
        }),
      ]),
    },
  ]);
  expect(out.twins).toEqual(["count$cur0", "head_is_a$cur0", "skip_one$cur0$suf0"]);
  expect(out.show("count$cur0")).toContain("(call skip_one$cur0$suf0 ");
  expect(out.show("count$cur0")).toContain("(call head_is_a$cur0 ");
  expect(out.show("count$cur0")).not.toContain(":cur-slice");
  expect(out.show("skip_one$cur0$suf0")).not.toContain(":cur-slice");
});

test("cursor: a default arm over a string still peels into a suffix twin", () => {
  const u = unit();
  const [s, h, t] = [fresh(u, "s", STRING), fresh(u, "h", CHAR), fresh(u, "t", STRING)];
  const out = run(u, [
    {
      id: "trim",
      params: [s],
      ret: STRING,
      loop: true,
      body: sMatch(s, [conArm(h, t, prim(":if", STRING, prim("=", BOOL, ref(h), lit(48, CHAR)), jump(STRING, ref(t)), ref(s))), defArm(ref(s))]),
    },
  ]);
  expect(out.twins).toEqual(["trim$cur0$suf0"]);
  expect(out.show("trim")).toContain("(prim :cur-slice ");
  expect(out.show("trim$cur0$suf0")).not.toContain(":cur-slice");
});

test("cursor: escaping to an opaque op or a lambda materializes the slice outside the lambda", () => {
  const u = unit();
  const [s, h, t, k] = [fresh(u, "s", STRING), fresh(u, "h", CHAR), fresh(u, "t", STRING), fresh(u, "k", U32)];
  const fnTy: Ty = { k: "fn", params: [U32], ret: STRING };
  const out = run(u, [
    {
      id: "capture",
      params: [s],
      ret: fnTy,
      loop: true,
      body: sMatch(s, [nilArm({ $: "Lam", params: [k], body: ref(s), ty: fnTy }), conArm(h, t, prim(":if", fnTy, prim("=", BOOL, ref(h), lit(97, CHAR)), jump(fnTy, ref(t)), { $: "Lam", params: [k], body: ref(t), ty: fnTy }))]),
    },
  ]);
  expect(out.twins).toEqual(["capture$cur0"]);
  const body = out.show("capture$cur0");
  // The slice is bound in a Let outside the Lam rather than allocated inside the Lam.
  expect(body).toContain("(prim :cur-slice ");
  expect(body).not.toMatch(/\(lam [^)]*\([^)]*:cur-slice/);
  expect(out.notes).toEqual(["capture: applied, string s carried as a cursor; a slice made where s is used as a string"]);
});

test("cursor: a def in a mutual loop is declined with a clear note", () => {
  const u = unit();
  const [s1, h1, t1, s2, h2, t2] = [fresh(u, "s", STRING), fresh(u, "h", CHAR), fresh(u, "t", STRING), fresh(u, "s", STRING), fresh(u, "h", CHAR), fresh(u, "t", STRING)];
  const out = run(u, [
    {
      id: "even",
      params: [s1],
      ret: U32,
      with: ["even", "odd"],
      body: sMatch(s1, [nilArm(lit(1)), conArm(h1, t1, { $: "Jump", to: 1, args: [ref(t1)], ty: U32 })]),
    },
    {
      id: "odd",
      params: [s2],
      ret: U32,
      with: ["even", "odd"],
      body: sMatch(s2, [nilArm(lit(0)), conArm(h2, t2, { $: "Jump", to: 0, args: [ref(t2)], ty: U32 })]),
    },
  ]);
  expect(out.twins).toEqual([]);
  expect(out.notes).toEqual(["even: declined: it is not a loop of its own (it is part of a loop that runs several defs)", "odd: declined: it is not a loop of its own (it is part of a loop that runs several defs)"]);
});
