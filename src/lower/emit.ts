import { clSlotSym, ctorName, isBuiltinCtr, isExtern, typeName } from "../codegen/naming.ts";
import { C } from "../context.ts";
import type { HTerm, Scope } from "../emit-cl.ts";
import { ctr_live, tele_fill, tele_unbind, term_const, term_force, term_spine, term_strip, tld_of, ty_adt, ty_erased_wnf, ty_wnf } from "../frontend/terms.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./intrinsics.ts";
import type { Sx } from "../opt/strictness.ts";
import { reportRef } from "../report.ts";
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

