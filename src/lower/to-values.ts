import { C } from "../context.ts";
import { CLO_APPLY, DUMMY, die, memo, probe } from "../emit-cl.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { call_eta, ctr_adt, ctr_doms, ctr_flds, ctr_live, def_foreign, fun_live, fun_of, fun_runs, intr_of, let_live, mat_head, nat_peel, op_name, tele_fill, term_const, term_eta, term_open, term_spine, tld_of, ty_adt, ty_all, ty_peel } from "../frontend/terms.ts";
import { pickSeen } from "../report.ts";
import { fresh, ref } from "../ir/node.ts";
import type { Def, Node, Pat, Var } from "../ir/node.ts";
import { ANY, CHAR, NAT, STRING, U32, tyEq } from "../ir/types.ts";
import type { Ty } from "../ir/types.ts";
import { tyOf } from "./heads.ts";
import { arrayElemType, clTypeOf, js_text, term_ty, ty_data } from "./emit.ts";
import { CL_OPTIMIZED } from "./intrinsics.ts";
import { arm_self, mat_ctrs, mat_rows } from "./match.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Lowering: Bend Terms to the Value Phase ----
// A def's body as value-phase nodes (docs/ir-rfc.md, section 3.4): what is erased is gone,
// each call has its arguments, a constant is a literal. Nothing here depends on which
// parameters are lazy. A shape this lowering does not take throws Unsupported, and the emit stops.

export class Unsupported extends Error {}
export const unsupported = (why: string): never => {
  throw new Unsupported(why);
};

// The operations that are no intrinsic of Bend's: the printer writes each as its own form.
export const P = { sbCon: ":sb-con", sbDone: ":sb-done", f32Read: ":f32-read-raw", natSub: ":-", toWord: ":u32-to-word", wordTail: ":wcon-tail", wordHead: ":wcon-head", bitsOf: ":f32-bits", lt: ":<", aref: ":aref", nil: ":nil", and: ":and", or: ":or", if: ":if", the: ":the", store: ":bstr-store", natAdd: ":nat-chk+", f32Bits: ":f32-from-bits", eager: ":beager", curSpan: ":bstr-span", idxEnd: ":idx>=", curHead: ":cur-head", idxNext: ":idx+1", curSlice: ":cur-slice", curLen: ":cur-len" } as const;
// The operations that make a pair, as code that ends in values. the: declares the element read.
export const PAIR_VALUES: Record<string, (the: (x: string) => string) => string> = {
  array_get: (the) => `(let* (($ga $0) ($gi $1)) (values $ga ${the("(aref $ga (logand $gi (1- (length $ga))))")}))`,
  array_get_unchecked: (the) => `(let* (($ga $0) ($gi $1)) (values $ga ${the("(aref $ga $gi)")}))`,
  array_swap: (the) => `(let* (($ga $0) ($gi $1) ($gv $2) ($gx (logand $gi (1- (length $ga)))) ($go ${the("(aref $ga $gx)")})) (setf (aref $ga $gx) $gv) (values $ga $go))`,
  nat_divmod: () => "(let (($ga $0) ($gb $1)) (declare (type integer $ga $gb)) (if (= $gb 0) (values 0 $ga) (truncate $ga $gb)))",
};
// The Lisp of the operations on a cursor (pass/cursor.ts): its string $0, an index, its end.
export const CUR_FORMS: Record<string, string> = {
  // a buffer filled from the back (pass/loops.ts, toBuilder): a character put in front, and the string at the end
  [P.sbCon]: "(bsb-con $0 $1 $2)",
  [P.sbDone]: "(bsb-done $0 $1 $2)",
  [P.curSpan]: "(bstr-span $0)",
  [P.idxEnd]: "(>= (the fixnum $0) (the fixnum $1))",
  [P.curHead]: "(char-code (schar (the bend-str $0) (the fixnum $1)))",
  [P.idxNext]: "(the fixnum (1+ (the fixnum $0)))",
  [P.curLen]: "(the fixnum (max 0 (- (the fixnum $1) (the fixnum $0))))",
  [P.curSlice]: '(let ((cur-i $1)) (declare (type fixnum cur-i)) (if (>= cur-i (the fixnum $2)) "" (make-bstr-slice $0 cur-i $2)))',
};

// A constant: a literal, or a constructor or one of the operations a constant is written with, over constants.
const ground = (n: Node): boolean =>
  n.$ === "Lit" || ((n.$ === "Make" || (n.$ === "Prim" && (n.op === P.nil || n.op === P.store || n.op === P.f32Bits || n.op === P.natAdd))) && n.args.every(ground));
/** The node is a variable or a constant: an argument that is one is evaluated nowhere. */
export const bare = (n: Node): boolean => n.$ === "Var" || ground(n);

// The fields a match bound that no function of an arm has named yet.
const PENDING = new WeakSet<Var>();
// A call of a def whose own result type is a type parameter has the type at the call's type arguments, when that is one of these.
const POLY_RET: Record<string, Ty> = { "bend-u32": U32, "bend-nat": NAT, boolean: { k: "bool" }, "single-float": { k: "f32" } };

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

// An argument of a call or of an intrinsic, or a let's value: whether the Bend term's type shows and is Data.
function mark(n: Node, t: HTerm): Node {
  if (ty_data(term_ty(t))) n.data = true;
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
    // a field its pattern bound takes the name the arm's function gives it
    if (PENDING.delete(a)) (a as { hint: string }).hint = x.k;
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
// A field is a variable of the pattern, with no name until the arm's function names it: a pattern in a pattern leaves it so.
function match(x: HTerm, ty: HTerm | null, args: Var[], env: Env): Node {
  if (x.$ === "Efq") return { $: "Fail", ty: ANY };
  const on = args[0]!;
  // the matched value has a variable of its own: where the Match is on a parameter that may hold a thunk, it is the value
  const self0 = fresh(C.UNIT, "", on.ty);
  const { adt, rows, self } = memo(C.FL.rows, x, () => {
    const selfVar = probe("~self");
    const r = mat_rows(x, ty, selfVar);
    return { adt: r.adt, rows: r.rows, self: selfVar };
  });
  env.set(self.i, self0);
  if (rows !== null) {
    const arms = rows.map(([h, bits, value, f]) => {
      const fields = Array.from({ length: f }, () => {
        // a row of a Nat gives its predecessor
        const v = fresh(C.UNIT, "", adt.k === "Nat" ? NAT : ANY);
        PENDING.add(v);
        return v;
      });
      return { pat: { k: "lit" as const, value, bits, fields }, body: func(h, null, [...fields, ...args.slice(1)], env) };
    });
    return { $: "Match", on: ref(on), arms, ty: armsTy(arms), num: adt.k, self: self0 };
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
    if (k === "") return { pat: { k: "default" as const }, body: func(h, null, [self0, ...rest], env) };
    // a field that is the matched value itself (a Char is its code) is that variable; the others are the arm's own
    const fields: Var[] = [];
    const at: number[] = [];
    const doms = tyDoms(k, adt);
    const given = Array.from({ length: n }, (_, i) => {
      if (native && native[k]!.elim![i] === "$0") return self0;
      const v = fresh(C.UNIT, "", doms[i] ?? ANY);
      PENDING.add(v);
      fields.push(v);
      at.push(i);
      return v;
    });
    const pat: Pat = at.every((i, j) => i === j) ? { k: "ctor", ctor: k, fields } : { k: "ctor", ctor: k, fields, at };
    return { pat, body: func(h, null, [...given, ...rest], env) };
  });
  return { $: "Match", on: ref(on), arms, ty: armsTy(arms), self: self0 };
}

// The types of the live fields of the constructor k of the type adt, in order; none where they cannot be computed.
function tyDoms(k: Name, adt: Of<"ADT">): Ty[] {
  try {
    return ctr_doms(C.FL.book.ctrs[k]!, adt.x).map((A) => tyAt(() => A));
  } catch {
    return [];
  }
}

// The let's live variables bound around what `body` makes of its body.
function open(x: Of<"Let">, env: Env, body: (b: HTerm) => Node): Node {
  const o = term_open(x);
  const lets: [Var, Node][] = [];
  let_live(x).forEach((on, j) => {
    if (!on) return env.set(o.ps[j]!.i, null);
    const val = mark(expr(x.v[j]!, null, env), x.v[j]!);
    const v = fresh(C.UNIT, x.k[j]!, val.ty.k === "values" ? ANY : val.ty);
    lets.push([v, val]);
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
        // A slice stored into a List<String> or a field is copied out; a string's own rest is
        // stored by bstr-con, which first looks at the slice it was given
        return ty_adt(doms[j] ?? null)?.k === "String" && adt.k !== "String" ? { $: "Prim", op: P.store, args: [e], ty: STRING } : e;
      });
      return { $: "Make", ctor: x.k, args, ty: tyAt(() => adt) };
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
      const v = fresh(C.UNIT, "x", x.$ === "Efq" ? ANY : tyAt(() => ty && ty_all(ty).A));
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

// Base functions whose definition gives 0n for a first operand of 0n without reading the second, while the
// operation the emitter writes for them reads both: a call is a test of the first operand around the operation.
const ZERO_FIRST: ReadonlySet<string> = new Set(["nat_sub", "nat_mul", "nat_min"]);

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
              ? "Bool.pick is a foreign Bend def"
              : !fun_runs(tld)
                ? "Bool.pick has no body here to run"
                : null,
      );
    if (args.length === 3 && tld?.$ === "Def" && !def_foreign(tld) && fun_runs(tld)) return poly({ $: "Prim", op: P.if, args: args.map((a) => expr(a, null, env)), ty: ANY }, k, all);
  }
  if (k === CLO_APPLY) return { $: "Apply", f: expr(args[0]!, null, env), args: [expr(args[1]!, null, env)], ty: ANY };
  const xs = args.map((a) => mark(expr(a, null, env), a));
  if (intr && ZERO_FIRST.has(op)) {
    // the test Bend's definition makes first: the operation itself reads both operands
    const ty = retTy(k, all);
    const plain: Node = { $: "Prim", op, args: xs, ty };
    // a second operand that is a number costs nothing to read; a first one that is a number settles the test here
    if (xs[1]!.$ === "Lit") return plain;
    if (xs[0]!.$ === "Lit") return xs[0]!.value === 0 ? { $: "Lit", value: 0, ty: NAT } : plain;
    const held = xs[0]!.$ === "Var" ? null : fresh(C.UNIT, "", NAT);
    const first = held ? ref(held) : xs[0]!;
    const zero: Node = { $: "Prim", op: "nat_is_lt", args: [first, { $: "Lit", value: 1, ty: NAT }], ty: { k: "bool" } };
    const body: Node = { $: "Prim", op: P.if, args: [zero, { $: "Lit", value: 0, ty: NAT }, { $: "Prim", op, args: [first, xs[1]!], ty }], ty };
    return held ? { $: "Let", v: held, val: xs[0]!, body, ty } : body;
  }
  if (intr) {
    const elem = arrayElemType(all, live);
    return elem && (op === "array_get" || op === "array_get_unchecked" || op === "array_swap") ? { $: "Prim", op, args: xs, ty: retTy(k, all), elem } : { $: "Prim", op, args: xs, ty: retTy(k, all) };
  }
  if (!fun_runs(tld)) die((def_foreign(tld) ? "a live call into foreign def " : "a live call into the law ") + Bend.name_key(k));
  return poly({ $: "Call", def: k, args: xs, ty: retTy(k, all) }, k, all);
}

// The call n of the def k: where k's result type is a type parameter and the call's type arguments are all there, typed at them.
function poly(n: Extract<Node, { $: "Call" | "Prim" }>, k: Name, all: HTerm[] | undefined): Node {
  const tld = tld_of(k);
  if (!all || tld?.$ !== "Def" || all.length !== fun_of(k).n || clTypeOf(fun_of(k).ret, false) !== "t") return n;
  const ty = POLY_RET[clTypeOf(tele_fill(tld.T, all), false)];
  return ty ? { ...n, ty, declared: true } : n;
}

// The type of a value of the Bend type, as far as it shows; any where it cannot be computed.
function tyAt(make: () => HTerm | null | undefined): Ty {
  try {
    return tyOf(make() ?? null);
  } catch {
    return ANY;
  }
}
// The type the arms give, where those that give a value agree.
function armsTy(arms: readonly { body: Node }[]): Ty {
  let out: Ty | null = null;
  for (const { body } of arms) {
    if (body.$ === "Fail") continue;
    if (body.ty.k === "any" || (out && !tyEq(out, body.ty))) return ANY;
    out = body.ty;
  }
  return out ?? ANY;
}
// The result type of a call of the def or intrinsic k: at the call's type arguments where they are all there.
function retTy(k: Name, all: HTerm[] | undefined): Ty {
  const tld = tld_of(k);
  if (tld?.$ !== "Def") return ANY;
  const at = all && all.length === fun_of(k).n ? tyAt(() => tele_fill(tld.T, all)) : ANY;
  return at.k !== "any" ? at : tyAt(() => fun_of(k).ret);
}
