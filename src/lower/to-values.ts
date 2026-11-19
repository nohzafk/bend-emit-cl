import { C } from "../context.ts";
import { CLO_APPLY, DUMMY, die, memo, probe } from "../emit-cl.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { call_eta, ctr_adt, ctr_doms, ctr_flds, ctr_live, def_foreign, fun_live, fun_of, fun_runs, intr_of, let_live, mat_head, nat_peel, op_name, rest_use, term_const, term_eta, term_open, term_spine, tld_of, ty_adt, ty_all, ty_peel } from "../frontend/terms.ts";
import { pickSeen } from "../report.ts";
import { fresh, ref } from "../ir/node.ts";
import type { Def, Node, Var } from "../ir/node.ts";
import { ANY, CHAR, NAT, STRING, U32 } from "../ir/types.ts";
import { arrayElemType, js_text, op_bare, term_ty, ty_data } from "./emit.ts";
import { CL_OPTIMIZED } from "./intrinsics.ts";
import { arm_self, mat_ctrs, mat_rows } from "./match.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Lowering: Bend Terms to the Value Phase ----
// A def's body as value-phase nodes (docs/ir-rfc.md, section 3.4): what is erased is gone,
// each call has its arguments, a constant is a literal. Nothing here depends on which
// parameters are lazy. A shape this lowering does not take yet throws Unsupported, and the
// def's body is emitted by cl_func as before.

export class Unsupported extends Error {}
export const unsupported = (why: string): never => {
  throw new Unsupported(why);
};

// The operations that are no intrinsic of Bend's: the printer writes each as its own form.
export const P = { f32Read: ":f32-read-raw", natSub: ":-", toWord: ":u32-to-word", wordTail: ":wcon-tail", wordHead: ":wcon-head", bitsOf: ":f32-bits", lt: ":<", aref: ":aref", nil: ":nil", and: ":and", or: ":or", if: ":if", the: ":the", store: ":bstr-store", natAdd: ":nat-chk+", f32Bits: ":f32-from-bits", eager: ":beager" } as const;

// What the machine lowering asks of an argument of an intrinsic or of a let's value, which the
// Bend term said: BARE, it is a variable or a constant; DATA, its type shows and is Data.
export const BARE = new WeakSet<Node>();
export const DATA = new WeakSet<Node>();
// POLY: of a call whose type arguments are all there, the type of its value at those arguments.
export const POLY = new WeakMap<Node, HTerm>();

// ALIAS: a Let that gives a matched field the name the arm's function has for it, and whether the arm reads it.
export const ALIAS = new WeakMap<Node, boolean>();
// FIELD_AT: of a field a match bound, its place among the constructor's fields.
export const FIELD_AT = new WeakMap<Var, number>();
// The fields a match bound that no function of an arm has named yet.
const PENDING = new WeakSet<Var>();
// SCRUT: a Let that names the value a match takes apart; its value is the variable matched.
export const SCRUT = new WeakSet<Node>();
// NUM: of a Match on a number, the type matched (U32, F32, Nat). Its arms are Bend's rows, in order: a lit
// pattern takes the numbers whose low `bits` bits are `value` (all of them from 32 bits on), and the last row takes the rest.
export const NUM = new WeakMap<Node, string>();

type Env = Map<number, Var | null>; // a Bend variable: a variable of the unit, or null where it is erased
const nil = (): Node => ({ $: "Prim", op: P.nil, args: [], ty: ANY });

/** The body of the def k over the parameters of its head. */
export function bodyValues(k: Name, head: Def): Node {
  const { h } = fun_of(k);
  LOOP = head.loop;
  SELF = k;
  IN_LAM = 0;
  return func(h!, tld_of(k).T, head.params.map((p) => p.v), new Map());
}

// The defs of the loop the def being lowered is in: a call of one of them where the def ends is the loop's next round.
let LOOP: Name[] = [];
let SELF: Name = "";
// How many function values the lowering is inside of.
let IN_LAM = 0;
// ELEM: of an array operation on an array whose element type is declared, that type.
export const ELEM = new WeakMap<Node, string>();

function mark(n: Node, t: HTerm): Node {
  if (op_bare(t)) BARE.add(n);
  if (ty_data(term_ty(t))) DATA.add(n);
  return n;
}

// The body of the function tm applied to the variables args.
function func(tm: HTerm, ty0: HTerm | null, args: Var[], env: Env): Node {
  const [x, ty] = ty_peel(tm, ty0);
  if (args.length === 0 && fun_live(x, ty)) return expr(x, ty, env);
  if (x.$ === "Lam") {
    const all = ty_all(ty);
    const o = term_open(x);
    if (all.q.$ === "None") {
      env.set(o.ps[0]!.i, null);
      return func(o.b, all.B(o.ps[0]!), args, env);
    }
    const a = args[0]!;
    if (PENDING.has(a)) {
      const v = fresh(C.UNIT, x.k, a.ty);
      env.set(o.ps[0]!.i, v);
      const used = rest_use([o.b], o.ps[0]!) > 0;
      const body = func(o.b, all.B(o.ps[0]!), args.slice(1), env);
      const n: Node = { $: "Let", v, val: ref(a), body, ty: body.ty };
      ALIAS.set(n, used);
      return n;
    }
    env.set(o.ps[0]!.i, a);
    return func(o.b, all.B(o.ps[0]!), args.slice(1), env);
  }
  if (mat_head(x)) return match(x, ty, args, env);
  if (x.$ === "Let") return open(x, env, (b) => func(b, ty, args, env));
  if (args.length > 0) return func(term_eta(x, ty!, 1), ty, args, env);
  const ck = term_spine(x);
  const at = LOOP.indexOf(ck.k ?? "");
  // inside a function value the def has ended: a call of a def of the loop there is a call
  if (at >= 0 && IN_LAM === 0) return { $: "Jump", to: at, args: ck.xs.map((a) => mark(expr(a, null, env), a)), ty: ANY };
  return ck.k === null ? expr(x, ty, env) : call(ck.k, ck.xs, ck.all, undefined, env);
}

// The match x of the first of args; each arm's function takes the fields it binds and the rest of args.
function match(x: HTerm, ty: HTerm | null, args: Var[], env: Env): Node {
  if (x.$ === "Efq") return { $: "Fail", ty: ANY };
  // the matched value has a variable of its own: where the match is on a lazy parameter, it is the forced value
  const s = fresh(C.UNIT, "t", args[0]!.ty);
  const { adt, rows, self } = memo(C.FL.rows, x, () => {
    const selfVar = probe("~self");
    const r = mat_rows(x, ty, selfVar);
    return { adt: r.adt, rows: r.rows, self: selfVar };
  });
  env.set(self.i, s);
  if (rows !== null) {
    const arms = rows.map(([h, bits, value, f]) => {
      const fields = Array.from({ length: f }, (_, i) => {
        const v = fresh(C.UNIT, `f${i}`, ANY);
        PENDING.add(v);
        FIELD_AT.set(v, i);
        return v;
      });
      return { pat: { k: "lit" as const, value, bits, fields }, body: func(h, null, [...fields, ...args.slice(1)], env) };
    });
    const m: Node = { $: "Match", on: ref(s), arms, ty: ANY };
    NUM.set(m, adt.k);
    const n: Node = { $: "Let", v: s, val: ref(args[0]!), body: m, ty: ANY };
    SCRUT.add(n);
    return n;
  }
  const native = CL_OPTIMIZED[adt.k];
  const rest = args.slice(1);
  const lv = mat_ctrs(x, adt).map(([k, h]): [string, HTerm, number] => {
    if (k === "" || k === "_") return ["", h, 0];
    if (!native) return [k, h, ctr_live(C.FL.book.ctrs[k]!).length];
    const [arm, n] = k === "Chr" ? arm_self(h, 1, self, ([p]) => Bend.Ctr("Chr", [p!])) : [h, Infinity];
    return [k, arm, (native[k]!.elim ?? []).slice(0, n).length];
  });
  const arms = lv.map(([k, h, n]) => {
    if (k === "") return { pat: { k: "default" as const }, body: func(h, null, [s, ...rest], env) };
    // a field that is the matched value itself (a Char is its code) is that variable; the others are the arm's own
    const fields: Var[] = [];
    const given = Array.from({ length: n }, (_, i) => {
      if (native && native[k]!.elim![i] === "$0") return s;
      const v = fresh(C.UNIT, `f${i}`, ANY);
      PENDING.add(v);
      FIELD_AT.set(v, i);
      fields.push(v);
      return v;
    });
    return { pat: { k: "ctor" as const, ctor: k, fields }, body: func(h, null, [...given, ...rest], env) };
  });
  const n: Node = { $: "Let", v: s, val: ref(args[0]!), body: { $: "Match", on: ref(s), arms, ty: ANY }, ty: ANY };
  SCRUT.add(n);
  return n;
}

// The let's live variables bound around what `body` makes of its body.
function open(x: Of<"Let">, env: Env, body: (b: HTerm) => Node): Node {
  const o = term_open(x);
  const lets: [Var, Node][] = [];
  let_live(x).forEach((on, j) => {
    if (!on) return env.set(o.ps[j]!.i, null);
    const v = fresh(C.UNIT, x.k[j]!, ANY);
    lets.push([v, mark(expr(x.v[j]!, null, env), x.v[j]!)]);
    env.set(o.ps[j]!.i, v);
  });
  return lets.reduceRight<Node>((b, [v, val]) => ({ $: "Let", v, val, body: b, ty: b.ty }), body(o.b));
}

function expr(tm: HTerm, ty0: HTerm | null, env: Env): Node {
  const [x, ty] = ty_peel(tm, ty0);
  switch (x.$) {
    case "Var": {
      const v = env.get(x.i);
      return v === undefined ? unsupported("a variable bound outside the def") : v === null ? nil() : ref(v);
    }
    case "Ref":
    case "App": {
      const m = term_spine(x);
      if (m.k !== null) return call(m.k, m.xs, m.all, undefined, env);
      const y = call_eta(x) ?? (m.t.$ !== "Ref" ? m.h : null);
      if (y !== null) return expr(y, ty, env);
      return call((m.t as Of<"Ref">).k, m.args, m.all, m.live, env);
    }
    case "Ctr": {
      const [adt, u] = ctr_adt(x, ty);
      if (u !== null) {
        if (adt.k !== "F32") return { $: "Lit", value: u, ty: U32 };
        const v = Bend.f32_from_bits(u);
        return Number.isFinite(v) ? { $: "Lit", value: v, ty: { k: "f32" } } : { $: "Prim", op: P.f32Bits, args: [{ $: "Lit", value: u, ty: U32 }], ty: { k: "f32" } };
      }
      if (adt.k === "Char" && term_const(x)) return { $: "Lit", value: Bend.u32_from_term(x.x[0]!)!, ty: CHAR };
      if (adt.k === "String" && term_const(x)) return { $: "Lit", value: js_text(x), ty: STRING };
      if (adt.k === "Nat") {
        const [b, n] = nat_peel(x);
        const lit: Node = { $: "Lit", value: n, ty: NAT };
        return b === null ? lit : { $: "Prim", op: P.natAdd, args: [expr(b, adt, env), lit], ty: NAT };
      }
      const doms = ctr_doms(C.FL.book.ctrs[x.k]!, adt.x);
      const args = ctr_flds(x).map((f, j): Node => {
        const e = expr(f, doms[j] ?? null, env);
        // A slice stored into a List<String> or a field is copied out
        return ty_adt(doms[j] ?? null)?.k === "String" ? { $: "Prim", op: P.store, args: [e], ty: STRING } : e;
      });
      return { $: "Make", ctor: x.k, args, ty: ANY };
    }
    case "Let":
      return open(x, env, (b) => expr(b, ty, env));
    case "Lam":
    case "Mat":
    case "Efq": {
      if (x.$ === "Lam" && !fun_live(x, ty)) {
        const o = term_open(x);
        env.set(o.ps[0]!.i, null);
        return expr(o.b, ty_all(ty).B(DUMMY), env);
      }
      const v = fresh(C.UNIT, "x", ANY);
      IN_LAM++;
      try {
        return { $: "Lam", params: [v], body: func(x, ty, [v], env), ty: ANY };
      } finally {
        IN_LAM--;
      }
    }
    default:
      return nil();
  }
}

function call(k: Name, args: HTerm[], all: HTerm[] | undefined, live: boolean[] | undefined, env: Env): Node {
  const tld = tld_of(k);
  if (tld?.$ === "ADT") return nil();
  const intr = intr_of(k);
  const op = intr ? op_name(k) : "";
  if (op === "bool_and" || op === "bool_or") return { $: "Prim", op: op === "bool_and" ? P.and : P.or, args: [expr(args[0]!, null, env), expr(args[1]!, null, env)], ty: { k: "bool" } };
  if (k === "Bool.pick") {
    if (C.REPORTING)
      pickSeen(
        SELF,
        args[0] ?? args,
        args.length !== 3
          ? `it has ${args.length} arguments, not a test and two values`
          : tld?.$ !== "Def"
            ? "Bool.pick is not a def here"
            : def_foreign(tld)
              ? "Bool.pick is another package's (--iface), so the call goes there"
              : !fun_runs(tld)
                ? "Bool.pick has no body here to run"
                : null,
      );
    if (args.length === 3 && tld?.$ === "Def" && !def_foreign(tld) && fun_runs(tld)) return poly({ $: "Prim", op: P.if, args: args.map((a) => expr(a, null, env)), ty: ANY }, k, all);
  }
  if (k === CLO_APPLY) return { $: "Apply", f: expr(args[0]!, null, env), args: [expr(args[1]!, null, env)], ty: ANY };
  const xs = args.map((a) => mark(expr(a, null, env), a));
  if (intr) {
    const n: Node = { $: "Prim", op, args: xs, ty: ANY };
    const elem = arrayElemType(all, live);
    if (elem && (op === "array_get" || op === "array_get_unchecked" || op === "array_swap")) ELEM.set(n, elem);
    return n;
  }
  if (!fun_runs(tld)) die((def_foreign(tld) ? "a live call into foreign def " : "a live call into the law ") + Bend.name_key(k));
  return poly({ $: "Call", def: k, args: xs, ty: ANY }, k, all);
}

function poly(n: Node, k: Name, all: HTerm[] | undefined): Node {
  const tld = tld_of(k);
  if (all && tld?.$ === "Def" && all.length === fun_of(k).n) POLY.set(n, tld.T);
  if (all) POLY_ARGS.set(n, all);
  return n;
}
export const POLY_ARGS = new WeakMap<Node, HTerm[]>();
