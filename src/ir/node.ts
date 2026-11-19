// ---- IR: Nodes, Defs and the Unit ----
// docs/ir-rfc.md, sections 3.1, 3.3 and 3.4. A unit is in one of two phases. In the value
// phase a body is erased Bend: no thunk, no loop, no write. Lowering to the machine phase
// reads each parameter's mode and adds thunks and forces, loops, field reads, several values
// and writes into a record.
import { tyShow } from "./types.ts";
import type { Ty, TypeId } from "./types.ts";

export type DefId = string; // a def's key in the Bend book
export type CtorId = string; // a constructor's key in the Bend book

/** A variable. Each binding makes one; a reference holds the object, so no name shadows another. */
export interface Var {
  readonly id: number; // unique in the unit
  readonly hint: string; // what the printer makes the Lisp name from
  readonly ty: Ty;
}

/** strict: holds a value. lazy: may hold a thunk. value: lazy by analysis, but no call passes a thunk. */
export type Mode = "strict" | "lazy" | "value";
export interface Param {
  v: Var;
  mode: Mode;
}

export type Pat = { k: "ctor"; ctor: CtorId; fields: Var[] } | { k: "lit"; value: number; bits?: number; fields?: Var[] } | { k: "default" };
export interface Arm {
  pat: Pat;
  body: Node;
}

export type Node =
  // both phases
  | { $: "Var"; v: Var; ty: Ty }
  | { $: "Lit"; value: number | string | boolean; ty: Ty }
  | { $: "Prim"; op: string; args: Node[]; ty: Ty } // a built-in operation, by its name in the printer's table
  | { $: "Fail"; ty: Ty } // Bend's \{}: the program stops
  | { $: "Call"; def: DefId; args: Node[]; ty: Ty } // one argument for each parameter of the def
  | { $: "Apply"; f: Node; args: Node[]; ty: Ty } // a call of a function value
  | { $: "Lam"; params: Var[]; body: Node; ty: Ty }
  // val is evaluated at once. more: in the machine phase, it goes on with the let* of the Let it is the body of
  | { $: "Let"; v: Var; val: Node; body: Node; ty: Ty; more?: boolean }
  | { $: "Make"; ctor: CtorId; args: Node[]; ty: Ty } // the fields are evaluated at once
  | { $: "Match"; on: Node; arms: Arm[]; ty: Ty }
  // the machine phase only
  | { $: "Thunk"; body: Node; ty: Ty } // an argument for a lazy parameter, evaluated when first read
  | { $: "Pass"; v: Var; ty: Ty } // an argument for a lazy parameter: v as it is, thunk or value
  | { $: "Force"; v: Var; ty: Ty } // the value of a lazy parameter
  | { $: "Loop"; arms: LoopArm[]; entry: number; inits: Node[]; ty: Ty } // one arm for each def of the loop; starts at arms[entry] with inits
  | { $: "Jump"; to: number; args: Node[]; ty: Ty } // the next round of the enclosing loop, at arms[to], one argument for each of its parameters
  | { $: "Field"; ctor: CtorId; index: number; of: Node; ty: Ty }
  | { $: "Fill"; into: Node; ctor: CtorId; args: Node[]; ty: Ty } // writes the fields into a record that exists
  | { $: "Values"; vals: Node[]; ty: Ty }
  | { $: "BindValues"; vars: Var[]; val: Node; body: Node; ty: Ty };

/** One def of a loop: its own parameters and its body. The printer gives the arms shared slots. */
export interface LoopArm {
  params: Param[];
  body: Node;
}

export type Tag = Node["$"];
export type Of<K extends Tag> = Extract<Node, { $: K }>;
export const MACHINE_ONLY: ReadonlySet<Tag> = new Set<Tag>(["Thunk", "Pass", "Force", "Loop", "Jump", "Field", "Fill", "Values", "BindValues"]);

export interface Origin {
  def: string; // the Bend def
  file: string;
  line: number;
  variant: string | null; // what a pass made this def from the Bend def as, or null for the def itself
}

export interface Def {
  id: DefId;
  module: string; // Unit.modules
  params: Param[];
  ret: Ty;
  body: Node | null; // null: a def of another unit
  loop: DefId[]; // the defs that tail-call each other in one loop, this one among them; else empty
  inline: "yes" | "no" | "twin";
  open: boolean; // another unit may call it
  origin: Origin;
}

export interface CtorD {
  id: CtorId;
  type: TypeId;
  fields: { name: string; ty: Ty }[];
  rep: "struct" | "native" | "const"; // a defstruct, a Lisp value of its own (cons, nil, t), a constant
}
export interface TypeD {
  id: TypeId;
  module: string;
  kind: "data" | "type" | "other"; // is Data: may be copied. is Type: linear. other: its kind does not show
  params: number; // how many parameters the type takes
  ctors: CtorId[];
}
export interface Module {
  id: string; // "kit/regex/regex"
  pkg: string; // the Lisp package its defs go to
  file: string; // the Bend source
}

export type Phase = "values" | "machine";
export interface Unit {
  phase: Phase;
  modules: Map<string, Module>;
  types: Map<TypeId, TypeD>;
  ctors: Map<CtorId, CtorD>;
  // The field types of a type with one constructor at given arguments, by tyShow of the adt type.
  insts: Map<string, Ty[]>;
  defs: Map<DefId, Def>;
  nextVar: number;
}

export function unitNew(): Unit {
  return { phase: "values", modules: new Map(), types: new Map(), ctors: new Map(), insts: new Map(), defs: new Map(), nextVar: 0 };
}

/** A new variable of the unit. */
export function fresh(u: Unit, hint: string, ty: Ty): Var {
  return { id: u.nextVar++, hint, ty };
}

export const ref = (v: Var): Of<"Var"> => ({ $: "Var", v, ty: v.ty });

/** The variables a node binds itself, in the order the dump prints them. */
export function binds(n: Node): Var[] {
  switch (n.$) {
    case "Lam":
      return n.params;
    case "Let":
      return [n.v];
    case "Match":
      return n.arms.flatMap((a) => (a.pat.k === "ctor" ? a.pat.fields : a.pat.k === "lit" ? (a.pat.fields ?? []) : []));
    case "Loop":
      return n.arms.flatMap((a) => a.params.map((p) => p.v));
    case "BindValues":
      return n.vars;
    default:
      return [];
  }
}

/** The nodes directly under a node, in evaluation order where there is one. */
export function children(n: Node): Node[] {
  switch (n.$) {
    case "Var":
    case "Lit":
    case "Fail":
    case "Pass":
    case "Force":
      return [];
    case "Prim":
    case "Call":
    case "Make":
    case "Jump":
      return n.args;
    case "Apply":
      return [n.f, ...n.args];
    case "Lam":
    case "Thunk":
      return [n.body];
    case "Let":
      return [n.val, n.body];
    case "Match":
      return [n.on, ...n.arms.map((a) => a.body)];
    case "Loop":
      return [...n.inits, ...n.arms.map((a) => a.body)];
    case "Field":
      return [n.of];
    case "Fill":
      return [n.into, ...n.args];
    case "Values":
      return n.vals;
    case "BindValues":
      return [n.val, n.body];
  }
}

/** The same node over other children: `kids` are what children() gave, each replaced. */
export function withChildren(n: Node, kids: Node[]): Node {
  switch (n.$) {
    case "Var":
    case "Lit":
    case "Fail":
    case "Pass":
    case "Force":
      return n;
    case "Prim":
    case "Call":
    case "Make":
    case "Jump":
      return { ...n, args: kids };
    case "Apply":
      return { ...n, f: kids[0]!, args: kids.slice(1) };
    case "Lam":
    case "Thunk":
      return { ...n, body: kids[0]! };
    case "Let":
      return { ...n, val: kids[0]!, body: kids[1]! };
    case "Match":
      return { ...n, on: kids[0]!, arms: n.arms.map((a, i) => ({ pat: a.pat, body: kids[i + 1]! })) };
    case "Loop":
      return { ...n, inits: kids.slice(0, n.inits.length), arms: n.arms.map((a, i) => ({ params: a.params, body: kids[n.inits.length + i]! })) };
    case "Field":
      return { ...n, of: kids[0]! };
    case "Fill":
      return { ...n, into: kids[0]!, args: kids.slice(1) };
    case "Values":
      return { ...n, vals: kids };
    case "BindValues":
      return { ...n, val: kids[0]!, body: kids[1]! };
  }
}

/** The variable a node reads directly, if it is one of the three that do. */
export function reads(n: Node): Var | null {
  return n.$ === "Var" || n.$ === "Pass" || n.$ === "Force" ? n.v : null;
}

/** How many times the tree reads `v`. */
export function uses(n: Node, v: Var): number {
  let k = reads(n) === v ? 1 : 0;
  for (const c of children(n)) k += uses(c, v);
  return k;
}

/** The variables the tree reads and does not bind. */
export function freeVars(n: Node, out: Set<Var> = new Set()): Set<Var> {
  // a variable is bound once in a unit, so the free ones are those read less those bound anywhere in the tree
  const bound = new Set<Var>();
  const read = new Set<Var>();
  const walk = (x: Node) => {
    const r = reads(x);
    if (r) read.add(r);
    for (const b of binds(x)) bound.add(b);
    for (const c of children(x)) walk(c);
  };
  walk(n);
  for (const v of read) if (!bound.has(v)) out.add(v);
  return out;
}

/**
 * The tree with each read of a variable in `map` replaced by its node. A node of `map` that
 * binds a variable may land in the result once only, over all the reads of all the variables
 * that map to it: the caller sees to that, or clones. A Pass or a Force of a variable in `map`
 * becomes one of the variable it maps to; mapped to anything else, it is an error.
 */
export function subst(n: Node, map: ReadonlyMap<Var, Node>): Node {
  if (n.$ === "Var") return map.get(n.v) ?? n;
  if (n.$ === "Pass" || n.$ === "Force") {
    const to = map.get(n.v);
    if (!to) return n;
    if (to.$ !== "Var") throw new Error(`ir: subst of ${n.$} ${varShow(n.v)} by a ${to.$}`);
    return { ...n, v: to.v };
  }
  const kids = children(n);
  const next = kids.map((c) => subst(c, map));
  return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
}

/** A copy of the tree with a new variable for each one it binds, so the copy and the tree can both stay in the unit. */
export function clone(u: Unit, n: Node, ren: Map<Var, Var> = new Map()): Node {
  const nv = (v: Var): Var => {
    const w = fresh(u, v.hint, v.ty);
    ren.set(v, w);
    return w;
  };
  const rv = (v: Var): Var => ren.get(v) ?? v;
  const go = (x: Node): Node => {
    switch (x.$) {
      case "Var":
      case "Pass":
      case "Force":
        return { ...x, v: rv(x.v) };
      case "Lam": {
        const params = x.params.map(nv);
        return { ...x, params, body: go(x.body) };
      }
      case "Let": {
        const val = go(x.val);
        return { ...x, v: nv(x.v), val, body: go(x.body) };
      }
      case "Match": {
        const on = go(x.on);
        return { ...x, on, arms: x.arms.map((a) => ({ pat: a.pat.k === "ctor" ? { ...a.pat, fields: a.pat.fields.map(nv) } : a.pat, body: go(a.body) })) };
      }
      case "Loop": {
        const inits = x.inits.map(go);
        // a Jump of one arm is in scope of no other arm's parameters, so each arm renames its own
        return { ...x, inits, arms: x.arms.map((a) => ({ params: a.params.map((p) => ({ v: nv(p.v), mode: p.mode })), body: go(a.body) })) };
      }
      case "BindValues": {
        const val = go(x.val);
        return { ...x, vars: x.vars.map(nv), val, body: go(x.body) };
      }
      default:
        return withChildren(x, children(x).map(go));
    }
  };
  return go(n);
}

export const varShow = (v: Var): string => `${v.hint}#${v.id}`;
export const varDecl = (v: Var): string => `(${varShow(v)} ${tyShow(v.ty)})`;
