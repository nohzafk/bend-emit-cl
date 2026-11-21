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
import { children, readsVar } from "../ir/node.ts";
import type { DefId, Node, Pat, Var } from "../ir/node.ts";

const fieldsOf = (p: Pat): readonly Var[] => (p.k === "default" ? [] : (p.fields ?? []));

export interface Limits {
  size: number; // the most weight of a body that is declared inline
  exp: number; // the most weight of such a body with the inline defs it calls put in
  caller: number; // a def whose expansion weighs more inlines nothing (declare notinline)
  huge: number; // a body that weighs more, of a def that is no loop, is compiled for compile time, not speed
}
// Chosen on host-app's image against the limits in characters of the printed body that these replace
// (400, 1200, 30000, 8000): the lowest size at which no workload of the scoreboard is slower.
export const LIMITS: Limits = { size: 24, exp: 96, caller: 1800, huge: 480 };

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
}
export interface Inline {
  size: Map<DefId, number>;
  exp: Map<DefId, number>; // the def's nodes with the inline defs it calls put in; a def of a loop: the whole loop's
  inline: Set<DefId>;
  single: Set<DefId>;
}

/** The decision for the defs, given callees first. manyDefs: the unit is one of very many defs. */
export function decide(defs: readonly InlineIn[], manyDefs: boolean | ((d: DefId) => boolean), limits: Limits = LIMITS): Inline {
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
    if (!changed) return { size: sizes, exp, inline, single };
  }
}
