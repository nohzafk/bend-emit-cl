// ---- Trees of Comparisons as Tables ----
// A lookup over a U32 written as a binary-search tree of defs: each node def takes the comparison its caller
// made and the key, and matches on the comparison; each of its two arms is the next node, called with
// U32.is_lt(key, K) and the same parameters in the same order, or a leaf. A def whose body is such a call is
// the tree's root. The tree from a root is a sorted list of intervals of the key, one leaf each, and the root
// becomes a binary search in a vector of the intervals' starts that reads the leaf's number from a second
// vector. A leaf that is a constant (a number, a string, nil, t, or a list of those) is read from a third vector; a
// leaf that reads the parameters is evaluated as the tree evaluated it, found by halving the leaves' numbers.
// A call in an arm to another def of the tree's shape that compares another parameter (a tree on another key)
// is a leaf; any other call of such a def, with the parameters changed or out of order, leaves the tree as it
// is. A tree of fewer than TABLE_MIN intervals stays as it is too.
import { clone, fresh, freeVars, ref } from "../ir/node.ts";
import type { DefId, Node, Of, Unit, Var } from "../ir/node.ts";
import type { Ty } from "../ir/types.ts";

export const TABLE_MIN = 8;
// The most arms the walk of one tree takes: a tree whose nodes are shared could be walked once per path.
const WALK_MAX = 1 << 20;
const U32_TOP = 2 ** 32;

export interface TableIn {
  id: DefId;
  params: Var[];
  ret: Ty;
  body: Node;
}

export interface TableOps {
  // the global of a vector of unsigned numbers, by its name
  table: (vals: number[]) => string;
  // the global of a vector of constants, each written as Lisp, by its name
  consts: (texts: string[]) => string;
  // a closed leaf as a constant written as Lisp, when it is one the vector can hold, else null
  constant: (n: Node) => string | null;
  // the operation that gives the interval of a key: (starts key)
  at: string;
  aref: string;
  lt: string;
  pick: string;
  isLt: string; // U32.is_lt
}

export interface Tabled {
  bodies: Map<DefId, Node>;
  // the node defs of the trees made tables
  members: Set<DefId>;
  notes: { def: DefId; text: string }[];
}

type Shape = { lt: Var; yes: Node; no: Node };

/** The def's two arms when it is a node: its first parameter a Bool and its body a match on it with an arm for each. */
function nodeShape(d: TableIn): Shape | null {
  const b = d.body;
  const lt = d.params[0];
  if (!lt || lt.ty.k !== "bool" || d.params.length < 2 || b.$ !== "Match" || b.num || b.on.$ !== "Var" || b.on.v !== lt || b.arms.length !== 2) return null;
  let yes: Node | null = null;
  let no: Node | null = null;
  for (const a of b.arms) {
    if (a.pat.k !== "ctor" || a.pat.fields.length !== 0) return null;
    if (a.pat.ctor === "True") yes = a.body;
    else if (a.pat.ctor === "False") no = a.body;
  }
  return yes && no ? { lt, yes, no } : null;
}

/** The parameter and the bound of a comparison U32.is_lt(param, K) with K a literal. */
function comparison(n: Node, isLt: string): { v: Var; k: number } | null {
  if (n.$ !== "Prim" || n.op !== isLt || n.args.length !== 2) return null;
  const [x, k] = n.args;
  if (x!.$ !== "Var" || k!.$ !== "Lit" || typeof k!.value !== "number") return null;
  return { v: x!.v, k: k!.value };
}

export function tables(u: Unit, defs: readonly TableIn[], ops: TableOps): Tabled {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const shapes = new Map<DefId, Shape>();
  for (const d of defs) {
    const s = nodeShape(d);
    if (s) shapes.set(d.id, s);
  }
  const out: Tabled = { bodies: new Map(), members: new Set(), notes: [] };

  // A call of a node: the next node and its bound; "leaf" for a call of a tree on another key; null where the tree is not one.
  const step = (n: Node, params: readonly Var[], key: number): { def: DefId; k: number } | "leaf" | null => {
    if (n.$ !== "Call" || !shapes.has(n.def) || byId.get(n.def)!.params.length !== params.length + 1) return "leaf";
    const c = comparison(n.args[0]!, ops.isLt);
    if (c === null || !n.args.slice(1).every((a, i) => a.$ === "Var" && a.v === params[i])) return null;
    const at = params.indexOf(c.v);
    if (at < 0) return null;
    return at === key ? { def: n.def, k: c.k } : "leaf";
  };

  // a root: not a node, and its body the call of a node that compares one of its U32 parameters
  for (const r of defs) {
    if (shapes.has(r.id) || r.body.$ !== "Call" || !shapes.has(r.body.def)) continue;
    const c = comparison(r.body.args[0]!, ops.isLt);
    const key = c === null ? -1 : r.params.indexOf(c.v);
    if (key < 0 || r.params[key]!.ty.k !== "u32") continue;
    const first = step(r.body, r.params, key);
    if (first === null || first === "leaf") continue;
    const why = walk(r, key);
    if (why !== undefined) out.notes.push({ def: r.id, text: `declined: ${why}` });
  }
  return out;

  function walk(r: TableIn, key: number): string | undefined {
    const root = r.body as Of<"Call">;
    const starts: number[] = [];
    const leafOf: number[] = [];
    const leaves: Node[] = [];
    const leafAt = new Map<string, number>();
    const members = new Set<DefId>();
    const stack = new Set<DefId>();
    let steps = 0;
    let why: string | undefined;
    const leaf = (n: Node, from: TableIn, lo: number): boolean => {
      const own = from.params.slice(1);
      for (const v of freeVars(n)) if (!own.includes(v)) return (why = `a leaf of ${from.id} reads what is not a parameter of the tree`), false;
      const body = clone(u, n, new Map(own.map((v, i) => [v, r.params[i]!])));
      const k = canon(body, r.params);
      let at = leafAt.get(k);
      if (at === undefined) leafAt.set(k, (at = leaves.push(body) - 1));
      if (leafOf.length > 0 && leafOf[leafOf.length - 1] === at) return true;
      starts.push(lo);
      leafOf.push(at);
      return true;
    };
    const go = (def: DefId, k: number, lo: number, hi: number): boolean => {
      if (stack.has(def)) return (why = `${def} is reached from itself`), false;
      if (++steps > WALK_MAX) return (why = `more than ${WALK_MAX} arms`), false;
      const d = byId.get(def)!;
      const s = shapes.get(def)!;
      members.add(def);
      stack.add(def);
      for (const [arm, a, b] of [
        [s.yes, lo, Math.min(hi, k)],
        [s.no, Math.max(lo, k), hi],
      ] as const) {
        if (a >= b) continue;
        const next = step(arm, d.params.slice(1), key);
        if (next === null) return (why = `${def} calls a node of its shape with other arguments`), false;
        if (next === "leaf" ? !leaf(arm, d, a) : !go(next.def, next.k, a, b)) return false;
      }
      stack.delete(def);
      return true;
    };
    const c = comparison(root.args[0]!, ops.isLt)!;
    if (!go(root.def, c.k, 0, U32_TOP)) return why;
    if (starts.length < TABLE_MIN) return `${starts.length} intervals, fewer than ${TABLE_MIN}`;
    out.bodies.set(r.id, body(r, key, starts, leafOf, leaves));
    for (const m of members) out.members.add(m);
    out.notes.push({ def: r.id, text: `applied, ${members.size} node defs as ${starts.length} intervals of ${leaves.length} leaves` });
    return undefined;
  }

  function body(r: TableIn, key: number, starts: number[], leafOf: number[], leaves: Node[]): Node {
    const U32: Ty = { k: "u32" };
    const any: Ty = { k: "any" };
    const lit = (value: string | number, ty: Ty = any): Node => ({ $: "Lit", value, ty });
    const prim = (op: string, ty: Ty, ...args: Node[]): Node => ({ $: "Prim", op, args, ty });
    // the constants first, numbered from 0, then the leaves that are evaluated
    const consts = leaves.map((l) => (freeVars(l).size === 0 ? ops.constant(l) : null));
    const order = [...leaves.keys()].sort((a, b) => Number(consts[a] === null) - Number(consts[b] === null) || a - b);
    const number = new Map(order.map((l, i) => [l, i]));
    const nConsts = consts.filter((a) => a !== null).length;
    const code = prim(ops.aref, U32, lit(ops.table(leafOf.map((l) => number.get(l)!))), prim(ops.at, U32, lit(ops.table(starts)), ref(r.params[key]!)));
    const vals = nConsts > 0 ? lit(ops.consts(order.slice(0, nConsts).map((l) => consts[l]!))) : null;
    if (nConsts === leaves.length) return prim(ops.aref, r.ret, vals!, code);
    const k = fresh(u, "leaf", U32);
    // the leaves numbered lo to hi - 1, split in halves: a leaf is found in as many tests as the search took
    const split = (lo: number, hi: number): Node => (hi - lo === 1 ? leaves[order[lo]!]! : prim(ops.pick, r.ret, prim(ops.lt, { k: "bool" }, ref(k), lit((lo + hi) >> 1)), split(lo, (lo + hi) >> 1), split((lo + hi) >> 1, hi)));
    const pick = nConsts > 0 ? prim(ops.pick, r.ret, prim(ops.lt, { k: "bool" }, ref(k), lit(nConsts)), prim(ops.aref, r.ret, vals!, ref(k)), split(nConsts, leaves.length)) : split(0, leaves.length);
    return { $: "Let", v: k, val: code, body: pick, ty: r.ret };
  }
}

/** A leaf written out with the tree's parameters by place and its own variables by order: two leaves the same are one. */
function canon(n: Node, params: readonly Var[]): string {
  const names = new Map<Var, string>(params.map((v, i) => [v, `p${i}`]));
  const isVar = (x: unknown): x is Var => typeof x === "object" && x !== null && typeof (x as Var).id === "number" && typeof (x as Var).hint === "string" && "ty" in x;
  return JSON.stringify(n, (_, x: unknown) => {
    if (!isVar(x)) return x;
    if (!names.has(x)) names.set(x, `v${names.size}`);
    return { var: names.get(x) };
  });
}
