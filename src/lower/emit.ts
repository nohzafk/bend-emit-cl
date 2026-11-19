import { clSlotSym, ctorName, externFn, isBuiltinCtr, isExtern, name_clean, name_id, name_local, typeName } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { CLO_APPLY, DUMMY, die, memo, probe, tpl } from "../emit-cl.ts";
import type { HTerm, Name, Of, Scope } from "../emit-cl.ts";
import { DEFPARAMS, markThunked } from "../frontend/file.ts";
import { loop_of } from "../frontend/reach.ts";
import { call_eta, ctr_adt, ctr_doms, ctr_flds, ctr_live, def_foreign, fun_live, fun_of, fun_runs, intr_of, let_live, mat_head, nat_peel, op_name, rest_use, tele_fill, tele_unbind, term_const, term_eta, term_force, term_open, term_spine, term_strip, tld_of, ty_adt, ty_all, ty_erased_wnf, ty_peel, ty_wnf } from "../frontend/terms.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./intrinsics.ts";
import { LITS_TABLE_MIN, arm_self, cl_lits_cond, lits_const, lits_spare, lits_table, mat_ctrs, mat_rows } from "./match.ts";
import { sx_parse } from "../opt/strictness.ts";
import type { Sx } from "../opt/strictness.ts";
import { pickSeen, reportLocal, reportRef } from "../report.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Common Lisp Code Generation ----

export function scope_new(def = ""): Scope {
  return { def, fresh: new Map(), binds: [] };
}

export function identSet(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z0-9_$+-]+/g) ?? []);
}

export function ignorableBinds(binds: [string, string][], body: string, indent: string): string {
  const used = identSet(body);
  const unused: string[] = [];
  for (let i = binds.length - 1; i >= 0; i--) {
    const [v, e] = binds[i];
    if (!used.has(v)) unused.push(v);
    for (const tok of e.match(/[A-Za-z0-9_$+-]+/g) ?? []) used.add(tok);
  }
  return unused.length > 0 ? `${indent}(declare (ignorable ${unused.reverse().join(" ")}))\n` : "";
}

export function withScope(sc: Scope, fn: (inner: Scope) => string): string {
  const inner: Scope = { def: sc.def, fresh: sc.fresh, binds: [] };
  const body = fn(inner);
  if (inner.binds.length === 0) return body;
  const bindings = inner.binds.map(([v, e]) => `(${v} ${e})`).join("\n        ");
  const ig = ignorableBinds(inner.binds, body, "    ");
  return `(let* (${bindings})\n${ig}    ${body})`;
}

// The type of a term, where the term says it: an annotation, a literal, a
// constructor of a type without parameters, or a full call of a def.
export function term_ty(tm: HTerm): HTerm | "data" | null {
  const x = term_force(tm);
  if (x.$ === "Ann") return x.T;
  if (x.$ === "Lit") return "data";
  if (x.$ === "Ctr") {
    const f = C.FL.book.ctrs[x.k]?.f;
    const t = f ? tld_of(f) : undefined;
    return t?.$ === "ADT" && t.n === 0 ? { $: "ADT", k: f!, x: [], r: [] } : null;
  }
  const sp = term_spine(tm);
  if (sp.tld?.$ !== "Def" || sp.t.$ !== "Ref") return null;
  if (tele_unbind(sp.tld.T).doms.length !== sp.all.length) return null;
  try {
    return tele_fill(sp.tld.T, sp.all);
  } catch {
    return null;
  }
}

// A type whose values Bend may copy (`is Data`): never updated in place.
// Arrays and `is Type` records may be (Array.set, the Cell Reuse Pass).
export function ty_data(A: HTerm | "data" | null): boolean {
  if (A === "data") return true;
  const t = ty_erased_wnf(A);
  if (t?.$ !== "ADT") return false;
  const tld = tld_of(t.k);
  if (tld?.$ !== "ADT") return false;
  try {
    const K = ty_wnf(tele_fill(tld.T, t.x));
    const g = K?.$ === "Typ" ? ty_wnf(K.g) : null;
    return g?.$ === "Qua" && g.q.$ === "Many";
  } catch {
    return false;
  }
}

// named: k is the name the Bend source gave the value; else the local is the emitter's own.
function emit_hold(sc: Scope, exprs: string[], k: string, terms?: HTerm[], named = false): string[] {
  return exprs.map((ex, i) => {
    // Bend is pure and every local name is unique in its function, so a form
    // already bound in this scope is the same value: bind it once.
    // (pow2(p) + pow2(p) is otherwise 2^p calls; bend's runtime shares them.)
    // Only a Data value: two arrays or two `is Type` records with the same
    // text are two values, each of which may be updated in place. A variable
    // or a forced variable is the one value it names either way.
    const prior = sc.binds.find(([, e]) => e === ex);
    if (prior && (/^[^()\s]+$/.test(ex) || /^\(bforce [^()\s]+\)$/.test(ex) || (terms?.[i] !== undefined && ty_data(term_ty(terms[i]))))) return prior[0];
    const al = name_local(sc, k);
    if (!named) C.FL.held.add(al);
    sc.binds.push([al, ex]);
    return al;
  });
}

function emit_alias(sc: Scope, e: string, k: string): string {
  return C.FL.locals.has(e) ? e : emit_hold(sc, [e], k)[0];
}

export function op_bare(t: HTerm): boolean {
  const s = term_strip(t);
  return s.$ === "Var" || term_const(s);
}

function char_new_str(c: number): string {
  return c >= 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff)
    ? String.fromCodePoint(c)
    : "\uFFFD";
}

export function js_text(t: HTerm): string {
  const s = Bend.term_strip(t);
  return s.$ === "Lit"
    ? String(s.v)
    : s.$ !== "Ctr" || s.k === "SNil"
      ? ""
      : s.k === "Chr"
        ? char_new_str(Bend.u32_from_term(s.x[0])!)
        : js_text(s.x[0]) + js_text(s.x[1]);
}

export function clQuoteString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "\\") out += "\\" + ch;
    else out += ch;
  }
  out += '"';
  return out;
}

function cl_word(k: Name, u: number): string {
  if (k !== "F32") return String(u);
  const v = Bend.f32_from_bits(u);
  if (Number.isNaN(v)) return "(f32-from-bits " + u + ")";
  if (!Number.isFinite(v)) return `(f32-from-bits ${u})`;
  return clF32(v);
}
/** A finite F32 as a Lisp single-float literal. */
export function clF32(v: number): string {
  if (Object.is(v, -0)) return "-0.0f0";
  const str = String(v);
  return str.includes("e") || str.includes("E")
    ? str.replace(/[eE]/, "f")
    : str.includes(".")
      ? str + "f0"
      : str + ".0f0";
}

function cl_open(sc: Scope, x: Of<"Let">): HTerm {
  const o = term_open(x);
  let_live(x).forEach((on, j) =>
    C.FL.names.set(
      o.ps[j].i,
      !on ? "nil" : emit_hold(sc, [cl_expr(sc, x.v[j])], x.k[j], [x.v[j]], true)[0],
    ),
  );
  return o.b;
}

// The Lisp type every element of an Array<T> holds, where T is the type
// argument all[0] of an Array operation and the emitter declares values of T
// with a type of their own: U32 and Char as bend-u32, F32 as single-float.
// Every write into an array (Array.new's initial value, set, swap, ALeaf) is
// a T by Bend's typing, evaluated before it is stored.
export function arrayElemType(all: HTerm[] | undefined, live: boolean[] | undefined): string | null {
  if (!all || !live || all.length === 0 || live[0]) return null;
  switch (ty_adt(all[0])?.k) {
    case "U32":
    case "Char":
      return "bend-u32";
    case "F32":
      return "single-float";
    default:
      return null;
  }
}

function cl_call(sc: Scope, k: Name, args: HTerm[], all?: HTerm[], live?: boolean[]): string {
  const tld = tld_of(k);
  if (tld?.$ === "ADT") {
    return "nil";
  }
  const intr0 = intr_of(k);
  if (intr0 && (op_name(k) === "bool_and" || op_name(k) === "bool_or")) {
    // The second operand runs only when the first does not decide: its own
    // scope, so nothing it binds is computed before the test.
    const a = cl_expr(sc, args[0]);
    const b = withScope(sc, (inner) => cl_expr(inner, args[1]));
    return `(${op_name(k) === "bool_and" ? "and" : "or"} ${a} ${b})`;
  }
  if (k === "Bool.pick" && C.REPORTING)
    pickSeen(
      sc.def,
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
  if (k === "Bool.pick" && args.length === 3 && tld?.$ === "Def" && !def_foreign(tld) && fun_runs(tld)) {
    // Base's Bool.pick forces exactly one of its last two arguments, the one
    // the test selects: an if does the same without a thunk for each. Each
    // arm has its own scope, so nothing it binds is computed before the test.
    const c = cl_expr(sc, args[0]);
    const a = withScope(sc, (inner) => cl_expr(inner, args[1]));
    const b = withScope(sc, (inner) => cl_expr(inner, args[2]));
    const ty = polyRetType(k, all);
    const form = `(if ${c} ${a} ${b})`;
    return ty ? `(the ${ty} ${form})` : form;
  }
  const ext = intr0 || k === CLO_APPLY ? null : externFn(k);
  const lz = intr0 || k === CLO_APPLY ? [] : (ext?.lazy ?? C.LAZY.get(k) ?? []);
  const local = ext || intr0 || k === CLO_APPLY ? null : k;
  const exprs = args.map((x, i) => (lz[i] ? lazy_arg(sc, x, null, local, i) : cl_expr(sc, x)));
  if (k === CLO_APPLY) {
    const [f, x] = exprs;
    return `(funcall ${f} ${x})`;
  }
  const intr = intr_of(k);
  if (intr) {
    const held = exprs.map((e, i) => (op_bare(args[i]) ? e : emit_hold(sc, [e], "x", [args[i]])[0]));
    if (op_name(k) === "f32_read") {
      C.FL.usedCtrs.add("None");
      C.FL.usedCtrs.add("Some");
      const v = name_local(sc, "v");
      const ok = name_local(sc, "ok");
      const someMake = ctorName("Some", (s) => `make-${s}`);
      const noneVal = ctorName("None", (s) => `+${s}+`);
      return `(multiple-value-bind (${v} ${ok}) (f32-read-raw (bstr->string ${held[0]})) (if ${ok} (${someMake} ${v}) ${noneVal}))`;
    }
    const elem = arrayElemType(all, live);
    if (elem) {
      switch (op_name(k)) {
        case "array_get":
          return tpl(`(array-get-as ${elem} $0 $1)`, held);
        case "array_get_unchecked":
          return tpl(`(make-tuple $0 (the ${elem} (aref $0 $1)))`, held);
        case "array_swap":
          return tpl(`(array-swap-as ${elem} $0 $1 $2)`, held);
      }
    }
    return tpl(intr, held);
  }
  if (!fun_runs(tld)) {
    die(
      (def_foreign(tld) ? "a live call into foreign def " : "a live call into the law ") +
        Bend.name_key(k),
    );
  }
  const f = ext?.sym ?? name_id("$", k);
  const call = exprs.length === 0 ? `(${f})` : `(${f} ${exprs.join(" ")})`;
  const ty = ext ? null : polyRetType(k, all);
  return ty ? `(the ${ty} ${call})` : call;
}

// The Lisp type of a call's value where the callee's own return type is a type
// parameter: Bool.pick(U32, c, a, b) is declared to return t, so its value goes
// on as t into every use, which then takes generic arithmetic. The type filled
// in from the call's type arguments, when it is a scalar; else null. Only
// scalars, so no form the later passes match (a pair, a slice) gains a wrapper.
const POLY_RET_TYPES = new Set(["bend-u32", "bend-nat", "boolean", "single-float"]);
function polyRetType(k: Name, all: HTerm[] | undefined): string | null {
  const tld = tld_of(k);
  const fn = fun_of(k);
  if (!all || tld?.$ !== "Def" || all.length !== fn.n || clTypeOf(fn.ret, false) !== "t") return null;
  const t = clTypeOf(tele_fill(tld.T, all), false);
  return POLY_RET_TYPES.has(t) ? t : null;
}

// An argument for a lazy parameter: a constant as it is; a variable marked
// with bpass (a thunk it holds passes on unforced); anything else a thunk
// whose body has its own scope. An accumulator is computed now instead: the
// argument, at a tail call of the def to itself (a loop round), for a
// parameter it reads itself (acc, the caller's own Lisp parameter in that
// place). Kept lazy, each round would wrap the last round's thunk, and forcing
// the chain at the end recurses once per round (csv's rows, 39k rounds deep).
// A call that is not a tail call is left lazy: its chain is no deeper than the
// recursion that built it, which the stack already held.
//
// An argument that is cheap and total (cheapSx) is computed before the call,
// marked with beager so the strictness pass reads it as no use: if the callee
// does not need it, a few operations are lost instead of a thunk made. CALLEE
// and AT name the parameter, for THUNKFREE; null when it is not a def of this
// unit.
function lazy_arg(sc: Scope, x: HTerm, acc: string | null = null, callee: Name | null = null, at = 0): string {
  if (acc && term_strip(x).$ !== "Var" && !term_const(term_strip(x))) {
    const peek = withScope(sc, (inner) => cl_expr(inner, x));
    if (peek.includes(`(bforce ${acc})`)) return cl_expr(sc, x);
  }
  // the call site, for the report
  const site = (): string => `argument for ${fun_of(callee!).live[at]?.[1] ?? `parameter ${at + 1}`} at the call in ${reportRef(name_id("$", sc.def))}`;
  const s = term_strip(x);
  if (s.$ === "Var") {
    const nm = C.FL.names.get(s.i) ?? name_clean(s.k);
    if (nm === "nil") return nm;
    const m = nm.match(/^\(bforce (\S+)\)$/);
    if (m) markThunked(callee, at, () => `${site()} is ${reportLocal(m[1])}, which may hold a thunk`);
    return `(bpass ${m ? m[1] : nm})`;
  }
  if (term_const(s)) return cl_expr(sc, x);
  const body = withScope(sc, (inner) => cl_expr(inner, x));
  const budget: CheapBudget = { n: CHEAP_MAX };
  if (cheapSx(sx_parse(body)[0] ?? "nil", budget)) return `(beager ${body})`;
  markThunked(callee, at, () =>
    `${site()} is not cheap: ${budget.why ?? "it is not cheap and total"}`,
  );
  return `(make-bthunk (lambda () ${body}))`;
}

// Cheap and total: an expression that always ends, without an error, in a
// few operations. Constants and variables (a lazy parameter that may hold a
// thunk is read as (bforce p) or (bpass p), so a plain symbol is a value);
// U32 and Bool operations, U32 comparisons, conditionals and lets of such; a
// constructor, a field read or a test of a data type; a closure, which is made
// and not run. No call of a def, no Nat arithmetic (it fails on overflow), no
// division, no F32 work (a comparison with a NaN signals), no string work,
// nothing that forces a thunk. At most CHEAP_MAX
// forms, so computing one that is not needed costs about as much as the thunk.
export const CHEAP_MAX = 64;
const CHEAP_OPS = new Set([
  "+", "-", "*", "logand", "logior", "logxor", "lognot", "ash", "<", "<=", ">", ">=", "=", "/=",
  "eql", "eq", "not", "null", "and", "or", "if", "when", "unless", "cond", "progn", "values",
  "1+", "1-", "min", "max", "zerop", "bpass", "beager",
  "make-tuple", "tuple-fst", "tuple-snd", "cons", "car", "cdr", "eq-p", "lt-p", "gt-p", "cmp-new",
  "u32-to-word", "word-to-u32",
  // Every array has 2^d >= 1 slots and the index is masked, so a read ends without an error.
  "array-get", "array-get-as",
]);
const NOT_CHEAP_MAKERS = new Set(["make-string", "make-array", "make-list", "make-sequence", "make-hash-table"]);
function accessorSyms(): Set<string> {
  const memo = C.ACCESSORS;
  if (memo && memo.book === C.FL.book) return memo.set;
  const set = new Set<string>();
  for (const ck of Object.keys(C.FL.book.ctrs)) {
    if (isBuiltinCtr(ck)) continue;
    let sym: string;
    try { sym = ctorName(ck); } catch { continue; }
    set.add(`${sym}-p`);
    for (const [, f] of ctr_live(C.FL.book.ctrs[ck])) set.add(`${sym}-${clSlotSym(f)}`);
  }
  C.ACCESSORS = { book: C.FL.book, set };
  return set;
}
// why: for the report, the first check that failed, in words.
type CheapBudget = { n: number; why?: string };
function cheapNo(budget: CheapBudget, why: string): false {
  budget.why ??= why;
  return false;
}
export function cheapSx(e: Sx, budget: CheapBudget): boolean {
  if (--budget.n < 0) return cheapNo(budget, `it takes more than ${CHEAP_MAX} operations, counting the bodies of the defs it calls`);
  if (typeof e === "string") return true;
  if (e.length === 0) return true;
  const [h0, ...xs] = e;
  if (typeof h0 !== "string") return cheapNo(budget, "it calls a function it computes");
  const h = h0.startsWith("cl:") ? h0.slice(3) : h0;
  switch (h) {
    case "lambda": case "function": case "quote":
      return true;
    case "the":
      return cheapSx(xs[1] ?? "nil", budget);
    case "let": case "let*": {
      const binds = (xs[0] as Sx[]) ?? [];
      if (!Array.isArray(binds)) return false;
      for (const b of binds) {
        if (Array.isArray(b) && b.length > 1 && !cheapSx(b[1], budget)) return false;
      }
      return xs.slice(1).every((y) => (Array.isArray(y) && y[0] === "declare") || cheapSx(y, budget));
    }
    case "cond":
      return xs.every((cl) => Array.isArray(cl) && cl.every((y) => cheapSx(y, budget)));
  }
  // a read of a literal match's table: the if around it tests the index against its length
  if (h === "aref" && typeof xs[0] === "string" && xs[0].startsWith("**lits-")) return cheapSx(xs[1] ?? "nil", budget);
  const callCost = C.CHEAP_DEFS.get(h0);
  if (callCost !== undefined) {
    budget.n -= callCost;
    if (budget.n < 0) return cheapNo(budget, `it takes more than ${CHEAP_MAX} operations, counting the bodies of the defs it calls`);
  }
  const ok = callCost !== undefined || CHEAP_OPS.has(h) || (h.startsWith("make-") && !NOT_CHEAP_MAKERS.has(h)) || accessorSyms().has(h0);
  if (!ok) return cheapNo(budget, cheapWhy(h0));
  return xs.every((y) => cheapSx(y, budget));
}
// In words, why a form with head h is not cheap and total. A def of this unit is named
// as reportRef: the report writes its Bend name.
function cheapWhy(h0: string): string {
  const h = h0.startsWith("cl:") ? h0.slice(3) : h0;
  if (h0.startsWith("$")) return `it calls ${reportRef(h0)}`;
  if (h === "bforce") return "it forces a value that may be a thunk";
  if (h === "funcall" || h === "apply") return "it calls a closure";
  if (h.startsWith("nat-") || h === "the-nat") return "it does Nat arithmetic, which can fail on overflow";
  if (["floor", "truncate", "mod", "rem", "/", "ceiling", "round"].includes(h)) return "it divides";
  if (h.startsWith("bstr-") || h.includes("string") || h.includes("char")) return "it works on a string";
  if (h.startsWith("f32-") || h.includes("float")) return "it does F32 work, which can signal on a NaN";
  if (NOT_CHEAP_MAKERS.has(h) || h === "array-new") return "it makes an array";
  return `it uses ${h}, which the pass does not count as cheap and total`;
}

function cl_expr(sc: Scope, tm: HTerm, ty0: HTerm | null = null): string {
  const [x, ty] = ty_peel(tm, ty0);
  switch (x.$) {
    case "Var": {
      return C.FL.names.get(x.i) ?? name_clean(x.k);
    }
    case "Ref":
    case "App": {
      const m = term_spine(x);
      if (m.k !== null) {
        return cl_call(sc, m.k, m.xs, m.all);
      }
      const y = call_eta(x) ?? (m.t.$ !== "Ref" ? m.h : null);
      if (y !== null) {
        return cl_expr(sc, y, ty);
      }
      return cl_call(sc, (m.t as Of<"Ref">).k, m.args, m.all, m.live);
    }
    case "Ctr": {
      const [adt, u] = ctr_adt(x, ty);
      if (u !== null) {
        return cl_word(adt.k, u);
      }
      if (adt.k === "Char" && term_const(x)) {
        return String(Bend.u32_from_term(x.x[0])!);
      }
      if (adt.k === "String" && term_const(x)) {
        return clQuoteString(js_text(x));
      }
      if (adt.k === "Nat") {
        const [b, n] = nat_peel(x);
        return b === null
          ? String(n)
          : `(nat-chk (+ ${cl_expr(sc, b, adt)} ${n}))`;
      }
      const flds = ctr_flds(x);
      const doms = ctr_doms(C.FL.book.ctrs[x.k], adt.x);
      const exprs = flds.map((f, j) => {
        const e = cl_expr(sc, f, doms[j] ?? null);
        // A slice stored into a List<String> or a field is copied out (bstr-store)
        return ty_adt(doms[j] ?? null)?.k === "String" ? `(bstr-store ${e})` : e;
      });
      const native = CL_OPTIMIZED[adt.k];
      if (native) {
        return tpl(native[x.k].intr, exprs);
      }
      C.FL.usedCtrs.add(x.k);
      return exprs.length === 0
        ? ctorName(x.k, (s) => `+${s}+`)
        : `(${ctorName(x.k, (s) => `make-${s}`)} ${exprs.join(" ")})`;
    }
    case "Let": {
      return cl_expr(sc, cl_open(sc, x), ty);
    }
    case "Lam":
    case "Mat":
    case "Efq": {
      if (x.$ === "Lam" && !fun_live(x, ty)) {
        const o = term_open(x);
        C.FL.names.set(o.ps[0].i, "nil");
        return cl_expr(sc, o.b, ty_all(ty).B(DUMMY));
      }
      const arg = name_local(sc, "x");
      const lamBody = withScope(sc, (inner) =>
        cl_func(inner, x, ty, [arg], false),
      );
      const ig = identSet(lamBody).has(arg) ? "" : `(declare (ignorable ${arg})) `;
      return `(lambda (${arg}) ${ig}${lamBody})`;
    }
    default: {
      return "nil";
    }
  }
}

export function cl_func(
  sc: Scope,
  tm: HTerm,
  ty0: HTerm | null,
  args: string[],
  inLoop: boolean,
): string {
  const [x, ty] = ty_peel(tm, ty0);
  if (args.length === 0 && fun_live(x, ty)) {
    const e = cl_expr(sc, x, ty);
    return inLoop ? `(cl:return ${e})` : e;
  }
  if (x.$ === "Lam") {
    const all = ty_all(ty);
    const [e, ...rest] = all.q.$ !== "None" ? args : ["nil", ...args];
    const {
      ps: [v],
      b,
    } = term_open(x);
    const k = e === "nil" || C.FL.locals.has(e) ? e : name_local(sc, x.k);
    C.FL.names.set(v.i, C.LAZYSYM.has(k) ? `(bforce ${k})` : k);
    if (k !== e && rest_use([b], v) > 0) {
      sc.binds.push([k, e]);
    }
    return cl_func(sc, b, all.B(v), rest, inLoop);
  }
  if (mat_head(x)) {
    return cl_match(sc, x, ty, args, inLoop);
  }
  if (x.$ === "Let" || args.length > 0) {
    return cl_func(
      sc,
      x.$ === "Let" ? cl_open(sc, x) : term_eta(x, ty!, 1),
      ty,
      args,
      inLoop,
    );
  }
  const ck = term_spine(x);
  const loop = loop_of(sc.def);
  const at = loop.indexOf(ck.k ?? "");
  if (at >= 0) {
    const lz = C.LAZY.get(ck.k!) ?? [];
    const own = ck.k === sc.def ? (DEFPARAMS.get(sc.def) ?? []) : [];
    const nexts = ck.xs.map((a, i) => `$${i} ${lz[i] ? lazy_arg(sc, a, own[i] ?? null, ck.k!, i) : cl_expr(sc, a)}`);
    if (loop.length > 1) {
      nexts.push(`$pc ${at}`);
    }
    return `(cl:progn (cl:psetq ${nexts.join(" ")}) (cl:go :loop))`;
  }
  const res =
    ck.k === null ? cl_expr(sc, x, ty) : cl_call(sc, ck.k, ck.xs, ck.all);
  return inLoop ? `(cl:return ${res})` : res;
}

function cl_match(
  sc: Scope,
  x: HTerm,
  ty: HTerm | null,
  args: string[],
  inLoop: boolean,
): string {
  if (x.$ === "Efq") {
    return `(error "bend: runtime fail-stop")`;
  }
  const s = C.LAZYSYM.has(args[0])
    ? emit_hold(sc, [`(bforce ${args[0]})`], "t")[0]
    : emit_alias(sc, args[0], "t");
  const { adt, rows, self } = memo(C.FL.rows, x, () => {
    const selfVar = probe("~self");
    const r = mat_rows(x, ty, selfVar);
    return { adt: r.adt, rows: r.rows, self: selfVar };
  });
  const bits = adt.k === "F32" ? `(f32-bits ${s})` : s;
  const wd = (j: number) => {
    let acc = `(u32-to-word ${bits})`;
    for (let i = 0; i < j; i++) acc = `(wcon-tail ${acc})`;
    return acc;
  };
  const native = CL_OPTIMIZED[adt.k];
  const is = (c: Name) => {
    C.FL.usedCtrs.add(c);
    return `(${ctorName(c, (n) => `${n}-p`)} ${s})`;
  };
  const prevSelf = C.FL.names.get(self.i);
  C.FL.names.set(self.i, s);
  try {
    const lv: [string, HTerm, string[]][] =
      rows !== null
        ? rows.map(([a, b, v, f]) => [
            cl_lits_cond(bits, b, v),
            a,
            adt.k === "Nat"
              ? [`(- ${s} ${v})`].slice(0, f)
              : f === 1
                ? [wd(b)]
                : [`(wcon-head ${wd(b)})`, wd(b + 1)].slice(0, f),
          ])
        : mat_ctrs(x, adt).map(([k, h]) => {
            if (k === "" || k === "_") {
              return ["t", h, [s]];
            }
            if (!native) {
              C.FL.usedCtrs.add(k);
              return [
                is(k),
                h,
                ctr_live(C.FL.book.ctrs[k]).map(
                  ([, f]) => `(${ctorName(k, (n) => `${n}-${clSlotSym(f)}`)} ${s})`,
                ),
              ];
            }
            const [arm, n] =
              k === "Chr"
                ? arm_self(h, 1, self, ([p]) => Bend.Ctr("Chr", [p]))
                : [h, Infinity];
            return [
              tpl(native[k].cond ?? "t", [s]),
              arm,
              (native[k].elim ?? []).slice(0, n).map((e) => tpl(e, [s])),
            ];
          });

    const arms = lv.map(([, h, fs]) =>
      withScope(sc, (inner) =>
        cl_func(inner, h, null, [...fs, ...args.slice(1)], inLoop),
      ),
    );
    const last = lv.length - 1;
    const spare =
      rows !== null && adt.k !== "Nat" && lv[last][2].length === 0
        ? lits_spare(rows, (i) => lv[i][2].length === 0 && arms[i] === arms[last])
        : new Set<number>();
    const kept = lv.map((_, i) => i).filter((i) => i !== last && !spare.has(i));
    if (
      rows !== null &&
      adt.k === "U32" &&
      kept.length >= LITS_TABLE_MIN &&
      lv[last][2].length === 0 &&
      kept.every((i) => rows[i][1] >= 32 && lv[i][2].length === 0 && lits_const(arms[i]))
    ) {
      const at = new Map<number, string>();
      for (const i of kept) if (!at.has(rows[i][2])) at.set(rows[i][2], arms[i]);
      const n = Math.max(...at.keys()) + 1;
      if (at.size === n || (lits_const(arms[last]) && n <= 2 * at.size)) {
        const vals = Array.from({ length: n }, (_, k) => at.get(k) ?? arms[last]);
        return `(if (< ${s} ${n}) (aref ${lits_table(vals)} ${s}) ${arms[last]})`;
      }
    }
    const clauses = lv.flatMap(([c], i) =>
      spare.has(i) ? [] : [`    (${i === last ? "t" : c}\n     ${arms[i]})`],
    );
    return clauses.length === 1 ? arms[last] : `(cond\n${clauses.join("\n")})`;
  } finally {
    if (prevSelf === undefined) C.FL.names.delete(self.i);
    else C.FL.names.set(self.i, prevSelf);
  }
}

export function clTypeOf(A: HTerm | null, publicBoundary: boolean): string {
  if (A === null) return "t";
  const adt = ty_adt(A);
  if (adt) {
    switch (adt.k) {
      case "Nat":
        return "bend-nat";
      case "U32":
      case "Char":
        return "bend-u32";
      case "F32":
        return "single-float";
      case "Bool":
        return "boolean";
      case "List":
        return "list";
      case "String":
        return publicBoundary ? "string" : "bend-string-val";
      case "Array":
        return "simple-vector";
      case "Sigma":
        return "tuple";
      case "Cmp":
        return "bend-cmp";
      case "Word":
        return "bend-word";
      case "Word.Nil":
        return "wnil";
      case "Word.Con":
        return "wcon";
      default: {
        const tld = tld_of(adt.k);
        if (!CL_OPTIMIZED[adt.k] && !WORDS[adt.k] && !RUNTIME_BUILTINS.has(adt.k) && tld?.$ === "ADT" && tld.c.length > 0) {
          if (!isExtern(adt.k, "type")) C.FL.usedAdts.add(adt.k);
          return typeName(adt.k);
        }
        return "t";
      }
    }
  }
  const wnf = ty_erased_wnf(A);
  if (wnf?.$ === "All") return "function";
  return "t";
}

