// ---- A Twin That Takes Parameters Apart ----
// The twin of a def for a signature whose parameters are values or products: where the def
// takes a product (a pair, a record emitted as a struct), the twin takes its parts, each a
// parameter of its own that holds a value. Its body is the def's with a Make of those
// parameters where the parameter was, in normal form (pass/normal.ts): a Match on the
// parameter is its arm over the parts. Where the body uses the parameter whole, the Make
// stays, and the product is made there.
//
// The def may be a loop of its own. A Jump to itself gives the twin's parameters: for a
// parameter taken apart, the argument has to be a product being made, as deep as the
// signature takes it apart: a Make, whose arguments are the parts, or a node `apart` can
// give as several values (a call of a def that has a twin for that, an operation that makes a
// pair). The arguments before such a node that are computed are bound first, so they are
// evaluated in the order they were. A def in a loop with other defs has no twin here.
import { clone, fresh, ref, subst } from "../ir/node.ts";
import type { CtorId, DefId, Node, Unit, Var } from "../ir/node.ts";
import { tyShow } from "../ir/types.ts";
import type { Ty } from "../ir/types.ts";
import { PAIR, normal } from "./normal.ts";
import type { Rep } from "./sig.ts";

export interface TwinIn {
  id: DefId;
  params: readonly Var[];
  body: Node; // in the value phase
  loop: readonly DefId[];
}
export interface Twin {
  params: Var[];
  /** For each parameter of the twin: the def's parameter it is, or is a part of. */
  of: number[];
  body: Node;
}
/** The node as several values, as deep as rep takes its value apart; null when it cannot be given so. */
export type Apart = (n: Node, rep: Rep) => Node | null;

type Prod = Extract<Rep, { k: "prod" }>;
const ctorOf = (r: Prod): CtorId => (r.kind === "pair" ? PAIR : r.kind);

/** The types of the parts of a product of type ty; null when ty is no such product. */
export function partTys(u: Unit, ty: Ty, r: Prod): Ty[] | null {
  if (r.kind === "pair") return ty.k === "pair" && r.parts.length === 2 ? [ty.a, ty.b] : null;
  const c = u.ctors.get(r.kind);
  if (ty.k !== "adt" || !c || c.type !== ty.id || c.fields.length !== r.parts.length) return null;
  return u.insts.get(tyShow(ty)) ?? c.fields.map((f) => f.ty);
}

// The names of the parts, after the variable's: v$f and v$s of a pair, v$<slot> of a record.
const partHint = (u: Unit, r: Prod, i: number): string => "$" + (r.kind === "pair" ? "fs"[i] : (u.ctors.get(r.kind)?.fields[i]?.name ?? `r${i}`));

/** The twin, or why there is none. lazy: for each parameter of the def, whether it may hold a thunk. */
export function splitTwin(u: Unit, d: TwinIn, reps: readonly Rep[], lazy: readonly boolean[], apart: Apart = () => null): Twin | string {
  if (d.loop.some((k) => k !== d.id)) return "it is part of a loop that runs several defs";
  if (reps.length !== d.params.length) return "the signature is not of this def";
  const ren = new Map<Var, Var>();
  const own = d.params.map((p) => {
    const w = fresh(u, p.hint, p.ty);
    ren.set(p, w);
    return w;
  });
  const params: Var[] = [];
  const of: number[] = [];
  const map = new Map<Var, Node>();
  let why: string | null = null;
  // the Make that is the value, over new parameters for its parts
  const build = (hint: string, ty: Ty, r: Rep, i: number): Node => {
    if (r.k !== "prod") {
      if (r.k === "cur") why ??= "a cursor inside a product";
      const v = fresh(u, hint, ty);
      params.push(v);
      of.push(i);
      return ref(v);
    }
    const tys = partTys(u, ty, r);
    if (!tys) why ??= `parameter ${i + 1} is no ${r.kind}`;
    const data = r.kind === "pair" ? ty.k === "pair" && !ty.lin : u.types.get(u.ctors.get(r.kind)?.type ?? "")?.kind === "data";
    return { $: "Make", ctor: ctorOf(r), args: r.parts.map((p, j) => build(hint + partHint(u, r, j), tys?.[j] ?? { k: "any" }, p, i)), ty, ...(data ? { data: true as const } : {}) };
  };
  own.forEach((p, i) => {
    const r = reps[i]!;
    if (r.k === "prod") map.set(p, build(p.hint, p.ty, r, i));
    else {
      if (r.k === "cur") why ??= "a cursor parameter";
      params.push(p);
      of.push(i);
    }
  });
  if (why) return why;
  const stillLazy = own.filter((_, i) => lazy[i] && reps[i]!.k !== "prod");
  let body = normal(u, stillLazy, subst(clone(u, d.body, ren), map));

  // the argument as the parts rep takes it apart into; `first` gets what has to be bound around the Jump
  type Wrap = (rest: Node) => Node;
  // held: for each argument in out, whether nobody evaluates it here (it is for a parameter that may hold a thunk)
  const flat = (a: Node, r: Rep, out: Node[], held: boolean[], wraps: Wrap[], what: string, hold = false): void => {
    if (r.k !== "prod") return void (out.push(a), held.push(hold));
    if (a.$ === "Make" && a.ctor === ctorOf(r) && a.args.length === r.parts.length) return a.args.forEach((x, j) => flat(x, r.parts[j]!, out, held, wraps, what));
    const vals = apart(a, r);
    const tys = vals?.ty.k === "values" ? vals.ty.of : null;
    if (!vals || !tys) return void (why ??= `${what} is no product being made`);
    // what is before it and computed is bound first, in order
    out.forEach((x, k) => {
      if (held[k] || x.$ === "Var" || x.$ === "Lit") return;
      const v = fresh(u, "", x.ty);
      wraps.push((rest) => ({ $: "Let", v, val: x, body: rest, ty: rest.ty }));
      out[k] = ref(v);
    });
    const vars = tys.map((t) => fresh(u, "", t));
    wraps.push((rest) => ({ $: "BindValues", vars, val: vals, body: rest, ty: rest.ty }));
    for (const v of vars) (out.push(ref(v)), held.push(false));
  };
  const jumps = (x: Node, tail: boolean): Node => {
    switch (x.$) {
      case "Jump": {
        const out: Node[] = [];
        const held: boolean[] = [];
        const wraps: Wrap[] = [];
        x.args.forEach((a, i) => flat(a, reps[i]!, out, held, wraps, `the argument for parameter ${i + 1} at a call of itself`, lazy[i] === true));
        return wraps.reduceRight<Node>((rest, w) => w(rest), { ...x, args: out });
      }
      case "Let":
        return tail ? { ...x, body: jumps(x.body, true) } : x;
      case "BindValues":
        return tail ? { ...x, body: jumps(x.body, true) } : x;
      case "Match":
        return tail ? { ...x, arms: x.arms.map((a) => ({ pat: a.pat, body: jumps(a.body, true) })) } : x;
      default:
        return x;
    }
  };
  if (d.loop.length > 0) body = jumps(body, true);
  return why ?? { params, of, body };
}
