import * as path from "node:path";
import { clExactSym, clSlotSym, ctorName, js_tag } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { DUMMY } from "../emit-cl.ts";
import type { HTerm, Name } from "../emit-cl.ts";
import { DEFPARAMS } from "./file.ts";
import { ctr_live, dom_live, done_live, fun_of, isIOType, tele_unbind, tld_of, ty_adt } from "./terms.ts";
import { CL_LOCKED_SYMBOLS } from "../lower/dup-check.ts";
import { CL_OPTIMIZED, WORDS } from "../lower/intrinsics.ts";
import { file_new } from "../report.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- describe: the root module's functions and the data they take ----
// For the conformance harness: each public function's live parameters and
// result as a type tree, and every data type reached, with the Bend name of
// each constructor and the Lisp symbols the emitter gives it. It reads the
// book the same way emitCl does and emits nothing.

type Quantity = "&0" | "&1" | "&2";

export type Ty =
  | { k: "nat" | "u32" | "char" | "bool" | "string" | "cmp" }
  | { k: "list"; e: Ty; qty?: Quantity }
  | { k: "pair"; a: Ty; b: Ty; lin?: true } // lin: A & B (Sigma<&1, ..>), which is Type; else +Sigma<A, _ => B>, which is Data
  | { k: "adt"; id: string }
  | { k: "no"; why: string };

export interface CtorD {
  key: Name; // book key, "<module>:<Name>" for an imported module
  tag: string; // the constructor's name without its module
  sym: string; // Lisp struct symbol (make-<sym>, +<sym>+, <sym>-p)
  fields: { name: string; acc: string; ty: Ty }[];
}
export interface AdtD {
  id: string;
  key: Name; // the type's book key
  base: boolean; // declared in Base (named without a module in Bend source)
  args: Ty[]; // type arguments
  quantities?: { index: number; value: Quantity }[]; // positions in the full application
  ctors: CtorD[];
}
export interface FnD {
  key: Name;
  pub: string; // the public defun's symbol in the package
  declared: number; // live params in the def's header; the rest are lambdas of its body
  erased: number; // erased params in the def's header (a call in Bend must pass them)
  params: { name: string; ty: Ty }[];
  ret: Ty;
}

export async function describe(corePath: string): Promise<{ fns: FnD[]; adts: Record<string, AdtD> }> {
  C.ROOT_DIR = path.dirname(path.resolve(corePath));
  C.ROOT_FILE = path.resolve(corePath);
  const book = Bend.book_nil();
  try {
    await Bend.book_load(book, path.resolve(corePath), "", new Map());
    Bend.book_valid(book, 0);
  } catch (e: unknown) {
    if (e && typeof e === "object" && (e as { $?: string }).$ === "Err") {
      throw new Error(Bend.err_show(e as Bend.Err));
    }
    throw e;
  }
  C.FL = file_new(book);
  DEFPARAMS.clear();
  const adts: Record<string, AdtD> = {};
  const tyOf = (A: HTerm | null, depth = 0): Ty => {
    if (depth > 20) return { k: "no", why: "deep" };
    const adt = ty_adt(A);
    if (!adt) return { k: "no", why: A ? Bend.term_wnf(C.FL.book, A).$ : "null" };
    const xs: HTerm[] = [];
    const quantities: NonNullable<AdtD["quantities"]> = [];
    const spelling = { None: "&0", Lone: "&1", Many: "&2" } as const;
    adt.x.forEach((x, index) => {
      const v = Bend.term_wnf(C.FL.book, x);
      if (v.$ === "Qua") quantities.push({ index, value: spelling[v.q.$] });
      else xs.push(x);
    });
    switch (adt.k) {
      case "Nat": return { k: "nat" };
      case "U32": return { k: "u32" };
      case "Char": return { k: "char" };
      case "Bool": return { k: "bool" };
      case "String": return { k: "string" };
      case "Cmp": return { k: "cmp" };
      case "List": {
        const qty = quantities[0]?.value;
        return { k: "list", e: tyOf(xs.at(-1) ?? null, depth + 1), ...(qty !== undefined ? { qty } : {}) };
      }
      case "Sigma": {
        const [a, b] = xs;
        const p: Ty = { k: "pair", a: tyOf(a, depth + 1), b: tyOf(Bend.term_wnf(C.FL.book, Bend.App(b, DUMMY)), depth + 1) };
        if (quantities[0]?.value === "&1") p.lin = true;
        return p;
      }
    }
    if (CL_OPTIMIZED[adt.k] || WORDS[adt.k]) return { k: "no", why: adt.k };
    const tld = tld_of(adt.k);
    if (tld?.$ !== "ADT" || tld.c.length === 0) return { k: "no", why: adt.k };
    const args = xs.map((x) => tyOf(x, depth + 1));
    const suffix = quantities.length ? JSON.stringify(quantities) : "";
    const id = adt.k + (args.length ? "<" + args.map((a) => JSON.stringify(a)).join(",") + ">" : "") + suffix;
    if (!adts[id]) {
      const d: AdtD = { id, key: adt.k, base: !!tld.b, args, ...(quantities.length ? { quantities } : {}), ctors: [] };
      adts[id] = d;
      for (const c of tld.c) {
        if (adt.r.includes(c.k)) continue;
        const sym = ctorName(c.k);
        d.ctors.push({
          key: c.k,
          tag: js_tag(c.k),
          sym,
          fields: ctr_live(c, adt.x).map(([, f, T]) => ({
            name: f,
            acc: ctorName(c.k, (s) => `${s}-${clSlotSym(f)}`),
            ty: tyOf(T, depth + 1),
          })),
        });
      }
    }
    return { k: "adt", id };
  };
  const fns: FnD[] = [];
  for (const k of new Set(C.FL.book.order)) {
    if (k.includes(":")) continue;
    const t = tld_of(k);
    if (!done_live(t) || t.b || t.x !== 0) continue;
    if (isIOType(t.T)) continue;
    const { live, ret } = fun_of(k);
    const head = tele_unbind(t.T).doms.slice(0, t.n);
    const declared = head.filter(dom_live).length;
    const ex = clExactSym(k);
    fns.push({
      key: k,
      pub: CL_LOCKED_SYMBOLS.has(ex) ? `bend-${ex}` : ex,
      declared,
      erased: head.length - declared,
      params: live.map(([, n, A]) => ({ name: n, ty: tyOf(A) })),
      ret: tyOf(ret),
    });
  }
  return { fns, adts };
}

