import { C } from "../context.ts";
import type { HTerm, Name, Of } from "../emit-cl.ts";
import { ctr_flds, fun_of, term_force, term_spine, term_strip, tld_of, ty_ann } from "../frontend/terms.ts";
import { ty_data } from "./emit.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";

// ---- @unsafe Duplication Check ----
// Bend lets an @unsafe def use a value of any kind more than once: its +
// binders form at any kind. The emitter updates a linear value in place
// (Array.set; the Cell Reuse Pass), so a second use of a non-Data value could read what the first use
// wrote. An @unsafe def that may use a non-Data variable more than once on one
// path is refused; a def of Base that does is emitted as a function that
// signals (DUP_STUBS).
// A use is an occurrence of the variable, a match on it, or, in a match arm,
// the variable rebuilt from the fields the arm bound: Bend's parser writes a
// later mention of a matched variable that way, a constructor whose span is
// that mention's. Uses add along a path and take the larger across the arms of
// a match and the two arms of Bool.pick, of which one runs. A use inside a
// lambda counts once: the closure that holds the value is linear itself, so
// using the closure twice is caught on the closure's own variable.
// A type is Data-kinded when the emitter's ty_data says so (an `is Data`
// datatype, scalars included) or Bend's kinding checks it at Kind(&2) (a type
// parameter declared Data, a meet, ...); any other type is not.


type DupUses = Map<number, number>;
type DupPos = { id: number; used: boolean };
type DupArm = { k: Name; scrut: number; n: number; fields: number[] };
type DupBnd = { id: number; k: Name; q: Bend.Quant; A: HTerm | null; ctx: Bend.Ctx; file?: Bend.File };

function dup_add(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.min(2, (o.get(i) ?? 0) + n));
  return o;
}

function dup_join(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.max(o.get(i) ?? 0, n));
  return o;
}

function dup_same(a?: Bend.Span, b?: Bend.Span): boolean {
  return a !== undefined && b !== undefined && a.file === b.file && a.beg === b.beg && a.end === b.end;
}

// True for a type Bend may copy, in the context ctx at depth d.
function dup_data(A: HTerm | null, ctx: Bend.Ctx, d: number, def: Name): boolean {
  if (A === null) return false;
  if (ty_data(A)) return true;
  try {
    Bend.term_check(C.FL.book, { t: Bend.Ref(def), n: 0, def, qs: [] }, A, Bend.None(), Bend.Typ(Bend.Qua(Bend.Many())), ctx, d);
    return true;
  } catch {
    return false;
  }
}

function dup_tele(ty: HTerm | null): Of<"All"> | null {
  if (ty === null) return null;
  try {
    return Bend.tele_open(C.FL.book, ty);
  } catch {
    return null;
  }
}

// Why the @unsafe def k may not be emitted: a non-Data variable it may use
// more than once on one path; null when there is none.
export function dup_check(k: Name): string | null {
  const h = fun_of(k).h;
  if (h === null) return null;
  let next = 0;
  const bnds: DupBnd[] = [];
  const names: Name[] = [];
  const alias = new Map<number, number>();
  // "<ctor>|<field binders>" -> the binder the arm that bound those fields matched
  const arms = new Map<string, number>();
  const id = (i: number) => alias.get(i) ?? i;
  const one = (i: number): DupUses => new Map([[id(i), 1]]);
  const none = (): DupUses => new Map();
  const bind = (x: Name, q: Bend.Quant, A: HTerm | null, ctx: Bend.Ctx, s?: Bend.Span): [HTerm, Bend.Ctx, number] => {
    const i = next++;
    names[i] = x;
    bnds.push({ id: i, k: x, q, A, ctx, file: s?.file });
    return [Bend.Var(x, i), A === null ? ctx : Bend.ctx_bind(ctx, i, q, x, A), i];
  };
  // a new binder fills the first arm still binding fields, innermost first
  const fill = (pend: DupArm[], i: number): DupArm[] => {
    const j = pend.findIndex((a) => a.fields.length < a.n);
    if (j < 0) return pend;
    const a = { ...pend[j], fields: [...pend[j].fields, i] };
    if (a.fields.length === a.n) arms.set(a.k + "|" + a.fields.join(","), a.scrut);
    return pend.map((b, m) => (m === j ? a : b));
  };
  // the binder whose rebuilt value t is (every node spanning the mention s), or null
  const rebuilt = (t: HTerm, s: Bend.Span): number | null => {
    const x = term_strip(t);
    if (x.$ === "Var") return dup_same(x.s, s) && names[x.i] !== undefined ? id(x.i) : null;
    if (x.$ !== "Ctr" || !dup_same(x.s, s)) return null;
    const ids = x.x.map((y) => rebuilt(y, s));
    if (ids.some((i) => i === null)) return null;
    return arms.get(x.k + "|" + ids.join(",")) ?? null;
  };
  const walk = (t0: HTerm, ty: HTerm | null, ctx: Bend.Ctx, pos: DupPos | null, pend: DupArm[]): DupUses => {
    let t = term_force(t0);
    while (t.$ === "Ann" || t.$ === "Rwt") {
      if (t.$ === "Ann") ty = t.T;
      t = term_force(t.$ === "Ann" ? t.x : t.f);
    }
    // a term other than a lambda or a match, put where a binder is taken, is applied to it
    const at = (u: DupUses) => (pos === null ? u : dup_add(u, one(pos.id)));
    switch (t.$) {
      case "Var":
        return at(t.i >= 0 && names[t.i] !== undefined ? one(t.i) : none());
      case "Lam": {
        const all = dup_tele(ty);
        const [x, c, i] = bind(t.k, all?.q ?? t.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
        if (pos !== null) alias.set(i, id(pos.id));
        return walk(t.f(x), all ? all.B(x) : null, c, null, pos === null ? fill(pend, i) : pend);
      }
      case "Mat": {
        let s: number;
        let c = ctx;
        let p = pend;
        let u = none();
        if (pos !== null) {
          s = id(pos.id);
          if (!pos.used) u = one(s);
        } else {
          const all = dup_tele(ty);
          [, c, s] = bind(all?.k ?? "_", all?.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
          p = fill(pend, s);
          u = one(s);
        }
        const n = C.FL.book.ctrs[t.k]?.n ?? 0;
        if (n === 0) arms.set(t.k + "|", s);
        const hu = walk(t.h, null, c, null, [{ k: t.k, scrut: s, n, fields: [] }, ...p]);
        const mu = walk(t.m, null, c, { id: s, used: true }, p);
        return dup_add(u, dup_join(hu, mu));
      }
      case "Efq":
        return pos !== null && !pos.used ? one(pos.id) : none();
      case "Let": {
        let u = none();
        let c = ctx;
        const xs = t.k.map((x, j) => {
          u = dup_add(u, walk(t.v[j], null, ctx, null, pend));
          const [v, c2] = bind(x, t.q[j], ty_ann(t.v[j]), c, t.s);
          c = c2;
          return v;
        });
        return at(dup_add(u, walk(t.f(xs), ty, c, null, pend)));
      }
      case "App": {
        const m = term_spine(t);
        const args = m.all.filter((_, j) => m.live[j]);
        if (m.t.$ === "Ref" && m.t.k === "Bool.pick" && args.length === 3) {
          const [c, a, b] = args.map((x) => walk(x, null, ctx, null, pend));
          return at(dup_add(c, dup_join(a, b)));
        }
        return at(args.reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), walk(m.h, null, ctx, null, pend)));
      }
      case "Ctr": {
        const r = t.s === undefined ? null : rebuilt(t, t.s);
        if (r !== null) return at(one(r));
        return at(ctr_flds(t).reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), none()));
      }
      default:
        return at(none());
    }
  };
  const uses = walk(h, tld_of(k).T, Bend.ctx_nil(), null, []);
  for (const b of bnds) {
    if (b.q.$ === "None" || (uses.get(b.id) ?? 0) < 2 || dup_data(b.A, b.ctx, next, k)) continue;
    const ns = Array.from({ length: next }, (_, i) => names[i] ?? "_");
    const T = b.A === null ? "unknown type" : Bend.term_show(Bend.term_lower(b.A, next), -1, ns, b.file);
    return `@unsafe def ${Bend.name_key(k)} uses ${b.k} (${T}) more than once: duplicating a non-Data value is not supported`;
  }
  return null;
}

