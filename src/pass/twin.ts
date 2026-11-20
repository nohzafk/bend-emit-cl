// ---- A Twin That Takes Parameters Apart ----
// The twin of a def for a signature whose parameters are values or products: where the def
// takes a product (a pair, a record emitted as a struct), the twin takes its parts, each a
// parameter of its own that holds a value. Its body is the def's with a Make of those
// parameters where the parameter was, in normal form (pass/normal.ts): a Match on the
// parameter is its arm over the parts. Where the body uses the parameter whole, the Make
// stays, and the product is made there.
//
// The def may be a loop of its own. A Jump to itself gives the twin's parameters (flatArgs).
// A def in a loop with other defs has no twin here.
//
// flatArgs gives arguments as the values a list of representations takes them apart into. An
// argument taken apart is, in this order: a Make, whose arguments are the parts; a node the
// caller can give as several values (a call of a def that has a twin for that, an operation
// that makes a pair); or any value, read apart where it is. What is before such an argument
// and computed is bound first, so all is evaluated in the order it was. An argument for a
// parameter that may hold a thunk is evaluated by nobody, so it is taken apart only where
// evaluating it is safe: a variable that holds a value, or what the caller says is.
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
export type Prod = Extract<Rep, { k: "prod" }>;
/** The node as several values, one for each leaf of rep; null when it cannot be given so. */
export type Give = (n: Node, rep: Prod) => Node | null;
export const ctorOf = (r: Prod): CtorId => (r.kind === "pair" ? PAIR : r.kind);

/** The types of the parts of a product of type ty; null when ty is no such product. */
export function partTys(u: Unit, ty: Ty, r: Prod): Ty[] | null {
  if (r.kind === "pair") return ty.k === "pair" && r.parts.length === 2 ? [ty.a, ty.b] : null;
  const c = u.ctors.get(r.kind);
  if (ty.k !== "adt" || !c || c.type !== ty.id || c.fields.length !== r.parts.length) return null;
  // an argument that is no type (an index) may decide what a field is, and the type does not show it
  if (ty.args.some((a) => a.k === "any")) return null;
  return u.insts.get(tyShow(ty)) ?? c.fields.map((f) => f.ty);
}
/** The types of the leaves of rep in a value of type ty; null when ty is not of that shape. */
export function leafTys(u: Unit, ty: Ty, r: Rep): Ty[] | null {
  if (r.k !== "prod") return [ty];
  const tys = partTys(u, ty, r);
  const out: Ty[] = [];
  for (let j = 0; tys && j < tys.length; j++) {
    const sub = leafTys(u, tys[j]!, r.parts[j]!);
    if (!sub) return null;
    out.push(...sub);
  }
  return tys ? out : null;
}

// The names of the parts, after the variable's: v$f and v$s of a pair, v$<slot> of a record.
const partHint = (u: Unit, r: Prod, i: number): string => "$" + (r.kind === "pair" ? "fs"[i] : (u.ctors.get(r.kind)?.fields[i]?.name ?? `r${i}`));

/** A value of type ty as Makes down to rep's leaves, each leaf what `leaf` gives for its path and type; null when
 *  ty is not of that shape. */
export function makeOf(u: Unit, ty: Ty, r: Rep, leaf: (path: string, ty: Ty) => Node, path = ""): Node | null {
  if (r.k !== "prod") return leaf(path, ty);
  const tys = partTys(u, ty, r);
  if (!tys) return null;
  const args: Node[] = [];
  for (let j = 0; j < tys.length; j++) {
    const a = makeOf(u, tys[j]!, r.parts[j]!, leaf, path + partHint(u, r, j));
    if (!a) return null;
    args.push(a);
  }
  const data = r.kind === "pair" ? ty.k === "pair" && !ty.lin : u.types.get(u.ctors.get(r.kind)?.type ?? "")?.kind === "data";
  return { $: "Make", ctor: ctorOf(r), args, ty, ...(data ? { data: true as const } : {}) };
}

export interface FlatCx {
  u: Unit;
  give: Give;
  /** The variable holds a value, never a thunk. */
  value: (v: Var) => boolean;
  /** Evaluating the node where it stands, though nobody did, shows nowhere. */
  safe: (a: Node) => boolean;
}
/** The arguments as reps take them apart, and what has to be bound around the node that takes them; or why not.
 *  held: for each argument, whether it is for a parameter that may hold a thunk. */
export function flatArgs(cx: FlatCx, args: readonly Node[], reps: readonly Rep[], held: readonly boolean[], what: (i: number) => string): { args: Node[]; wrap: (rest: Node) => Node } | string {
  const { u } = cx;
  const out: Node[] = [];
  const kept: boolean[] = []; // nobody evaluates it here
  const wraps: ((rest: Node) => Node)[] = [];
  let why: string | null = null;
  // what is before and computed is bound first, in order
  const bindBefore = (): void =>
    out.forEach((x, k) => {
      if (kept[k] || x.$ === "Var" || x.$ === "Lit") return;
      const v = fresh(u, "", x.ty);
      wraps.push((rest) => ({ $: "Let", v, val: x, body: rest, ty: rest.ty }));
      out[k] = ref(v);
    });
  const atHand = (a: Node): boolean => a.$ === "Lit" || (a.$ === "Var" && cx.value(a.v));
  const top = (r: Prod): Prod => ({ k: "prod", kind: r.kind, parts: r.parts.map(() => ({ k: "val" })) });
  const flat = (a: Node, r: Rep, i: number, hold: boolean): void => {
    if (why) return;
    if (r.k !== "prod") return void (out.push(a), kept.push(hold));
    if (hold && !atHand(a) && !cx.safe(a)) return void (why = `${what(i)} may be left unevaluated`);
    if (a.$ === "Make" && a.ctor === ctorOf(r) && a.args.length === r.parts.length) return a.args.forEach((x, j) => flat(x, r.parts[j]!, i, false));
    const bound = (vals: Node, tys: readonly Ty[]): Var[] => {
      bindBefore();
      const vars = tys.map((t) => fresh(u, "", t));
      // what is bound around the node that gives the values is bound around the rest: the node stands where a loop sees it
      const around = (val: Node, rest: Node): Node => (val.$ === "BindValues" || val.$ === "Let" ? { ...val, body: around(val.body, rest), ty: rest.ty } : { $: "BindValues", vars, val, body: rest, ty: rest.ty });
      wraps.push((rest) => around(vals, rest));
      return vars;
    };
    const all = cx.give(a, r);
    if (all && all.ty.k === "values") {
      for (const v of bound(all, all.ty.of)) (out.push(ref(v)), kept.push(false));
      return;
    }
    const first = r.parts.some((p) => p.k === "prod") ? cx.give(a, top(r)) : null;
    if (first && first.ty.k === "values") return bound(first, first.ty.of).forEach((v, j) => flat(ref(v), r.parts[j]!, i, false));
    // read apart where it is
    const tys = partTys(u, a.ty, r);
    if (!tys) return void (why = `${what(i)} is no ${r.kind}`);
    bindBefore();
    const t = a.$ === "Var" ? a.v : fresh(u, "", a.ty);
    const fields = tys.map((ty) => fresh(u, "", ty));
    wraps.push((rest) => {
      const m: Node = { $: "Match", on: ref(t), arms: [{ pat: { k: "ctor", ctor: ctorOf(r), fields }, body: rest }], ty: rest.ty };
      return a.$ === "Var" ? m : { $: "Let", v: t, val: a, body: m, ty: rest.ty };
    });
    fields.forEach((f, j) => flat(ref(f), r.parts[j]!, i, false));
  };
  args.forEach((a, i) => flat(a, reps[i]!, i, held[i] === true));
  return why ?? { args: out, wrap: (rest) => wraps.reduceRight<Node>((x, w) => w(x), rest) };
}

/** The tree with f of each node its value ends in: through a Let, the arms of a Match, the two ends of a pick.
 *  ty: the type of the new ends, given to the nodes above them. */
export function mapTails(n: Node, f: (t: Node) => Node, pick: (n: Node) => boolean, ty?: Ty): Node {
  const go = (x: Node): Node => {
    const typed = (y: Node): Node => (ty ? { ...y, ty } : y);
    switch (x.$) {
      case "Let":
      case "BindValues":
        return typed({ ...x, body: go(x.body) });
      case "Match":
        return typed({ ...x, arms: x.arms.map((a) => ({ pat: a.pat, body: go(a.body) })) });
      case "Prim":
        return pick(x) ? typed({ ...x, args: [x.args[0]!, go(x.args[1]!), go(x.args[2]!)] }) : f(x);
      default:
        return f(x);
    }
  };
  return go(n);
}

export interface SplitCx {
  give: Give;
  /** Evaluating the node early is safe; thunks: the variables that may hold a thunk. */
  safe: (a: Node, thunks: ReadonlySet<Var>) => boolean;
  /** The node is a choice of its second or third argument by its first. */
  pick: (n: Node) => boolean;
  /** Run on the body before its Jumps are given the twin's parameters: own are the def's parameters as the body
   *  names them (one taken apart is read nowhere). */
  sites: (body: Node, own: readonly Var[]) => Node;
}

/** The twin, or why there is none. lazy: for each parameter of the def, whether it may hold a thunk. */
export function splitTwin(u: Unit, d: TwinIn, reps: readonly Rep[], lazy: readonly boolean[], cx: Partial<SplitCx> = {}): Twin | string {
  if (d.loop.some((k) => k !== d.id)) return "it is part of a loop that runs several defs";
  if (reps.length !== d.params.length) return "the signature is not of this def";
  const hasCur = (r: Rep): boolean => r.k === "cur" || (r.k === "prod" && r.parts.some(hasCur));
  if (reps.some(hasCur)) return "a cursor parameter";
  const ren = new Map<Var, Var>();
  const own = d.params.map((p) => {
    const w = fresh(u, p.hint, p.ty);
    ren.set(p, w);
    return w;
  });
  const params: Var[] = [];
  const of: number[] = [];
  const map = new Map<Var, Node>();
  for (const [i, p] of own.entries()) {
    const r = reps[i]!;
    const leaf = (path: string, ty: Ty): Node => {
      const v = r.k === "prod" ? fresh(u, p.hint + path, ty) : p;
      params.push(v);
      of.push(i);
      return ref(v);
    };
    const made = makeOf(u, p.ty, r, leaf);
    if (!made) return `parameter ${i + 1} is no ${r.k === "prod" ? r.kind : "value"}`;
    if (r.k === "prod") map.set(p, made);
  }
  const thunks = new Set(own.filter((_, i) => lazy[i] && reps[i]!.k !== "prod"));
  let body = normal(u, [...thunks], subst(clone(u, d.body, ren), map));
  if (cx.sites) body = cx.sites(body, own);
  if (d.loop.length === 0) return { params, of, body };
  const fcx: FlatCx = { u, give: cx.give ?? (() => null), value: (v) => !thunks.has(v), safe: (a) => cx.safe?.(a, thunks) ?? false };
  let why: string | null = null;
  body = mapTails(
    body,
    (x) => {
      if (x.$ !== "Jump") return x;
      const f = flatArgs(fcx, x.args, reps, lazy, (i) => `the argument for parameter ${i + 1} at a call of itself`);
      if (typeof f === "string") return ((why ??= f), x);
      return f.wrap({ ...x, args: f.args });
    },
    cx.pick ?? (() => false),
  );
  return why ?? { params, of, body };
}
