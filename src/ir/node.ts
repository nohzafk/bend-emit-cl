// ---- IR: Nodes, Defs and the Unit ----
// A value-phase body describes Bend values, including multiple values. The machine
// phase also represents loop slots, field reads, and writes into records.
import { tyShow } from "./types.ts";
import type { Ty, TypeId } from "./types.ts";

export type DefId = string; // a def's key in the Bend book
export type CtorId = string; // a constructor's key in the Bend book

/** A variable. Each binding makes one; a reference holds the object, so no name shadows another. */
export interface Var {
  readonly id: number; // unique in the unit
  readonly hint: string; // what the printer makes the Lisp name from; "": the source has no name for it
  readonly ty: Ty;
}

export interface Param {
  v: Var;
}

// ctor: fields are the constructor's fields the arm binds, in order. at: where each is among the constructor's
// fields, when they are not its first ones (a field that is the matched value itself has no variable).
export type Pat = { k: "ctor"; ctor: CtorId; fields: Var[]; at?: number[] } | { k: "lit"; value: number; bits?: number; fields?: Var[] } | { k: "default" };
export interface Arm {
  pat: Pat;
  body: Node;
}

// What the lowering from Bend says of a node of the value phase and the machine lowering asks.
// data: the value's type shows and is Data (two such values that print the same are one).
interface Notes {
  data?: true;
  // of a call: the def's own result type is a type parameter, and the call is declared with its type here
  declared?: true;
}
export type Node = Shape & Notes;
type Shape =
  // both phases
  | { $: "Var"; v: Var; ty: Ty }
  | { $: "Lit"; value: number | string | boolean; ty: Ty }
  // a built-in operation, by its name in the printer's table. elem: of an array operation, the declared Lisp type of the elements
  | { $: "Prim"; op: string; args: Node[]; ty: Ty; elem?: string }
  | { $: "Fail"; ty: Ty } // Bend's \{}: the program stops
  | { $: "Call"; def: DefId; args: Node[]; ty: Ty } // one argument for each parameter of the def
  | { $: "Apply"; f: Node; args: Node[]; ty: Ty } // a call of a function value
  | { $: "Lam"; params: Var[]; body: Node; ty: Ty }
  // val is evaluated at once. more: in the machine phase, it goes on with the let* of the Let it is the body of.
  | { $: "Let"; v: Var; val: Node; body: Node; ty: Ty; more?: boolean }
  | { $: "Make"; ctor: CtorId; args: Node[]; ty: Ty } // the fields are evaluated at once
  // num: a match on a number of that type (U32, F32, Nat). Its arms are Bend's rows, in order: a lit pattern takes the
  // numbers whose low `bits` bits are `value` (all of them from 32 bits on), and the last row takes the rest.
  // self, in the value phase: the matched value under a variable of its own, bound in every arm.
  | { $: "Match"; on: Node; arms: Arm[]; ty: Ty; num?: string; self?: Var }
  // In the value phase, where a def ends: the next round of the loop the def is in, at the def loop[to]. In the
  // machine phase: the next round of the enclosing Loop, at arms[to]. One argument for each parameter there.
  // frame: in a Loop with frames, the site whose frame this Jump leaves behind: the round it starts is a call, and its
  // value goes to that site's hole. Without it the Jump is the round's last step, as in any Loop.
  // pieces: in a Loop with a buffer, the characters and strings this Jump writes to the buffer, in order, before the
  // round it starts: they are in front of that round's value.
  // cell: in a Loop with cells, the value of the list cell this Jump makes and links behind the cells made before,
  // evaluated before the arguments: the round it starts gives the rest of the list, the cell's tail.
  | { $: "Jump"; to: number; args: Node[]; ty: Ty; frame?: number; pieces?: Piece[]; cell?: Node }
  // the machine phase only
  // one arm for each def of the loop; starts at arms[entry] with inits
  // buffer: the loop's value is a string, and the loop has a buffer the Jumps with pieces write forward into; a
  // round that ends in a value ends the loop with what was written in front of that value.
  // own: the last `own` parameters of the one arm are slots of the loop's own, not parameters of the def: they
  // start as the last `own` inits say, and each Jump gives their next values like any other argument.
  // cells: the loop's value is a list, and it keeps its first cell and its last: a Jump with a cell links a new
  // cell into the last one's tail, or makes it the first; a round that ends in a value puts the value in the last
  // cell's tail and ends the loop with the first cell, or with the value when the loop made no cell.
  | { $: "Loop"; arms: LoopArm[]; entry: number; inits: Node[]; ty: Ty; frames?: Frames; buffer?: true; own?: number; cells?: true }
  | { $: "Field"; ctor: CtorId; index: number; of: Node; ty: Ty }
  // Writes the fields into the record held by into and returns it; same[i] skips a field that already holds args[i].
  | { $: "Fill"; into: Node; ctor: CtorId; args: Node[]; ty: Ty; same?: readonly boolean[] }
  // both phases: several values where a def ends, and their names where a call of such a def is
  | { $: "Values"; vals: Node[]; ty: Ty }
  | { $: "BindValues"; vars: Var[]; val: Node; body: Node; ty: Ty };

/** A piece a Jump writes: a character (char) or a string. */
export interface Piece {
  char: boolean;
  e: Node;
}

/**
 * A loop that calls itself and goes on with the answer keeps what is left to do on a stack of its own, not on the
 * control stack. A Jump with a frame pushes its site's saved variables and starts the round that is the call. Where a
 * round ends in a value, the value is r, and the newest frame is taken off: its saved variables are what they were at
 * the Jump, and its site's hole, which reads them and r, is the new r. With no frame left, r is the loop's value.
 * A site with `ends` has the rest of a round for a hole, what the def does once the call it bound to a name has
 * answered: where that ends in a value the value is the new r, and where it ends in a Jump the loop goes round,
 * with a frame of that Jump's own or with none.
 */
export interface Frames {
  r: Var;
  /** In a loop that gives several values: one variable for each, in r's place. */
  rs?: Var[];
  sites: { saved: Var[]; hole: Node; ends?: true }[];
}

/** One def of a loop: its own parameters and its body. The printer gives the arms shared slots. */
export interface LoopArm {
  params: Param[];
  body: Node;
}

export type Tag = Node["$"];
export type Of<K extends Tag> = Extract<Node, { $: K }>;
export const MACHINE_ONLY: ReadonlySet<Tag> = new Set<Tag>(["Loop", "Field", "Fill"]);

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
  body: Node | null; // null until the body is lowered
  values?: Node; // in a unit of the machine phase: the body in the value phase, over the same parameters
  loop: DefId[]; // the defs that tail-call each other in one loop, this one among them; else empty
  inline: "yes" | "no" | "twin";
  // in the machine phase: the def ends in a call whose value SBCL would check after it returns, so its ftype
  // declares no result and the call is a tail call (pass/tails.ts)
  anyResult?: true;
  // This twin recurses on the machine stack instead of becoming a loop.
  onStack?: boolean;
  // A source def given before this one, or this def itself, refers to it.
  noInline?: boolean;
  // Bend computes F32 as IEEE 754 does with its traps off: 0/0 and inf-inf are
  // NaN, 1/0 and an overflow are inf, a comparison with a NaN is false. SBCL
  // starts with the :overflow, :invalid and :divide-by-zero traps on, and its
  // float operations signal there. A public function that can reach F32 work
  // runs its body under ieee-floats, which masks those three traps for the call:
  // one switch of the float modes per call, none per operation. A function-typed
  // result is the public function's further
  // parameters, and the arena runs the call on the same thread. A closure inside
  // a result (a List of functions) is the one way out: the host calls it after
  // ieee-floats has ended, so its F32 work runs under SBCL's traps, and the F32
  // comparisons keep their own NaN tests (f32-eq).
  f32Work?: boolean;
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

export interface InlineDecisions {
  size: Map<DefId, number>;
  exp: Map<DefId, number>; // the def's nodes with the inline defs it calls put in; a def of a loop: the whole loop's
  inline: Set<DefId>;
  single: Set<DefId>;
  kept: Set<DefId>; // not inline, but its expansion is kept: a def that names it inline gets it
  takes: Map<DefId, DefId[]>; // a loop: the kept defs it names inline, as every round of it calls them
  full: Map<DefId, number>; // such a loop: its nodes with the inline defs and the defs it names put in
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
  // The inline decisions, extended with the reuse twins.
  inline: InlineDecisions;
  // The literal tables in this unit, by their Lisp names.
  litsTables: Map<string, string>;
  // The runtime needs the buffer-forwarding functions.
  fwdUsed: boolean;
  nextVar: number;
}

export function unitNew(): Unit {
  return {
    phase: "values",
    modules: new Map(),
    types: new Map(),
    ctors: new Map(),
    insts: new Map(),
    defs: new Map(),
    inline: { size: new Map(), exp: new Map(), inline: new Set(), single: new Set(), kept: new Set(), takes: new Map(), full: new Map() },
    litsTables: new Map(),
    fwdUsed: false,
    nextVar: 0,
  };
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
      return [...(n.self ? [n.self] : []), ...n.arms.flatMap((a) => (a.pat.k === "ctor" ? a.pat.fields : a.pat.k === "lit" ? (a.pat.fields ?? []) : []))];
    case "Loop":
      return [...n.arms.flatMap((a) => a.params.map((p) => p.v)), ...(n.frames ? [n.frames.r, ...(n.frames.rs ?? [])] : [])];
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
      return [];
    case "Prim":
    case "Call":
    case "Make":
      return n.args;
    case "Jump":
      return [...(n.cell ? [n.cell] : []), ...(n.pieces?.map((p) => p.e) ?? []), ...n.args];
    case "Apply":
      return [n.f, ...n.args];
    case "Lam":
      return [n.body];
    case "Let":
      return [n.val, n.body];
    case "Match":
      return [n.on, ...n.arms.map((a) => a.body)];
    case "Loop":
      return [...n.inits, ...n.arms.map((a) => a.body), ...(n.frames?.sites.map((s) => s.hole) ?? [])];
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

/** Whether this node or a descendant satisfies the test. */
export function find(n: Node, test: (n: Node) => boolean): boolean {
  return test(n) || children(n).some((c) => find(c, test));
}

export function hasJump(n: Node): boolean {
  return find(n, (c) => c.$ === "Jump");
}

/** The targets of the tree’s calls in preorder, including repeated calls. */
export function callTargets(n: Node, out: DefId[] = []): DefId[] {
  if (n.$ === "Call") out.push(n.def);
  for (const c of children(n)) callTargets(c, out);
  return out;
}

/** How many times the tree calls the def, including at its root. */
export function callsOf(n: Node, id: DefId): number {
  let k = n.$ === "Call" && n.def === id ? 1 : 0;
  for (const c of children(n)) k += callsOf(c, id);
  return k;
}

/** The binding chain's innermost body; initializers are not visited. */
export function through(n: Node): Node {
  while (n.$ === "Let" || n.$ === "BindValues") n = n.body;
  return n;
}

/** Put the binding chain around a replacement, adopting its result type unless asked to preserve types. */
export function rewrap(n: Node, inner: Node, types: "replace" | "preserve" = "replace"): Node {
  if (n.$ !== "Let" && n.$ !== "BindValues") return inner;
  const body = rewrap(n.body, inner, types);
  const ty = types === "replace" ? body.ty : n.ty;
  return n.body === body && n.ty === ty ? n : { ...n, body, ty };
}

type Prim = Of<"Prim">;
export interface EndThrough {
  readonly Let?: true;
  readonly BindValues?: true;
  readonly Match?: true;
  readonly choice?: (n: Prim) => boolean;
  readonly the?: (n: Prim) => boolean;
  readonly and?: true;
  readonly or?: true;
  readonly Loop?: (n: Of<"Loop">) => boolean;
  readonly emptyMatchIsEnd?: true;
  readonly skipJump?: true;
  readonly skipFail?: true;
  readonly resultType?: Ty;
}

export const BINDING_MATCH_ENDS = { Let: true, BindValues: true, Match: true } as const;
export const IF_THE_ENDS: EndThrough = { ...BINDING_MATCH_ENDS, choice: (n) => n.op === ":if", the: () => true };

/** The half-open child index range in tail position, in children() order. */
export function endRange(n: Node, through: EndThrough): readonly [number, number] | undefined {
  switch (n.$) {
    case "Let":
      return through.Let ? [1, 2] : undefined;
    case "BindValues":
      return through.BindValues ? [1, 2] : undefined;
    case "Match":
      return through.Match ? [1, 1 + n.arms.length] : undefined;
    case "Loop":
      return through.Loop?.(n) ? [n.inits.length, n.inits.length + n.arms.length] : undefined;
    case "Prim":
      if (through.choice?.(n)) return [1, n.args.length];
      if ((n.op === ":the" && through.the?.(n)) || (n.op === ":and" && through.and) || (n.op === ":or" && through.or)) return [1, Math.min(2, n.args.length)];
  }
}

/* Tail positions by caller. L/B/M = Let body / BindValues body / Match arms;
 * choice = branches 1 and 2, the/and/or = operand 1. No row passes tail position into a Lam.
 * A dash means no descent; "ordinary" means the same as any other end.
 *
 * A plain Loop has no frames, buffer or cells. Only tails: collect treats an empty Match as an end.
 *
 * Walk                         L/B/M  choice                   the               and/or       Loop       Jump / Fail; action at an end
 * tails: collect               yes    :if                      yes               yes          plain      skip / ordinary; collect
 * tails: declare               yes    :if                      yes               yes          plain      both ordinary; rewrite non-tail children, drop checked types at free ends
 * twin: adjust arguments       yes    caller's pick            —                 —            —          rewrite / unchanged; other ends unchanged
 * products: give parts         yes    pick without a Jump      —                 —            —          both retype; other ends give parts
 * emit: self-tail calls        yes    pick                     —                 via callback —          both ordinary; turn self calls into Jumps
 * reuse: map                   yes    :if                      yes               —            —          both ordinary; fill a cell or find a maker
 * reuse: inspect uses          yes    :if                      yes               —            —          both ordinary; classify reads, visiting non-tail children too
 * loops: builder               yes    :if with Jump            value with Jump   —            —          rewrite / skip; other ends supply the result
 * loops: find frame sites      yes    :if with self call       branch with call  —            —          both unchanged; otherwise find a call and its frame hole
 * products: infer result       yes    pick                     —                 —            —          both skipped; join product shapes in a binding environment
 * products: rewrite            yes    pick                     —                 —            —          try a twin / ordinary; pass result shape to tail children, VAL elsewhere
 * cursor: scan                yes    cursor pick              —                 —            —          scan arguments / skip; classify the end
 * cursor: rewrite             yes    cursor pick              —                 —            —          rewrite arguments / retype; rewrite result and operands
 * sums: convert               yes    pick                     —                 —            —          contextual Jump / retype; convert with sum environment
 * print: showTail              yes    :if with Jump            value with Jump   —            —          loop again / print error; otherwise return the value
 * print-frames: frame / cell   yes    :if with Jump            value with Jump   —            —          loop again / print error; otherwise set result and go to unwind / done
 * print-frames: buffer         yes    —                        —                 —            —          write pieces and loop / print error; otherwise return the joined buffer
 */
export function mapEnds(n: Node, f: (n: Node) => Node, through: EndThrough): Node {
  if ((n.$ === "Jump" && through.skipJump) || (n.$ === "Fail" && through.skipFail)) return n;
  const range = endRange(n, through);
  if (!range || (range[0] >= range[1] && (n.$ !== "Match" || through.emptyMatchIsEnd))) return f(n);
  const [start, stop] = range;
  const kids = children(n);
  const next = kids.map((k, i) => (i >= start && i < stop ? mapEnds(k, f, through) : k));
  const out = next.every((k, i) => k === kids[i]) ? n : withChildren(n, next);
  return through.resultType ? { ...out, ty: through.resultType } : out;
}

/** The ends in traversal order, excluding the terminals skipped by this caller. */
export function ends(n: Node, through: EndThrough): Node[] {
  const out: Node[] = [];
  mapEnds(n, (end) => (out.push(end), end), through);
  return out;
}

/** The same node over other children: `kids` are what children() gave, each replaced. */
export function withChildren(n: Node, kids: Node[]): Node {
  switch (n.$) {
    case "Var":
    case "Lit":
    case "Fail":
      return n;
    case "Prim":
    case "Call":
    case "Make":
      return { ...n, args: kids };
    case "Jump": {
      const c = n.cell ? 1 : 0;
      const k = c + (n.pieces?.length ?? 0);
      return { ...n, args: kids.slice(k), ...(n.cell ? { cell: kids[0]! } : {}), ...(n.pieces ? { pieces: n.pieces.map((p, i) => ({ char: p.char, e: kids[c + i]! })) } : {}) };
    }
    case "Apply":
      return { ...n, f: kids[0]!, args: kids.slice(1) };
    case "Lam":
      return { ...n, body: kids[0]! };
    case "Let":
      return { ...n, val: kids[0]!, body: kids[1]! };
    case "Match":
      return { ...n, on: kids[0]!, arms: n.arms.map((a, i) => ({ pat: a.pat, body: kids[i + 1]! })) };
    case "Loop":
      return {
        ...n,
        inits: kids.slice(0, n.inits.length),
        arms: n.arms.map((a, i) => ({ params: a.params, body: kids[n.inits.length + i]! })),
        ...(n.frames ? { frames: { ...n.frames, sites: n.frames.sites.map((s, i) => ({ ...s, hole: kids[n.inits.length + n.arms.length + i]! })) } } : {}),
      };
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
  return n.$ === "Var" ? n.v : null;
}

/** How many times the tree reads `v`. */
export function uses(n: Node, v: Var): number {
  let k = reads(n) === v ? 1 : 0;
  for (const c of children(n)) k += uses(c, v);
  return k;
}

const READ = new WeakMap<Node, Set<Var>>();
/** The tree reads the variable, which it does not bind. Kept by the tree: a node is not changed once made. */
export function readsVar(n: Node, v: Var): boolean {
  let s = READ.get(n);
  if (!s) READ.set(n, (s = freeVars(n)));
  return s.has(v);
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
 * that map to it: the caller sees to that, or clones.
 */
export function subst(n: Node, map: ReadonlyMap<Var, Node>): Node {
  if (n.$ === "Var") return map.get(n.v) ?? n;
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
        const pat = (p: Pat): Pat => (p.k === "ctor" ? { ...p, fields: p.fields.map(nv) } : p.k === "lit" && p.fields ? { ...p, fields: p.fields.map(nv) } : p);
        return { ...x, on, ...(x.self ? { self: nv(x.self) } : {}), arms: x.arms.map((a) => ({ pat: pat(a.pat), body: go(a.body) })) };
      }
      case "Loop": {
        const inits = x.inits.map(go);
        // a Jump of one arm is in scope of no other arm's parameters, so each arm renames its own
        const arms = x.arms.map((a) => ({ params: a.params.map((p) => ({ v: nv(p.v) })), body: go(a.body) }));
        if (!x.frames) return { ...x, inits, arms };
        const r = nv(x.frames.r);
        const rs = x.frames.rs?.map(nv);
        // A hole reads what its frame saved, which is bound in the arms or in the hole that holds the Jump that
        // leaves the frame (the rest of a round binds). So a hole is renamed before the holes of the frames its
        // Jumps leave, and the saved lists are read when every hole is done.
        const sites = x.frames.sites;
        const holes: Node[] = [];
        const seen = new Set<number>();
        const visit = (i: number): void => {
          seen.add(i);
          holes[i] = go(sites[i]!.hole);
          leaves(sites[i]!.hole);
        };
        const leaves = (t: Node): void => {
          if (t.$ === "Loop") return; // its Jumps are its own
          if (t.$ === "Jump" && t.frame !== undefined && sites[t.frame] && !seen.has(t.frame)) visit(t.frame);
          children(t).forEach(leaves);
        };
        for (const a of x.arms) leaves(a.body);
        // a site no arm reaches: first the ones no hole's Jump leaves, so that the order above still holds
        const entered = new Set<number>();
        const enters = (t: Node): void => {
          if (t.$ === "Loop") return;
          if (t.$ === "Jump" && t.frame !== undefined) entered.add(t.frame);
          children(t).forEach(enters);
        };
        for (const s of sites) enters(s.hole);
        sites.forEach((_, i) => seen.has(i) || entered.has(i) || visit(i));
        sites.forEach((_, i) => seen.has(i) || visit(i));
        return { ...x, inits, arms, frames: { r, ...(rs ? { rs } : {}), sites: sites.map((s, i) => ({ ...s, saved: s.saved.map(rv), hole: holes[i]! })) } };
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
