import * as path from "node:path";
import { clExactSym, clSlotSym, ctorName, js_tag } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { DUMMY } from "../emit-cl.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { DEFPARAMS } from "./file.ts";
import { ctr_live, ctr_flds, def_foreign, dom_live, done_live, fun_of, isIOType, let_live, tele_unbind, term_open, term_spine, term_strip, tld_of, ty_adt } from "./terms.ts";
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
  // counts: the parameter counts rounds (see counting below)
  params: { name: string; ty: Ty; counts?: true }[];
  ret: Ty;
}

// ---- counting: which Nat parameters count rounds ----
// Parameter i of a def counts rounds when the def matches on it with a zero case and a
// successor case, and the predecessor (the variable itself, or a let that only names it)
// is passed, somewhere under the successor case, as the argument of a call at a position
// that counts rounds: the same parameter of the def, or a parameter of another def of the
// book that counts by this rule. A parameter handed on as it is to a position that counts
// rounds counts them too (a def that only starts a loop). A Nat given to a builtin, an expression over the
// predecessor, a U32 or a Nat inside a value do not count. Where the walk cannot follow
// which parameter a lambda or a match field is, that parameter is not counted.

// What a variable is: parameter i (pred: false), or a predecessor of it, or unknown.
type Val = { i: number; pred: boolean } | null;
// A value still to be taken by the body of a def: a live parameter or a field, or an erased one.
type Arg = { live: boolean; v: Val };
interface Facts {
  matched: Set<number>; // the live params matched with a zero and a successor case
  edges: { i: number; g: Name; j: number }[]; // the predecessor of param i is argument j of a call of g
  hands: { i: number; g: Name; j: number }[]; // param i itself is argument j of a call of g
}

function count_facts(k: Name): Facts {
  const { n, h } = fun_of(k);
  const facts: Facts = { matched: new Set(), edges: [], hands: [] };
  const env = new Map<number, Val>();
  const seen = new Set<HTerm>();
  const val = (t: HTerm): Val => {
    const s = term_strip(t);
    return s.$ === "Var" ? (env.get(s.i) ?? null) : null;
  };
  const bind = (t: Of<"Let">) => {
    const o = term_open(t);
    const on = let_live(t);
    o.ps.forEach((p, j) => env.set(p.i, on[j] ? val(t.v[j]) : null));
    t.v.forEach((v, j) => on[j] && scan(v));
    return o.b;
  };
  // every call under t: a predecessor passed as an argument is an edge
  const scan = (t: HTerm): void => {
    const s = term_strip(t);
    if (seen.has(s)) return;
    seen.add(s);
    if (s.$ === "Ref" || s.$ === "App") {
      const m = term_spine(s);
      if (m.t.$ === "Ref") {
        m.args.forEach((a, j) => {
          const v = val(a);
          if (v) (v.pred ? facts.edges : facts.hands).push({ i: v.i, g: (m.t as Of<"Ref">).k, j });
        });
      }
      scan(m.h);
      m.args.forEach(scan);
    } else if (s.$ === "Lam") scan(term_open(s).b);
    else if (s.$ === "Let") scan(bind(s));
    else if (s.$ === "Ctr") ctr_flds(s).forEach(scan);
    else if (s.$ === "Mat") {
      scan(s.h);
      scan(s.m);
    }
  };
  // the body t applied to the values st; null where it is not known which they are
  const func = (t: HTerm, st: Arg[] | null): void => {
    const s = term_strip(t);
    if (s.$ === "Let") return func(bind(s), st);
    if (s.$ === "Lam" && (st === null || st.length > 0)) {
      const o = term_open(s);
      env.set(o.ps[0]!.i, st?.[0]?.v ?? null);
      return func(o.b, st && st.slice(1));
    }
    if (s.$ !== "Mat" || st === null || st.length === 0) return scan(s);
    const [on, ...rest] = st;
    const arms: [Name, HTerm][] = [];
    let end: HTerm = s;
    for (let m = term_strip(end); m.$ === "Mat"; m = term_strip(end)) {
      arms.push([m.k, m.h]);
      end = m.m;
    }
    const adt = C.FL.book.ctrs[arms[0]![0]]?.f;
    const dflt = term_strip(end).$ === "Efq" ? null : end;
    if (adt === "Nat") {
      if (arms.some(([c]) => c === "Zero") && arms.some(([c]) => c === "Succ") && on.v && !on.v.pred) facts.matched.add(on.v.i);
      for (const [c, a] of arms) {
        if (c === "Zero") func(a, rest);
        else if (c === "Succ") func(a, [{ live: true, v: on.v && { i: on.v.i, pred: true } }, ...rest]);
        else func(a, null);
      }
      if (dflt) func(dflt, [on, ...rest]);
      return;
    }
    const native = adt === undefined ? undefined : CL_OPTIMIZED[adt];
    for (const [c, a] of arms) {
      let fields: number | null = null;
      try {
        fields = adt === "U32" || adt === "F32" ? null : native ? (native[c]?.elim ?? []).length : ctr_live(C.FL.book.ctrs[c]!).length;
      } catch {}
      func(a, fields === null ? null : [...Array.from({ length: fields }, (): Arg => ({ live: true, v: null })), ...rest]);
    }
    if (dflt) func(dflt, [{ live: true, v: null }, ...rest]);
  };
  if (h === null) return facts;
  const doms = tele_unbind(tld_of(k).T).doms.slice(0, n);
  let live = 0;
  func(h, doms.map((d): Arg => (dom_live(d) ? { live: true, v: { i: live++, pred: false } } : { live: false, v: null })));
  return facts;
}

// For each def of the book that is no builtin: which of its live params count rounds.
function count_rounds(book: Bend.Book): Map<Name, Set<number>> {
  const facts = new Map<Name, Facts>();
  for (const k of new Set(book.order)) {
    const t = tld_of(k);
    if (!done_live(t) || t.b || def_foreign(t)) continue;
    try {
      facts.set(k, count_facts(k));
    } catch {}
  }
  const keys = (k: Name, i: number) => k + "\0" + i;
  const counts = new Set<string>();
  // handed: the params that count because they are handed on as they are to one that counts. It only
  // grows, from nothing (a def that hands its param to itself counts nothing), and each time it has
  // grown the matched params are decided again: one more position counts for their predecessors.
  const handed = new Set<string>();
  for (let grown = true; grown; ) {
    grown = false;
    counts.clear();
    for (const [k, f] of facts) for (const i of f.matched) if (f.edges.some((e) => e.i === i)) counts.add(keys(k, i));
    // the largest set in which each has an edge into the set or into handed: a cycle of defs that
    // pass the predecessor on counts
    for (let moved = true; moved; ) {
      moved = false;
      for (const key of [...counts]) {
        const [k, i] = key.split("\0");
        if (!facts.get(k)!.edges.some((e) => e.i === Number(i) && (counts.has(keys(e.g, e.j)) || handed.has(keys(e.g, e.j))))) {
          counts.delete(key);
          moved = true;
        }
      }
    }
    for (let moved = true; moved; ) {
      moved = false;
      for (const [k, f] of facts) {
        for (const e of f.hands) {
          const to = keys(e.g, e.j);
          if ((counts.has(to) || handed.has(to)) && !counts.has(keys(k, e.i)) && !handed.has(keys(k, e.i))) {
            handed.add(keys(k, e.i));
            moved = grown = true;
          }
        }
      }
    }
  }
  for (const key of handed) counts.add(key);
  const out = new Map<Name, Set<number>>();
  for (const key of counts) {
    const [k, i] = key.split("\0");
    if (!out.has(k)) out.set(k, new Set());
    out.get(k)!.add(Number(i));
  }
  return out;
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
  const rounds = count_rounds(C.FL.book);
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
      params: live.map(([, n, A], i) => ({ name: n, ty: tyOf(A), ...(rounds.get(k)?.has(i) ? { counts: true as const } : {}) })),
      ret: tyOf(ret),
    });
  }
  return { fns, adts };
}

