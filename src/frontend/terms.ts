import { C } from "../context.ts";
import { CLO_APPLY, DUMMY, FV0, die, memo, probe } from "../emit-support.ts";
import type { Dom, Fun, HTerm, Name, Of, Open, Spine } from "../emit-cl.ts";
import { CL_OPERATIONS } from "../codegen/templates.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Term & Type Helpers (from comp.ts) ----

export function tld_of(k: Name): Bend.TLD {
  return C.FL.book.tlds[k];
}

export function dom_live([q]: Dom): boolean {
  return q.$ !== "None";
}

export function op_name(k: Name): string {
  return memo(C.FL.ops, k, () => k.toLowerCase().replace(/[./]/g, "_"));
}

export function intr_of(k: Name): string | undefined {
  const tld = tld_of(k);
  const it =
    tld?.$ === "Def" &&
    tld.i === undefined &&
    tld.b &&
    CL_OPERATIONS[op_name(k)];
  return it || undefined;
}

function lit_call(s: Of<"Lit">): HTerm | null {
  return s.k === "Nat" && s.v > Bend.NAT_LITERAL_MAX
    ? Bend.App(Bend.Ref("U32.to_nat"), Bend.Lit("U32", s.v))
    : null;
}

export function term_force(t: HTerm): HTerm {
  const s = Bend.term_force(t);
  return s.$ !== "Lit"
    ? s
    : memo(C.FL.steps, s.k + s.v, () => lit_call(s) ?? Bend.lit_step(s));
}

export function term_strip(t: HTerm): HTerm {
  return term_force(Bend.term_strip(t));
}

export function term_open(t: Of<"Lam"> | Of<"Let">): Open {
  return memo(C.FL.opens, t, () => {
    const ps = (t.$ === "Lam" ? [t.k] : t.k).map(probe);
    return { ps, b: t.$ === "Lam" ? t.f(ps[0]) : t.f(ps) };
  });
}

export function let_live(t: Of<"Let">): boolean[] {
  const o = term_open(t);
  return o.ps.map((p) => rest_use([o.b], p) > 0);
}

export function tele_unbind(T: HTerm) {
  return memo(C.FL.teles, T, () => Bend.tele_unbind(C.FL.book, T));
}

export function tele_fill(T: HTerm, xs: HTerm[]): HTerm {
  return Bend.tele_fill(C.FL.book, T, xs, Bend.ctx_nil());
}

export function ty_ann(t: HTerm): HTerm | null {
  const v = term_force(t);
  return v.$ === "Ann" ? v.T : null;
}

export function ty_wnf(ty: HTerm | null): HTerm | null {
  const t = ty && Bend.term_wnf(C.FL.book, ty);
  return t?.$ === "Rwt" ? ty_wnf(t.f) : t;
}

export function ty_all(ty: HTerm | null): Of<"All"> {
  return Bend.tele_open(C.FL.book, ty!)!;
}

export function ty_peel(tm: HTerm, ty: HTerm | null): [HTerm, HTerm | null] {
  let x = term_force(tm);
  while (x.$ === "Ann" || x.$ === "Rwt") {
    ty = x.$ === "Ann" ? x.T : ty;
    x = term_force(x.$ === "Ann" ? x.x : x.f);
  }
  return [x, ty];
}

export function ty_erased_wnf(A: HTerm | null): HTerm | null {
  let cur = A;
  for (let d = 0; d < 64 && cur; d++) {
    const t = ty_wnf(cur);
    if (!t || t.$ !== "All" || t.q.$ !== "None") return t;
    cur = t.B(DUMMY);
  }
  return null;
}

export function ty_adt(A: HTerm | null): Of<"ADT"> | null {
  const t = ty_erased_wnf(A);
  return t?.$ === "ADT" ? t : null;
}

export function adt_of(A: HTerm | null): Of<"ADT"> {
  return ty_adt(A)!;
}

function ctr_tail(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  const doms = (
    xs
      ? Bend.tele_unbind(C.FL.book, tele_fill(ctr.T, xs))
      : tele_unbind(ctr.T)
  ).doms;
  return doms.slice(doms.length - ctr.n);
}

export function ctr_live(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  return ctr_tail(ctr, xs).filter(dom_live);
}

export function ctr_doms(ctr: Bend.Ctr, xs?: HTerm[]): HTerm[] {
  return ctr_live(ctr, xs).map(([, , A]) => A);
}

export function ctr_flds(x: Of<"Ctr">): HTerm[] {
  const ds = ctr_tail(C.FL.book.ctrs[x.k]);
  return x.x.filter((_, j) => !ds[j] || dom_live(ds[j]));
}

export function ctr_adt(x: Of<"Ctr">, ty: HTerm | null): [Of<"ADT">, number | null] {
  const f = C.FL.book.ctrs[x.k].f;
  if (!ty && tld_of(f).n) die("a constructor outside a datatype");
  const adt = adt_of(ty ?? Bend.ADT(f, []));
  return [
    adt,
    adt.k === "U32" || adt.k === "F32" ? Bend.u32_from_term(x, adt.k) : null,
  ];
}

export function nat_peel(t: HTerm): [HTerm | null, number] {
  let s = Bend.term_strip(t);
  let n = 0;
  for (; s.$ === "Ctr" && s.k === "Succ"; n++) {
    s = Bend.term_strip(s.x.at(-1)!);
  }
  return s.$ === "Lit"
    ? [null, n + Number(s.v)]
    : s.$ === "Ctr"
      ? [null, n]
      : [s, n];
}

export function term_const(t: HTerm): boolean {
  const s = Bend.term_strip(t);
  return s.$ === "Lit"
    ? lit_call(s) === null
    : s.$ === "Ctr" && memo(C.FL.ground, s, () => s.x.every(term_const));
}

function term_kids(t: HTerm): HTerm[] {
  if (t.$ === "Let") {
    const on = let_live(t);
    return [...t.v.filter((_, j) => on[j]), term_open(t).b];
  }
  if (t.$ === "App") {
    const m = term_spine(t);
    return [m.h, ...m.args];
  }
  return t.$ === "Ann"
    ? [t.x]
    : t.$ === "Lam"
      ? [term_open(t).b]
      : t.$ === "Ctr" && !term_const(t)
        ? ctr_flds(t)
        : t.$ === "Mat"
          ? [t.h, t.m]
          : t.$ === "Rwt"
            ? [t.f]
            : [];
}

export function term_any(
  t: HTerm,
  p: (s: HTerm, tail: boolean) => boolean,
  tail = true,
): boolean {
  const s = term_force(t);
  if (p(s, tail)) {
    return true;
  }
  const kids = term_kids(s);
  return kids.some((x, i) =>
    term_any(
      x,
      p,
      tail &&
        (s.$ === "Let"
          ? i === kids.length - 1
          : "Ann Lam Mat Rwt".includes(s.$)),
    ),
  );
}

export function term_uses(tm: HTerm): Set<number> {
  return memo(C.FL.uses, tm, () => {
    const t = term_force(tm);
    const u = new Set<number>();
    if (t.$ === "Var") u.add(t.i);
    for (const k of term_kids(t)) {
      for (const v of term_uses(k)) u.add(v);
    }
    if (t.$ === "Lam" || t.$ === "Let") {
      for (const p of term_open(t).ps) u.delete(p.i);
    }
    return u.size === 0 ? FV0 : u;
  });
}

export function rest_use(rest: HTerm[], p: Of<"Var">): number {
  return rest.some((r) => term_uses(r).has(p.i)) ? 1 : 0;
}

export function mat_head(t: HTerm): boolean {
  return t.$ === "Mat" || t.$ === "Efq";
}

export function fun_live(x: HTerm, ty: HTerm | null): boolean {
  return mat_head(x) || (x.$ === "Lam" && ty_all(ty).q.$ !== "None");
}

export function def_foreign(tld?: Bend.TLD): tld is Bend.Def & { i: string[] } {
  return tld?.$ === "Def" && tld.i !== undefined;
}

export function done_live(tld?: Bend.TLD): tld is Bend.Def {
  return tld?.$ === "Def" && tld.v !== null;
}

export function fun_runs(tld?: Bend.TLD): tld is Bend.Def {
  return done_live(tld) && !def_foreign(tld) && Boolean(tld.e);
}

export function isIOType(ty: HTerm | null): boolean {
  let cur = ty;
  for (let d = 0; d < 64 && cur; d++) {
    const s = Bend.term_strip(cur);
    const [h] = Bend.term_unapply(s);
    if (h.$ === "Ref" && h.k === "IO") return true;
    const w = Bend.term_wnf(C.FL.book, s);
    const [wh] = Bend.term_unapply(w);
    if (wh.$ === "Ref" && wh.k === "IO") return true;
    if (wh.$ === "ADT" && wh.k === "IO.OP") return true;
    if (w.$ === "All") {
      cur = w.B(DUMMY);
      continue;
    }
    return false;
  }
  return false;
}

function def_raise(t: HTerm, left: number): number {
  const s = term_strip(t);
  if (s.$ === "Lam") {
    const b = term_open(s).b;
    return left > 0 ? def_raise(b, left - 1) : 1 + def_raise(b, 0);
  }
  if (s.$ === "Mat") {
    return Math.min(
      def_raise(s.h, left - 1 + C.FL.book.ctrs[s.k].n),
      def_raise(s.m, left),
    );
  }
  return s.$ === "Efq" ? Infinity : 0;
}

export function fun_of(k: Name): Fun {
  return memo(C.FL.funs, k, () => {
    const tld = tld_of(k);
    if (tld?.$ !== "Def") {
      return { n: 0, h: null, live: [], ret: DUMMY };
    }
    const doms = tele_unbind(tld.T).doms;
    const h = tld.e ? Bend.term_higher(tld.e) : null;
    const n =
      tld.n +
      (h === null ? 0 : Math.min(def_raise(h, tld.n), doms.length - tld.n));
    const live = doms.slice(0, n).filter(dom_live);
    const ret = tele_fill(tld.T, Array(n).fill(DUMMY));
    return { n, h, live, ret };
  });
}

export function term_spine(tm: HTerm): Spine {
  return memo(C.FL.spines, tm, () => {
    const apps: Of<"App">[] = [];
    let h = tm;
    let c = term_force(tm);
    while (c.$ === "Ann" || c.$ === "App") {
      if (c.$ === "App") {
        apps.unshift(c);
        h = c.f;
      }
      c = term_force(c.$ === "App" ? c.f : c.x);
    }
    const tld = c.$ === "Ref" ? tld_of(c.k) : undefined;
    const T = tld?.$ === "Def" ? tld.T : ty_ann(h);
    const qs = T === null || apps.length === 0 ? [] : tele_unbind(T).doms;
    const live = apps.map((_, i) => i >= qs.length || dom_live(qs[i]));
    const all = apps.map((a) => a.x);
    const args = all.filter((_, i) => live[i]);
    const def = c.$ === "Ref" && !intr_of(c.k) && fun_runs(tld) ? c.k : null;
    const need = def === null ? 0 : fun_of(def).live.length;
    const m: Spine = { h, t: c, all, args, live, tld, k: null, xs: args };
    const a = apps[live.lastIndexOf(true)];
    return def !== null && args.length === need
      ? { ...m, k: def, b: (c as Of<"Ref">).b }
      : args.length > need && (def !== null || c.$ !== "Ref")
        ? { ...m, k: CLO_APPLY, xs: [a.f, a.x] }
        : m;
  });
}

export function term_eta(t: HTerm, T: HTerm, n: number): HTerm {
  return n === 0
    ? t
    : Bend.Ann(
        Bend.Lam("x", 0, (y: HTerm) =>
          term_eta(Bend.App(t, y), ty_all(T).B(y), n - 1),
        ),
        T,
      );
}

export function call_eta(t: HTerm): HTerm | null {
  const m = term_spine(t);
  const f = m.t.$ === "Ref" && fun_of(m.t.k);
  return !f || m.args.length >= f.live.length
    ? null
    : term_eta(t, tele_fill(m.tld!.T, m.all), f.n - m.all.length);
}

