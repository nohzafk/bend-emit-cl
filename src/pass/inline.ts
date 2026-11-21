// ---- Which Defs Are Declared Inline ----
// SBCL does the inlining; the emitter says which defs it may inline (declaim inline). A def is
// declared inline when its value-phase body is small and stays small with the bodies of the
// inline defs it calls put in. The measure is a weight of the value-phase body (size), taken
// before the def is lowered: what SBCL compiles at each expansion follows the operations,
// calls and branches of the body, not the length of a name or of a declaration, and no pass
// that runs later moves it.
//
// A body that weighs very much is a generated table or tree that runs once: it is compiled
// with SBCL's cheaper policy. A loop never is, whatever it weighs: that policy turns off
// local inlining and full constraint propagation, and a loop is where the time goes. A loop
// whose expansion passes the caller's limit only stops inlining its callees.
//
// Not inline: a def of a loop; a def called from a def given before it, or from itself
// (forward: SBCL would meet the call before the body); and, in a unit of very many defs, a def
// referred to fewer than twice (single): such units are generated tables, whose nodes are each
// called from one place, and inlining them would make one def of the whole table. A single
// def whose one caller is inline and referred to from several places is expanded wherever
// that caller is, so it is single no more; that can free the next one, so the decision is
// repeated until no def leaves single.
//
// A def that is not inline can still be expanded in a loop that calls it in every round: see
// "A Call In Every Round" below.
import { children, readsVar } from "../ir/node.ts";
import type { DefId, Node, Pat, Var } from "../ir/node.ts";

const fieldsOf = (p: Pat): readonly Var[] => (p.k === "default" ? [] : (p.fields ?? []));

export interface Limits {
  size: number; // the most weight of a body that is declared inline
  exp: number; // the most weight of such a body with the inline defs it calls put in
  caller: number; // a def whose expansion weighs more inlines nothing (declare notinline)
  huge: number; // a body that weighs more, of a def that is no loop, is compiled for compile time, not speed
  round: number; // the most weight, with the inline defs it calls put in, of a def a loop expands in its rounds
}
// Chosen on host-app's image against the limits in characters of the printed body that these replace
// (400, 1200, 30000, 8000): the lowest size at which no workload of the scoreboard is slower.
// round: at 60 bend-kit's SipHash round stays a call (its hash of 16 MB: 14.9 ms); at 120 it is expanded (9.8 ms).
export const LIMITS: Limits = { size: 24, exp: 96, caller: 1800, huge: 480, round: 120 };

/** The weight of a body: about what SBCL has to compile where it expands the def. A variable or a constant weighs
 *  nothing, nor does a binding; an operation, a constructor, a function value 1; a call 2; a match 1 for each arm
 *  that computes something, and 1 at least, and 1 for each field an arm reads. */
export function size(n: Node): number {
  const rest = (): number => children(n).reduce((t, c) => t + size(c), 0);
  switch (n.$) {
    case "Var":
    case "Lit":
      return 0;
    case "Let":
    case "BindValues":
    case "Values":
      return rest();
    case "Call":
    case "Apply":
    case "Jump":
      return 2 + rest();
    case "Match":
      // an arm that only gives a constant or a variable is a row of a table
      return Math.max(1, n.arms.filter((a) => a.body.$ !== "Lit" && a.body.$ !== "Var").length) + n.arms.reduce((t, a) => t + fieldsOf(a.pat).filter((f) => readsVar(a.body, f)).length, 0) + rest();
    default:
      return 1 + rest();
  }
}

function callsOf(n: Node, out: DefId[] = []): DefId[] {
  if (n.$ === "Call") out.push(n.def);
  for (const c of children(n)) callsOf(c, out);
  return out;
}

/** refs: how often the unit refers to the def. caller: a def that refers to it. forward: a def given before it, or it itself, refers to it. */
export interface InlineIn {
  id: DefId;
  body: Node;
  loop: readonly DefId[];
  refs: number;
  caller?: DefId;
  forward: boolean;
  lazy?: readonly boolean[]; // its parameters that take a thunk: an argument for one is not computed at the call
}
export interface Inline {
  size: Map<DefId, number>;
  exp: Map<DefId, number>; // the def's nodes with the inline defs it calls put in; a def of a loop: the whole loop's
  inline: Set<DefId>;
  single: Set<DefId>;
  kept: Set<DefId>; // not inline, but its expansion is kept: a def that names it inline gets it
  takes: Map<DefId, DefId[]>; // a loop: the kept defs it names inline, as every round of it calls them
}
export interface InlineOps {
  /** A node that evaluates its first child and then one of the others. */
  pick: (n: Node) => boolean;
}

/** The decision for the defs, given callees first. manyDefs: the unit is one of very many defs. */
export function decide(defs: readonly InlineIn[], manyDefs: boolean | ((d: DefId) => boolean), limits: Limits = LIMITS, ops: InlineOps = { pick: () => false }): Inline {
  const many = typeof manyDefs === "function" ? manyDefs : () => manyDefs;
  const sizes = new Map(defs.map((d) => [d.id, size(d.body)]));
  const calls = new Map(defs.map((d) => [d.id, callsOf(d.body)]));
  const by = new Map(defs.map((d) => [d.id, d]));
  const single = new Set(defs.filter((d) => d.refs < 2 && many(d.id)).map((d) => d.id));
  const freed = new Set<DefId>(); // left single: expanded in several places with its caller
  for (;;) {
    const exp = new Map<DefId, number>();
    const inline = new Set<DefId>();
    for (const d of defs) {
      let e = 0;
      for (const arm of d.loop.length > 0 ? d.loop : [d.id]) {
        e += sizes.get(arm) ?? 0;
        for (const c of calls.get(arm) ?? []) if (inline.has(c)) e += exp.get(c)!;
      }
      exp.set(d.id, e);
      if (d.loop.length === 0 && !d.forward && !single.has(d.id) && sizes.get(d.id)! <= limits.size && e <= limits.exp) inline.add(d.id);
    }
    let changed = false;
    for (const k of [...single]) {
      const c = by.get(k)!.caller;
      if (c !== undefined && ((by.get(c)?.refs ?? 0) >= 2 || freed.has(c)) && inline.has(c)) {
        single.delete(k);
        freed.add(k);
        changed = true;
      }
    }
    if (!changed) return { size: sizes, exp, inline, single, ...taken(defs, by, exp, inline, single, limits, ops) };
  }
}

// ---- A Call In Every Round ----
// A call costs where a loop makes it in every round, and most where it passes more values than the registers hold
// (a record taken apart into eight words). A def too heavy to be inline everywhere is still worth expanding there.
// Inline everywhere it would also land in the loops that seldom call it, and such a loop grows around a call it
// rarely makes: bend-kit's DFA scan ran a quarter slower with the def that learns a state expanded in it.
// So such a def is not inline. Its expansion is kept (declaim inline before it, notinline after it), and a loop
// names it inline in its own body when every path of the body that jumps back calls it. SBCL takes that
// declaration into the expansions of the inline defs the loop calls, so the loop names every kept def its rounds
// reach through them, and through the kept defs themselves (a kept loop: what its own rounds call).
// What counts as called: an argument for a lazy parameter is not computed at the call, and the body of a function
// value runs when the value is applied; neither is a call of the round.
const own = (d: InlineIn): boolean => d.loop.length === 1 && d.loop[0] === d.id;

function taken(defs: readonly InlineIn[], by: Map<DefId, InlineIn>, exp: Map<DefId, number>, inline: Set<DefId>, single: Set<DefId>, limits: Limits, ops: InlineOps): Pick<Inline, "kept" | "takes"> {
  const kept = new Set<DefId>();
  const takes = new Map<DefId, DefId[]>();
  const at = new Map(defs.map((d, i) => [d.id, i]));
  // the defs a loop may name: here kept holds the candidates, and what is returned only those some loop names
  for (const d of defs) {
    if (inline.has(d.id) || single.has(d.id) || (d.loop.length > 0 && !own(d))) continue;
    if (exp.get(d.id)! <= limits.round) kept.add(d.id);
  }
  const none: ReadonlySet<DefId> = new Set();
  const union = (xs: readonly ReadonlySet<DefId>[]): ReadonlySet<DefId> => (xs.length === 1 ? xs[0]! : new Set(xs.flatMap((x) => [...x])));
  const meet = (xs: readonly ReadonlySet<DefId>[]): ReadonlySet<DefId> => (xs.length === 0 ? none : new Set([...xs[0]!].filter((k) => xs.every((x) => x.has(k)))));
  // what a call of the def reaches: the def when it is kept, and what its body calls every time (a loop: in every round)
  const memo = new Map<DefId, ReadonlySet<DefId>>();
  const open = new Set<DefId>();
  const through = (k: DefId): ReadonlySet<DefId> => {
    const d = by.get(k);
    if (d === undefined || open.has(k) || !(kept.has(k) || inline.has(k))) return none;
    let r = memo.get(k);
    if (r === undefined) {
      open.add(k);
      const inner = own(d) ? (round(d, d.body) ?? none) : must(d.body);
      r = kept.has(k) ? union([new Set([k]), inner]) : inner;
      open.delete(k);
      memo.set(k, r);
    }
    return r;
  };
  const lazyOf = (k: DefId): readonly boolean[] => by.get(k)?.lazy ?? [];
  const args = (as: readonly Node[], lazy: readonly boolean[]): ReadonlySet<DefId>[] => as.filter((_, i) => !lazy[i]).map(must);
  // the kept defs called whenever the tree is evaluated
  const must = (n: Node): ReadonlySet<DefId> => {
    switch (n.$) {
      case "Var":
      case "Lit":
      case "Lam":
        return none;
      case "Call":
        return union([through(n.def), ...args(n.args, lazyOf(n.def))]);
      case "Match":
        return union([must(n.on), meet(n.arms.map((a) => must(a.body)))]);
      default: {
        const kids = children(n);
        if (ops.pick(n)) return union([must(kids[0]!), meet(kids.slice(1).map(must))]);
        return union(kids.map(must));
      }
    }
  };
  // the kept defs called whenever the tree is evaluated and ends in a jump of d; null: the tree has no jump
  const round = (d: InlineIn, n: Node): ReadonlySet<DefId> | null => {
    const alts = (first: Node, rest: readonly Node[]): ReadonlySet<DefId> | null => {
      const rs = rest.map((x) => round(d, x)).filter((x): x is ReadonlySet<DefId> => x !== null);
      return rs.length === 0 ? null : union([must(first), meet(rs)]);
    };
    switch (n.$) {
      case "Var":
      case "Lit":
      case "Lam":
        return null;
      case "Jump":
        return union(args(n.args, d.lazy ?? []));
      case "Match":
        return alts(n.on, n.arms.map((a) => a.body));
      default: {
        const kids = children(n);
        if (ops.pick(n)) return alts(kids[0]!, kids.slice(1));
        const rs = kids.map((c) => round(d, c));
        if (rs.every((x) => x === null)) return null;
        return union(kids.map((c, i) => rs[i] ?? must(c)));
      }
    }
  };
  for (const d of defs) {
    if (!own(d) || exp.get(d.id)! > limits.caller) continue;
    // a def given further down has no expansion yet where the loop is compiled
    const ks = [...(round(d, d.body) ?? none)].filter((k) => k !== d.id && at.get(k)! < at.get(d.id)!);
    if (ks.length > 0) takes.set(d.id, ks);
  }
  // only a def some loop names has its expansion kept
  const used = new Set([...takes.values()].flat());
  return { kept: used, takes };
}
