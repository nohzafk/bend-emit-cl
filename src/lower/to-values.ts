import { C } from "../context.ts";
import { CLO_APPLY, DUMMY, die } from "../emit-cl.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { call_eta, ctr_adt, ctr_doms, ctr_flds, def_foreign, fun_live, fun_of, fun_runs, intr_of, let_live, mat_head, nat_peel, op_name, term_const, term_open, term_spine, tld_of, ty_adt, ty_all, ty_peel } from "../frontend/terms.ts";
import { fresh, ref } from "../ir/node.ts";
import type { Def, Node, Var } from "../ir/node.ts";
import { ANY, CHAR, NAT, STRING, U32 } from "../ir/types.ts";
import { arrayElemType, js_text, op_bare, term_ty, ty_data } from "./emit.ts";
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
export const P = { nil: ":nil", and: ":and", or: ":or", if: ":if", the: ":the", store: ":bstr-store", natAdd: ":nat-chk+", f32Bits: ":f32-from-bits" } as const;

// What the machine lowering asks of an argument of an intrinsic or of a let's value, which the
// Bend term said: BARE, it is a variable or a constant; DATA, its type shows and is Data.
export const BARE = new WeakSet<Node>();
export const DATA = new WeakSet<Node>();
// POLY: of a call whose type arguments are all there, the type of its value at those arguments.
export const POLY = new WeakMap<Node, HTerm>();

type Env = Map<number, Var | null>; // a Bend variable: a variable of the unit, or null where it is erased
const nil = (): Node => ({ $: "Prim", op: P.nil, args: [], ty: ANY });

/** The body of the def k over the parameters of its head. */
export function bodyValues(k: Name, head: Def): Node {
  const { h } = fun_of(k);
  return func(h!, tld_of(k).T, head.params.map((p) => p.v), new Map());
}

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
    env.set(o.ps[0]!.i, args[0]!);
    return func(o.b, all.B(o.ps[0]!), args.slice(1), env);
  }
  if (mat_head(x)) return unsupported("a match");
  if (x.$ === "Let") return open(x, env, (b) => func(b, ty, args, env));
  if (args.length > 0) return unsupported("a body that is a function value");
  const ck = term_spine(x);
  return ck.k === null ? expr(x, ty, env) : call(ck.k, ck.xs, ck.all, undefined, env);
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
      return unsupported("a function value");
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
    if (C.REPORTING) return unsupported("Bool.pick while the report is written");
    if (args.length === 3 && tld?.$ === "Def" && !def_foreign(tld) && fun_runs(tld)) return poly({ $: "Prim", op: P.if, args: args.map((a) => expr(a, null, env)), ty: ANY }, k, all);
  }
  if (k === CLO_APPLY) return { $: "Apply", f: expr(args[0]!, null, env), args: [expr(args[1]!, null, env)], ty: ANY };
  const xs = args.map((a) => mark(expr(a, null, env), a));
  if (intr) {
    if (op === "f32_read") return unsupported("F32.read");
    if (arrayElemType(all, live) && (op === "array_get" || op === "array_get_unchecked" || op === "array_swap")) return unsupported("an array of a declared element type");
    return { $: "Prim", op, args: xs, ty: ANY };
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
