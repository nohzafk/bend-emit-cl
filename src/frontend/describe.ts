import * as path from "node:path";
import { clExactSym, clSlotSym, ctorName, js_tag } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { DUMMY } from "../emit-support.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { ctr_live, ctr_flds, def_foreign, dom_live, done_live, fun_of, isIOType, let_live, tele_unbind, term_open, term_spine, term_strip, tld_of, ty_adt } from "./terms.ts";
import { CL_LOCKED_SYMBOLS } from "../codegen/locked-symbols.ts";
import { CL_OPTIMIZED } from "../codegen/templates.ts";
import { WORDS } from "../lower/intrinsics.ts";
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
// A field under a parameter: the constructor it is read in (the book key of the constructor of a
// type with several, the pair's for a pair) and the index among the constructor's live fields, at
// most 3 deep. kind: the field counts rounds (a Nat) or is a size (a U32).
export interface Mark {
  path: { c: Name; f: number }[];
  kind: "counts" | "size";
}
export interface FnD {
  key: Name;
  pub: string; // the public defun's symbol in the package
  declared: number; // live params in the def's header; the rest are lambdas of its body
  erased: number; // erased params in the def's header (a call in Bend must pass them)
  // counts: the parameter counts rounds (see counting below)
  // size: a U32 parameter that becomes a count (see sizes below)
  // marks: the same for a field under the parameter (see paths below)
  params: { name: string; ty: Ty; counts?: true; size?: true; marks?: Mark[] }[];
  ret: Ty;
}

// ---- sizes: which U32 parameters become a count ----
// A U32 parameter is a size when the def's body makes a Nat of it by U32.to_nat, with only
// arithmetic on the U32 before and on the Nat after, and passes that to a parameter that counts
// (U32.to_nat(k >> 4n), U32.to_nat(w) * 2n); or when it is passed, itself or under arithmetic, to
// a U32 parameter that is a size. Where the body does not show this by that syntax, the param is
// not a size; a value that is only compared, only stored or used as a number is not one.
// (A def that counts down a local Nat made from the U32 is not recognised.)

// ---- counting: which Nat parameters count rounds ----
// Parameter i of a def counts rounds when the def matches on it with a zero case and a
// successor case, and the predecessor (the variable itself, or a let that only names it)
// is passed, somewhere under the successor case, as the argument of a call at a position
// that counts rounds: the same parameter of the def, or a parameter of another def of the
// book that counts by this rule. A parameter handed on as it is to a position that counts
// rounds counts them too (a def that only starts a loop). A Nat given to a builtin, an expression over the
// predecessor, a U32 or a Nat inside a value do not count. Where the walk cannot follow
// which parameter a lambda or a match field is, that parameter is not counted.

// ---- paths: a count or a size that is a field of a parameter ----
// A slot is a parameter (its index) or a field under one: the index, then for each step the
// constructor and the field index, at most 3 steps (a field of a list element, an array or a
// string has no slot). A def that takes a parameter apart, by a match or a destructuring binding,
// binds its fields to the slots under it, and a slot is marked by the rules of a parameter. A def
// that hands a slot on whole to a parameter of another def carries over the marks under that
// parameter, as the slots under this one.
const SEP = "\u0001";
const MAX_STEPS = 3;
const steps = (slot: string) => (slot.split(SEP).length - 1) / 2;
const under = (slot: string, c: Name, f: number) => slot + SEP + c + SEP + f;

// What a variable is: slot i (pred: false), or a predecessor of it, or unknown.
type Val = { i: string; pred: boolean } | null;
// A value still to be taken by the body of a def: a live parameter or a field, or an erased one.
type Arg = { live: boolean; v: Val };
interface Facts {
  matched: Set<string>; // the live params matched with a zero and a successor case
  edges: { i: string; g: Name; j: number }[]; // the predecessor of param i is argument j of a call of g
  hands: { i: string; g: Name; j: number }[]; // param i itself is argument j of a call of g
  toNat: { i: string; g: Name; j: number }[]; // param i, under arithmetic and U32.to_nat and arithmetic, is argument j of a call of g
  sums: { i: string; g: Name; j: number }[]; // param i, under arithmetic, is argument j of a call of g
}

// The operations a size may pass through: the value of the result grows with the operands.
const U32_ARITH = new Set(["add", "sub", "mul", "and", "or", "xor", "not", "inc", "shl", "shr", "shln", "shrn", "div", "mod", "min", "max"].map((o) => "U32." + o));
const NAT_ARITH = new Set(["add", "sub", "mul", "div", "mod", "min", "max"].map((o) => "Nat." + o));

function count_facts(k: Name): Facts {
  const { n, h } = fun_of(k);
  const facts: Facts = { matched: new Set(), edges: [], hands: [], toNat: [], sums: [] };
  const env = new Map<number, Val>();
  // let-bound names of an expression: the params its U32 value is made of, and the params whose
  // U32.to_nat it is made of
  const envU = new Map<number, string[]>();
  const envN = new Map<number, string[]>();
  const seen = new Set<HTerm>();
  const val = (t: HTerm): Val => {
    const s = term_strip(t);
    return s.$ === "Var" ? (env.get(s.i) ?? null) : null;
  };
  // the params whose U32 value t is made of by arithmetic alone
  const usz = (t: HTerm): string[] => {
    const s = term_strip(t);
    if (s.$ === "Var") {
      const v = env.get(s.i);
      return v && !v.pred ? [v.i] : (envU.get(s.i) ?? []);
    }
    if (s.$ !== "Ref" && s.$ !== "App") return [];
    const m = term_spine(s);
    // each param once: a chain of lets that each use the one before twice would double the list
    return m.t.$ === "Ref" && U32_ARITH.has(m.t.k) ? [...new Set(m.args.flatMap(usz))] : [];
  };
  // the params whose U32.to_nat the Nat t is made of by arithmetic alone
  const natSrc = (t: HTerm): string[] => {
    const s = term_strip(t);
    if (s.$ === "Var") return envN.get(s.i) ?? [];
    if (s.$ !== "Ref" && s.$ !== "App") return [];
    const m = term_spine(s);
    if (m.t.$ !== "Ref") return [];
    if (m.t.k === "U32.to_nat") return m.args.length === 1 ? usz(m.args[0]!) : [];
    return NAT_ARITH.has(m.t.k) ? [...new Set(m.args.flatMap(natSrc))] : [];
  };
  const bind = (t: Of<"Let">) => {
    const o = term_open(t);
    const on = let_live(t);
    o.ps.forEach((p, j) => {
      env.set(p.i, on[j] ? val(t.v[j]) : null);
      envU.set(p.i, on[j] ? usz(t.v[j]!) : []);
      envN.set(p.i, on[j] ? natSrc(t.v[j]!) : []);
    });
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
          const g = (m.t as Of<"Ref">).k;
          for (const i of new Set(natSrc(a))) facts.toNat.push({ i, g, j });
          for (const i of new Set(usz(a))) facts.sums.push({ i, g, j });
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
    // the fields of a type that is no native one are the slots under the value taken apart
    const slot = !native && on.v && !on.v.pred && steps(on.v.i) < MAX_STEPS ? on.v.i : null;
    for (const [c, a] of arms) {
      let fields: number | null = null;
      try {
        fields = adt === "U32" || adt === "F32" ? null : native ? (native[c]?.elim ?? []).length : ctr_live(C.FL.book.ctrs[c]!).length;
      } catch {}
      func(a, fields === null ? null : [...Array.from({ length: fields }, (_, f): Arg => ({ live: true, v: slot === null ? null : { i: under(slot, c, f), pred: false } })), ...rest]);
    }
    if (dflt) func(dflt, [{ live: true, v: null }, ...rest]);
  };
  if (h === null) return facts;
  const doms = tele_unbind(tld_of(k).T).doms.slice(0, n);
  let live = 0;
  func(
    h,
    doms.map((d): Arg => (dom_live(d) ? { live: true, v: { i: String(live++), pred: false } } : { live: false, v: null })),
  );
  return facts;
}

// For each def of the book that is no builtin: which of its live params count rounds, and which
// U32 params are sizes (see sizes below).
function count_rounds(book: Bend.Book): { rounds: Map<Name, Set<string>>; sizes: Map<Name, Set<string>> } {
  const facts = new Map<Name, Facts>();
  for (const k of new Set(book.order)) {
    const t = tld_of(k);
    if (!done_live(t) || t.b || def_foreign(t)) continue;
    try {
      facts.set(k, count_facts(k));
    } catch {}
  }
  const keys = (k: Name, i: number | string) => k + "\0" + i;
  // the marked slots of each def, and what a hand-on of slot e.i to argument e.j of g marks in the
  // def of the call: the marks of g under that argument, moved under e.i
  const byDef = (...sets: Set<string>[]) => {
    const m = new Map<Name, string[]>();
    for (const set of sets)
      for (const key of set) {
        const [k, t] = key.split("\0");
        m.set(k, [...(m.get(k) ?? []), t]);
      }
    return m;
  };
  const carried = (e: { i: string; g: Name; j: number }, marks: Map<Name, string[]>) =>
    (marks.get(e.g) ?? [])
      .filter((t) => t.startsWith(e.j + SEP))
      .map((t) => e.i + t.slice(String(e.j).length))
      .filter((s) => steps(s) <= MAX_STEPS);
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
        if (!facts.get(k)!.edges.some((e) => e.i === i && (counts.has(keys(e.g, e.j)) || handed.has(keys(e.g, e.j))))) {
          counts.delete(key);
          moved = true;
        }
      }
    }
    for (let moved = true; moved; ) {
      moved = false;
      const marks = byDef(counts, handed);
      for (const [k, f] of facts) {
        for (const e of f.hands) {
          const to = keys(e.g, e.j);
          const slots = [...(counts.has(to) || handed.has(to) ? [e.i] : []), ...carried(e, marks)];
          for (const s of slots) {
            if (counts.has(keys(k, s)) || handed.has(keys(k, s))) continue;
            handed.add(keys(k, s));
            moved = grown = true;
          }
        }
      }
    }
  }
  for (const key of handed) counts.add(key);
  const group = (keys: Iterable<string>) => {
    const out = new Map<Name, Set<string>>();
    for (const key of keys) {
      const [k, i] = key.split("\0");
      if (!out.has(k)) out.set(k, new Set());
      out.get(k)!.add(i);
    }
    return out;
  };
  // sizes: a U32 param is a size when arithmetic over it, under U32.to_nat and more arithmetic, is
  // passed to a param that counts, or when arithmetic over it is passed to a param that is a size
  const sizes = new Set<string>();
  for (const [k, f] of facts) for (const e of f.toNat) if (counts.has(keys(e.g, e.j))) sizes.add(keys(k, e.i));
  for (let moved = true; moved; ) {
    moved = false;
    const marks = byDef(sizes);
    for (const [k, f] of facts) {
      for (const e of f.sums) {
        if (sizes.has(keys(e.g, e.j)) && !sizes.has(keys(k, e.i))) {
          sizes.add(keys(k, e.i));
          moved = true;
        }
      }
      for (const e of f.hands) {
        for (const s of carried(e, marks)) {
          if (sizes.has(keys(k, s))) continue;
          sizes.add(keys(k, s));
          moved = true;
        }
      }
    }
  }
  return { rounds: group(counts), sizes: group(sizes) };
}

// The marked fields under parameter i of def k.
function marksOf(k: Name, i: number, marked: Map<Name, Set<string>>, kind: Mark["kind"]): Mark[] {
  return [...(marked.get(k) ?? [])]
    .filter((s) => s.startsWith(i + SEP))
    .map((s) => {
      const p = s.split(SEP).slice(1);
      return { kind, path: Array.from({ length: p.length / 2 }, (_, n) => ({ c: p[2 * n]!, f: Number(p[2 * n + 1]) })) };
    });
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
      case "Nat":
        return { k: "nat" };
      case "U32":
        return { k: "u32" };
      case "Char":
        return { k: "char" };
      case "Bool":
        return { k: "bool" };
      case "String":
        return { k: "string" };
      case "Cmp":
        return { k: "cmp" };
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
  const { rounds, sizes } = count_rounds(C.FL.book);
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
      params: live.map(([, n, A], i) => {
        const marks = [...marksOf(k, i, rounds, "counts"), ...marksOf(k, i, sizes, "size")];
        return { name: n, ty: tyOf(A), ...(rounds.get(k)?.has(String(i)) ? { counts: true as const } : {}), ...(sizes.get(k)?.has(String(i)) ? { size: true as const } : {}), ...(marks.length ? { marks } : {}) };
      }),
      ret: tyOf(ret),
    });
  }
  return { fns, adts };
}
