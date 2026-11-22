// ---- Parameter Demand on the Value Phase ----
// The sink pass needs to know which arguments a callee may leave unread. At a call or
// jump, only an argument for a parameter read on every path counts toward that demand.
import type { CtorId, DefId, Node, Var } from "../ir/node.ts";

type Op = Extract<Node, { $: "Prim" | "Make" }>;
export interface StrictOps {
  /** The node is a variable or a constant: an argument that is one is evaluated nowhere. */
  bare: (n: Node) => boolean;
  /** and, or: the second argument is evaluated only after the first. pick: if. delay: evaluates nothing. */
  shape: (n: Extract<Node, { $: "Prim" }>) => "and" | "pick" | "delay" | null;
  /** The operation always evaluates its argument i, when that is a variable or a constant. */
  reads: (n: Op, i: number) => boolean;
  /** Reading field `at` of a value of the constructor is cheap and total. */
  field: (c: CtorId, at: number) => boolean;
}

export interface StrictCx {
  ops: StrictOps;
  /** Which parameters of a callee may go unread. */
  unread: (d: DefId) => readonly boolean[];
  /** The defs of the current loop, indexed by jump target. */
  loop?: readonly DefId[];
}

/** Every path through n demands the value of p. */
export function always(n: Node, p: Var, cx: StrictCx): boolean {
  const go = (x: Node): boolean => always(x, p, cx);
  switch (n.$) {
    case "Var":
      return n.v === p;
    case "Let":
      return go(n.val) || go(n.body);
    case "BindValues":
      return go(n.val) || go(n.body);
    case "Match":
      return go(n.on) || (n.arms.length > 0 && n.arms.every((a) => go(a.body)));
    case "Prim": {
      const shape = cx.ops.shape(n);
      if (shape === "delay") return false;
      if (shape === "and") return go(n.args[0]!);
      if (shape === "pick") return go(n.args[0]!) || (go(n.args[1]!) && go(n.args[2]!));
      return n.args.some((a, i) => (!cx.ops.bare(a) || cx.ops.reads(n, i)) && go(a));
    }
    case "Make":
      return n.args.some(go);
    case "Values":
      return n.vals.some(go);
    case "Apply":
      return go(n.f) || n.args.some(go);
    case "Call": {
      const unread = cx.unread(n.def);
      return n.args.some((a, i) => !unread[i] && go(a));
    }
    case "Jump": {
      if (!cx.loop) return n.args.some(go);
      const unread = cx.unread(cx.loop[n.to]!);
      return n.args.some((a, i) => !unread[i] && go(a));
    }
    default:
      return false;
  }
}

export interface DefIn {
  id: DefId;
  params: readonly Var[];
  body: Node;
  loop: readonly DefId[];
}
/** Whether the lowering lowers the def's body. It writes a def that only signals (stub) without its body, but lowers
 *  that body as an arm of each other def of its loop that it does write in full. */
export const bodyLowered = (stub: (d: DefId) => boolean, d: DefId, loop: readonly DefId[]): boolean => !stub(d) || loop.some((x) => !stub(x));

/** For each def, find parameters that may go unread. Marking a callee parameter unread
 *  can remove demand from its callers, so repeat until no new parameter is marked. */
export function unreadOnSomePath(defs: readonly DefIn[], ops: StrictOps, maxRounds: number): Map<DefId, boolean[]> {
  const unread = new Map<DefId, boolean[]>(defs.map((d) => [d.id, d.params.map(() => false)]));
  const none: readonly boolean[] = [];
  for (let round = 0; ; round++) {
    let changed = false;
    for (const d of defs) {
      const own = unread.get(d.id)!;
      const cx: StrictCx = { ops, unread: (x) => unread.get(x) ?? none, ...(d.loop.length > 0 ? { loop: d.loop } : {}) };
      d.params.forEach((p, i) => {
        if (own[i] || always(d.body, p, cx)) return;
        own[i] = changed = true;
      });
    }
    if (!changed) return unread;
    if (round > maxRounds) throw new Error(`bend-emit-cl: parameter demand did not settle in ${maxRounds} rounds`);
  }
}
