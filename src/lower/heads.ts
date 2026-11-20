import { TUPLE, clSlotSym, ctorName, isExtern, name_id, typeName } from "../codegen/naming.ts";
import type { PairPart, PairParts, ProdKind } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { DUMMY, die } from "../emit-cl.ts";
import type { HTerm, Name } from "../emit-cl.ts";
import { openAbi } from "../frontend/file.ts";
import { loop_of } from "../frontend/reach.ts";
import { ctr_doms, ctr_live, fun_of, tele_fill, tele_unbind, tld_of, ty_adt, ty_erased_wnf, ty_wnf } from "../frontend/terms.ts";
import { fresh, unitNew } from "../ir/node.ts";
import type { CtorD, Def, Mode, TypeD } from "../ir/node.ts";
import { ANY, tyShow } from "../ir/types.ts";
import { validate } from "../ir/validate.ts";
import type { Ty } from "../ir/types.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./intrinsics.ts";
// ---- Heads ----
// The unit's type table and the head of each def, lowered from the Bend book (docs/ir-rfc.md,
// section 3.1), and what the passes over the emitted text ask of them: they find a def's head
// by the Lisp name of its defun. A def's body is the machine-phase node of the last round
// (a def of a loop holds the whole loop, entered at its own arm); the passes still read its text.
// A head's inline rule, its origin and its module are not filled in yet.

const DEFS = new Map<string, Def>(); // by the Lisp name of the defun
const KINDS = new Map<string, ProdKind | null>(); // the record kind of each Data type asked for
const PARTS = new Map<string, { params: PairParts[]; ret: PairParts }>(); // by the Lisp name of the defun
const INST_DEPTH = new Map<string, number>(); // the least depth each of Unit.insts was filled at
const INST_MIXED = new Set<string>(); // the keys two instances with different fields share

const TY_DEPTH = 16;
const NAMED: Record<string, Ty> = { Nat: { k: "nat" }, U32: { k: "u32" }, Char: { k: "char" }, F32: { k: "f32" }, Bool: { k: "bool" }, String: { k: "string" } };

/** The type of a value of the Bend type A, as far as it shows: an argument that is no type, or a type under a binder, is any. */
export function tyOf(A: HTerm | null, depth = 0): Ty {
  if (A === null || depth > TY_DEPTH) return ANY;
  try {
    const adt = ty_adt(A);
    if (!adt) return ty_erased_wnf(A)?.$ === "All" ? { k: "fn", params: [], ret: ANY } : ANY; // a function's own type is not lowered yet
    const named = NAMED[adt.k];
    if (named) return named;
    const arg = (i: number): Ty => (i < adt.x.length ? tyOf(adt.x[i]!, depth + 1) : ANY);
    // what it holds is its last argument: the ones before are no types
    if (adt.k === "List" || adt.k === "Array") return { k: adt.k === "List" ? "list" : "array", e: arg(adt.x.length - 1) };
    if (adt.k === "Sigma") {
      const doms = fieldsOf(adt.k, adt.x);
      if (doms?.length === 2) return { k: "pair", a: tyOf(doms[0]!, depth + 1), b: tyOf(doms[1]!, depth + 1), lin: !isData(adt.k, adt.x) };
    }
    return { k: "adt", id: adt.k, args: adt.x.map((_, i) => arg(i)) };
  } catch {
    return ANY;
  }
}

/** The types of the live fields of the one constructor of the type k at the arguments xs, or null. */
function fieldsOf(k: Name, xs: HTerm[]): HTerm[] | null {
  const tld = tld_of(k);
  const ctr = tld?.$ === "ADT" && tld.c.length === 1 ? C.FL.book.ctrs[tld.c[0].k] : undefined;
  if (!ctr) return null;
  try {
    return ctr_doms(ctr, xs);
  } catch {
    return null;
  }
}

function isData(k: Name, xs: HTerm[]): boolean {
  return kindAt(k, xs) === "data";
}
function kindAt(k: Name, xs: HTerm[]): TypeD["kind"] {
  const tld = tld_of(k);
  if (tld?.$ !== "ADT") return "other";
  try {
    const K = ty_wnf(tele_fill(tld.T, xs));
    const g = K?.$ === "Typ" ? ty_wnf(K.g) : null;
    return g?.$ !== "Qua" ? "other" : g.q.$ === "Many" ? "data" : g.q.$ === "Lone" ? "type" : "other";
  } catch {
    return "other";
  }
}


/** The unit must be well formed, or the emit stops. */
export function unitCheck(): void {
  const errs = validate(C.UNIT);
  if (errs.length > 0) die(`the unit is not well formed:\n${errs.slice(0, 20).join("\n")}`);
  if (process.env.BEND_EMIT_IR_CHECK === "stats") console.error(`IRSTAT types=${C.UNIT.types.size} ctors=${C.UNIT.ctors.size} defs=${C.UNIT.defs.size} insts=${C.UNIT.insts.size} mixed=${INST_MIXED.size}`);
}

/** A new unit for the file being emitted: every data type and constructor of the book, in the book's order. */
export function unitReset(): void {
  TWINS.clear();
  const u = unitNew();
  DEFS.clear();
  KINDS.clear();
  PARTS.clear();
  INST_DEPTH.clear();
  INST_MIXED.clear();
  C.UNIT = u;
  u.modules.set("", { id: "", pkg: "", file: "" }); // a unit is one module until the whole image is one unit
  for (const [k, t] of Object.entries(C.FL.book.tlds)) {
    if (t.$ !== "ADT") continue;
    const n = tele_unbind(t.T).doms.length;
    u.types.set(k, { id: k, module: "", kind: kindAt(k, Array(n).fill(DUMMY)), params: t.n, ctors: t.c.map((c) => c.k) });
  }
  for (const k of Object.keys(C.FL.book.ctrs)) {
    const ctr = C.FL.book.ctrs[k]!;
    const rep: CtorD["rep"] = CL_OPTIMIZED[ctr.f] || WORDS[ctr.f] || RUNTIME_BUILTINS.has(ctr.f) ? "native" : "struct";
    u.ctors.set(k, { id: k, type: ctr.f, rep, fields: ctr_live(ctr).map(([, f, A]) => ({ name: f, ty: tyOf(A) })) });
  }
}

const PAIR_PART_DEPTH = 8;
// The instances of the product types under A, to the depth partsOf reads them at.
function instances(A: HTerm | null, depth: number): void {
  const adt = ty_adt(A);
  if (!adt) return;
  const doms = fieldsOf(adt.k, adt.x);
  if (!doms) return;
  const ty = tyOf(A);
  if (ty.k === "adt") {
    const key = tyShow(ty);
    const at = INST_DEPTH.get(key);
    if (at !== undefined && at <= depth) return;
    const fields = doms.map((T) => tyOf(T));
    const had = C.UNIT.insts.get(key);
    if (had && (had.length !== fields.length || had.some((t, i) => tyShow(t) !== tyShow(fields[i]!)))) INST_MIXED.add(key);
    C.UNIT.insts.set(key, fields);
    INST_DEPTH.set(key, depth);
  }
  if (depth < PAIR_PART_DEPTH) for (const T of doms) instances(T, depth + 1);
}

/** The twins: defs a pass made, which Bend's book does not hold. */
export const TWINS = new Set<Name>();
/** A twin's head, under its Lisp name. */
export function headTwin(d: Def, fname: string): void {
  C.UNIT.defs.set(d.id, d);
  DEFS.set(fname, d);
  TWINS.add(d.id);
}

/** The head of the def k, made at the first call. */
export function headOf(k: Name): Def {
  const fname = name_id("$", k);
  const hit = DEFS.get(fname);
  if (hit) return hit;
  const { live, ret } = fun_of(k);
  const u = C.UNIT;
  for (const [, , A] of live) instances(A, 1);
  instances(ret, 1);
  const d: Def = {
    id: k,
    module: "",
    params: live.map(([, x, A]) => ({ v: fresh(u, x, tyOf(A)), mode: "strict" })),
    ret: tyOf(ret),
    body: null,
    loop: loop_of(k),
    inline: "no",
    open: openAbi(k),
    origin: { def: k, file: "", line: 0, variant: null },
  };
  u.defs.set(k, d);
  DEFS.set(fname, d);
  return d;
}

/** The head of a def of another unit that this one calls, made at the first call: no body, and lazy as its interface says. */
export function headExtern(k: Name, lazy: boolean[]): void {
  const u = C.UNIT;
  if (u.defs.has(k)) return;
  const { live, ret } = fun_of(k);
  u.defs.set(k, {
    id: k,
    module: "",
    params: live.map(([, x, A], i) => ({ v: fresh(u, x, tyOf(A)), mode: lazy[i] ? "lazy" : "strict" })),
    ret: tyOf(ret),
    body: null,
    loop: [],
    inline: "no",
    open: true,
    origin: { def: k, file: "", line: 0, variant: null },
  });
}

/** The def's parameters as its emitted body names them, and how each is passed in this round. */
export function headParams(k: Name, names: string[], modes: Mode[]): void {
  const d = headOf(k);
  d.params.forEach((p, i) => {
    // a variable's hint is its Lisp name for now, and the name is known only here
    (p.v as { hint: string }).hint = names[i]!;
    p.mode = modes[i]!;
  });
  // a lazy parameter's type is declared where it is forced: the file then emits the type
  for (const p of d.params) if (p.mode === "lazy") clTy(p.v.ty);
}

/** The Lisp type of a value of the type. A data type the file emits is marked as used. */
export function clTy(ty: Ty): string {
  switch (ty.k) {
    case "nat":
      return "bend-nat";
    case "u32":
    case "char":
      return "bend-u32";
    case "f32":
      return "single-float";
    case "bool":
      return "boolean";
    case "bstr":
      return "bend-str";
    case "idx":
      return "fixnum";
    case "list":
      return "list";
    case "string":
      return "bend-string-val";
    case "array":
      return "simple-vector";
    case "pair":
      return "tuple";
    case "fn":
      return "function";
    case "any":
    case "values":
      return "t";
    case "adt": {
      const own: Record<string, string> = { Sigma: "tuple", Cmp: "bend-cmp", Word: "bend-word", "Word.Nil": "wnil", "Word.Con": "wcon" };
      if (Object.hasOwn(own, ty.id)) return own[ty.id]!;
      const t = C.UNIT.types.get(ty.id);
      if (!t || t.ctors.length === 0 || CL_OPTIMIZED[ty.id] || WORDS[ty.id] || RUNTIME_BUILTINS.has(ty.id)) return "t";
      if (!isExtern(ty.id, "type")) C.FL.usedAdts.add(ty.id);
      return typeName(ty.id);
    }
  }
}

// The kind of a record type the Pair Values Pass takes apart: an `is Data` type
// with one constructor, emitted as a struct with at least one field. A Data record
// is never written into and has no identity, so its fields kept in values are the
// record. An `is Type` record stays whole: the Cell Reuse Pass fills it in place.
function recordKind(id: string): ProdKind | null {
  const t = C.UNIT.types.get(id);
  if (!t || t.kind !== "data") return null;
  const hit = KINDS.get(id);
  if (hit !== undefined) return hit;
  let out: ProdKind | null = null;
  const c = t.ctors.length === 1 ? C.UNIT.ctors.get(t.ctors[0]!) : undefined;
  if (c && c.rep === "struct" && c.fields.length > 0) {
    try {
      // the names the printer makes it with and reads it with
      out = {
        type: typeName(id),
        make: ctorName(c.id, (s) => `make-${s}`),
        acc: c.fields.map((f) => ctorName(c.id, (s) => `${s}-${clSlotSym(f.name)}`)),
        leaf: c.fields.map((f) => clSlotSym(f.name)),
        code: c.fields.map((_, i) => `r${i}`),
      };
    } catch {
      // a type of another package that does not emit it: never made here
    }
  }
  KINDS.set(id, out);
  return out;
}
/** The record kinds of the Data types that the heads made so far hold. */
export function recordKinds(): ProdKind[] {
  return [...KINDS.values()].filter((k): k is ProdKind => k !== null);
}

// The components of a product type, all of its fields live: for a pair, its two
// types; for a record, the types of its constructor's fields at the type's
// arguments. A snd type that depends on fst is any, so it stays t. A component's
// Lisp type is one the emitter declares without emitting a definition for it,
// else t. A component that is a product has its components too, to a depth of
// PAIR_PART_DEPTH.
const PAIR_PART_TYPES = new Set(["bend-u32", "bend-nat", "single-float", "boolean", "simple-vector", "list", "tuple"]);
function partsOf(ty: Ty, depth = 1): PairParts {
  let k: ProdKind | null;
  let fields: Ty[] | undefined;
  if (ty.k === "pair") [k, fields] = [TUPLE, [ty.a, ty.b]];
  else if (ty.k === "adt" && C.UNIT.types.get(ty.id)?.ctors.length === 1) {
    k = recordKind(ty.id);
    const key = tyShow(ty);
    fields = INST_MIXED.has(key) ? undefined : C.UNIT.insts.get(key);
  } else return null;
  if (!k || !fields || fields.length !== k.acc.length) return null;
  const part = (T: Ty): PairPart => {
    const t = clTy(T);
    return { t: PAIR_PART_TYPES.has(t) ? t : "t", sub: depth < PAIR_PART_DEPTH ? partsOf(T, depth + 1) : null };
  };
  return { k, parts: fields.map(part) };
}

/** Computes the components of the def's product parameters and result; cl_def calls it each time it emits the def. */
export function headParts(k: Name): void {
  const d = headOf(k);
  PARTS.set(name_id("$", k), { params: d.params.map((p) => partsOf(p.v.ty)), ret: partsOf(d.ret) });
}
/** The components of the product parameters and result of the def whose defun has the name. */
export function pairPartsOf(fname: string): { params: PairParts[]; ret: PairParts } | undefined {
  return PARTS.get(fname);
}

/**
 * Of the defun with the name, the Lisp type of what each lazy parameter holds once forced, by
 * the parameter's name in the body; a name two arms of a loop give different types has null.
 */
export function forceTypesOf(fname: string): Map<string, string | null> | undefined {
  const d = DEFS.get(fname);
  if (!d) return undefined;
  const out = new Map<string, string | null>();
  for (const k of d.loop.length > 0 ? d.loop : [d.id]) {
    for (const p of C.UNIT.defs.get(k)?.params ?? []) {
      if (p.mode !== "lazy") continue;
      const ty = clTy(p.v.ty);
      out.set(p.v.hint, out.has(p.v.hint) && out.get(p.v.hint) !== ty ? null : ty);
    }
  }
  return out;
}
