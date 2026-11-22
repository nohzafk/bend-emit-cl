// ---- A Loop Of Several Defs, Run By One Of Them ----
// A def that ends in a call of a helper, which ends in a call of the def, is a loop of two defs:
// Base writes a match on a computed value that way (String.starts_with.go and its .if). The
// passes that make a loop fast take a loop of one def only. So where one def of the loop can run
// it alone, it does: each jump to another def of the loop becomes that def's body, with the
// jump's arguments in the parameters' places, until every jump left is a jump to the def itself.
//
// An argument that is a variable takes the parameter's place by name. Any other argument is
// put where the body reads the parameter, so it is still evaluated only if that read is
// reached; a match on the parameter becomes a match on a variable bound to the argument there.
// That holds when no run of the body reads the parameter twice. Otherwise the argument would
// be evaluated twice, or, bound ahead of the body, be evaluated where the source may skip it:
// the loop is left as it is.
//
// Also left as it is: a loop that needs more than MOST bodies put in. A loop with a cycle that
// does not pass through the def is one: its bodies would never end.
import { children, clone, fresh, ref, subst, withChildren } from "../ir/node.ts";
import type { DefId, Node, Unit, Var } from "../ir/node.ts";

export interface MergeIn {
  id: DefId;
  params: readonly Var[];
  body: Node; // in the value phase; a Jump's `to` is the def's place among the loop's defs
}
export interface MergeOps {
  /** A node that evaluates its first child and then one of the others. */
  pick: (n: Node) => boolean;
}
/** The most bodies of other defs one def takes in. */
export const MOST = 8;

/** The most reads of v in one run of the tree. A function value may run many times, so a read in one counts as two. */
export function mostReads(n: Node, v: Var, ops: MergeOps): number {
  const of = (x: Node): number => mostReads(x, v, ops);
  const most = (xs: readonly Node[]): number => xs.reduce((m, x) => Math.max(m, of(x)), 0);
  switch (n.$) {
    case "Var":
      return n.v === v ? 1 : 0;
    case "Lam":
      return of(n.body) > 0 ? 2 : 0;
    case "Match":
      return of(n.on) + most(n.arms.map((a) => a.body));
    default: {
      const kids = children(n);
      if (ops.pick(n)) return of(kids[0]!) + most(kids.slice(1));
      return kids.reduce((t, c) => t + of(c), 0);
    }
  }
}

/** The tree with the node `a` where it reads v. Each place gets its own copy of `a`. */
export function put(u: Unit, n: Node, v: Var, a: Node, used: { n: number }): Node {
  const copy = (): Node => (used.n++ === 0 ? a : clone(u, a));
  if (n.$ === "Var") return n.v === v ? copy() : n;
  if (n.$ === "Match" && n.on.$ === "Var" && n.on.v === v) {
    const w = fresh(u, v.hint, v.ty);
    // an arm that reads v reads the value bound here
    return { $: "Let", v: w, val: copy(), body: subst(n, new Map([[v, ref(w)]])), ty: n.ty };
  }
  const kids = children(n);
  const next = kids.map((c) => put(u, c, v, a, used));
  return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
}

/**
 * The body of defs[entry] that runs the loop alone: its Jumps are to 0, itself. null when it cannot.
 * The bodies of the defs are left as they are.
 */
export function mergeLoop(u: Unit, defs: readonly MergeIn[], entry: number, ops: MergeOps): Node | null {
  let left = MOST;
  const go = (n: Node): Node | null => {
    if (n.$ === "Jump") {
      if (n.to === entry) return { ...n, to: 0 };
      const h = defs[n.to]!;
      if (left-- <= 0 || n.args.length !== h.params.length) return null;
      const ren = new Map<Var, Var>();
      const late: [Var, Node][] = [];
      h.params.forEach((p, i) => {
        const a = n.args[i]!;
        if (a.$ === "Var") return void ren.set(p, a.v);
        const w = fresh(u, p.hint, p.ty);
        ren.set(p, w);
        late.push([w, a]);
      });
      let body = clone(u, h.body, ren);
      for (const [w, a] of late) {
        if (mostReads(body, w, ops) > 1) return null;
        body = put(u, body, w, a, { n: 0 });
      }
      return go(body);
    }
    const kids = children(n);
    const next: Node[] = [];
    for (const c of kids) {
      const x = go(c);
      if (x === null) return null;
      next.push(x);
    }
    return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
  };
  return go(defs[entry]!.body);
}
