import { imageTwin, isExtern, keyModule, name_id, typeName } from "../codegen/naming.ts";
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
  if (errs.length > 0) die(`the unit is not well formed: ${errs.slice(0, 20).join("\n")}`);
  if (process.env.BEND_EMIT_IR_CHECK === "stats") console.error(`IRSTAT types=${C.UNIT.types.size} ctors=${C.UNIT.ctors.size} defs=${C.UNIT.defs.size} insts=${C.UNIT.insts.size} mixed=${INST_MIXED.size}`);
}

/** A new unit for the file being emitted: every data type and constructor of the book, in the book's order. */
export function unitReset(): void {
  TWINS.clear();
  REACHED.clear();
  const u = unitNew();
  DEFS.clear();
  INST_DEPTH.clear();
  INST_MIXED.clear();
  C.UNIT = u;
  // a unit is one module, or the modules of an image, Base among them as ""
  if (C.IMAGE) for (const m of C.IMAGE.mods.values()) u.modules.set(m.id, { id: m.id, pkg: m.pkg, file: m.id === "" ? "base" : m.id });
  else u.modules.set("", { id: "", pkg: "", file: "" });
  for (const [k, t] of Object.entries(C.FL.book.tlds)) {
    if (t.$ !== "ADT") continue;
    const n = tele_unbind(t.T).doms.length;
    u.types.set(k, { id: k, module: C.IMAGE ? keyModule(k) : "", kind: kindAt(k, Array(n).fill(DUMMY)), params: t.n, ctors: t.c.map((c) => c.k) });
  }
  for (const k of Object.keys(C.FL.book.ctrs)) {
    const ctr = C.FL.book.ctrs[k]!;
    const rep: CtorD["rep"] = CL_OPTIMIZED[ctr.f] || WORDS[ctr.f] || RUNTIME_BUILTINS.has(ctr.f) ? "native" : "struct";
    u.ctors.set(k, { id: k, type: ctr.f, rep, fields: ctr_live(ctr).map(([, f, A]) => ({ name: f, ty: tyOf(A) })) });
  }
}

// The instances of the product types under A, to this depth.
const INST_MAX_DEPTH = 8;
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
  if (depth < INST_MAX_DEPTH) for (const T of doms) instances(T, depth + 1);
}

/** The twins: defs a pass made, which Bend's book does not hold. */
export const TWINS = new Set<Name>();
/** A twin's head, under its Lisp name. */
export function headTwin(d: Def, fname: string, of: Name): void {
  imageTwin(d.id, of, fname);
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
    module: C.IMAGE?.owner.get(k) ?? "",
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
    module: C.IMAGE?.owner.get(k) ?? "",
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
// A host that calls a public function builds its arguments and reads its result: it needs the
// definition of every data type in them, also of one the code itself neither makes nor reads
// (a record of another module that the core only carries along).
const REACHED = new Set<string>();
/** Marks for emission the data types under the type: through lists, arrays, pairs, type arguments and the fields of constructors. */
export function reachTy(ty: Ty): void {
  if (ty.k === "list" || ty.k === "array") return reachTy(ty.e);
  if (ty.k === "pair") return void (reachTy(ty.a), reachTy(ty.b));
  if (ty.k !== "adt") return;
  ty.args.forEach(reachTy);
  if (REACHED.has(ty.id)) return;
  REACHED.add(ty.id);
  clTy(ty);
  for (const c of C.UNIT.types.get(ty.id)?.ctors ?? []) for (const f of C.UNIT.ctors.get(c)?.fields ?? []) reachTy(f.ty);
}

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

/** The types of the def's Lisp signature, marking its data types as used. */
export function defClTypes(d: Def): { params: string[]; results: string[] } {
  const params = d.params.map((p) => (p.mode === "lazy" ? "t" : clTy(p.v.ty)));
  const results = d.ret.k === "values" ? d.ret.of.map(clTy) : [clTy(d.ret)];
  return { params, results };
}


/**
 * The Lisp type a read from untyped storage is told, or null. A type that is one of several structs is not told:
 * the check walks them all, and SBCL gains nothing the tests of a match do not give it.
 */
export function readTy(ty: Ty): string | null {
  if (ty.k === "string" || ty.k === "any" || ty.k === "values") return null;
  if (ty.k === "adt" && (C.UNIT.types.get(ty.id)?.ctors.length ?? 0) !== 1) return null;
  const t = clTy(ty);
  return t === "t" ? null : t;
}
