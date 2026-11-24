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
  states: number; // the fewest arms of a match on a word that make its arms rounds of their own
}
// Chosen on host-app's image against the limits in characters of the printed body that these replace
// (400, 1200, 30000, 8000): the lowest size at which no workload of the scoreboard is slower.
// round: at 60 bend-kit's SipHash round stays a call (its hash of 16 MB: 14.9 ms); at 120 it is expanded (9.8 ms).
export const LIMITS: Limits = { size: 24, exp: 96, caller: 1800, huge: 480, round: 120, states: 3 };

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
  /** The def calls itself on the machine stack and is made no loop. */
  stack?: boolean;
}
export interface Inline {
  size: Map<DefId, number>;
  exp: Map<DefId, number>; // the def's nodes with the inline defs it calls put in; a def of a loop: the whole loop's
  inline: Set<DefId>;
  single: Set<DefId>;
  kept: Set<DefId>; // not inline, but its expansion is kept: a def that names it inline gets it
  takes: Map<DefId, DefId[]>; // a loop: the kept defs it names inline, as every round of it calls them
  full: Map<DefId, number>; // such a loop: its nodes with the inline defs and the defs it names put in
}
export interface InlineOps {
  /** A node that evaluates its first child and then one of the others. */
  pick: (n: Node) => boolean;
  /** A node that evaluates its first child and then, perhaps, the others (and, or). */
  first?: (n: Node) => boolean;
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
    if (!changed) return { size: sizes, exp, inline, single, ...taken(defs, sizes, calls, exp, inline, single, limits, ops) };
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
// reach through them, and through the kept defs that are no loops. A kept loop is named and no more: a call of
// it may run no round, and its expansion brings the names of its own rounds with it.
// A loop that matches a word of three or more values is a machine of that many states (the tag of a sum passed
// as its parts, pass/sums.ts): a state's arm is a round of its own, and no def is called in every state. There
// the loop names what each arm that jumps back calls every time, and so does such a match inside an arm. Where
// that is too much for the loop (full past the limit of a caller), the loop names what all its states call, as
// a loop with no such match does. A loop that takes more names weighs more where another loop names it.
// What counts as called: the body of a function value runs when the value is applied, and the second
// operand of and/or only if the first does not decide; neither is a guaranteed call of the round.
// A call is followed only to a def given before the def that makes it: the expansion of a later def is not there
// where the caller is compiled. So what a def reaches is settled by the defs before it, whatever loop asks, and
// the defs are answered in the order they are given. (Two @unsafe defs that call each other: the one given
// first is the one the other can expand, so there the order of the two in the source decides.)
// What a loop names is expanded wherever its expansion calls it, and a named def's expansion calls the next: a
// round of AES names the S-box, which is called 16 times and calls what the loop names 8 times each. So the
// loop's weight with all of it put in (full) is compared to the limit of a caller; past it the loop names nothing.
const own = (d: InlineIn): boolean => d.loop.length === 1 && d.loop[0] === d.id;

function taken(defs: readonly InlineIn[], sizes: Map<DefId, number>, calls: Map<DefId, DefId[]>, exp: Map<DefId, number>, inline: Set<DefId>, single: Set<DefId>, limits: Limits, ops: InlineOps): Pick<Inline, "kept" | "takes" | "full"> {
  const takes = new Map<DefId, DefId[]>();
  const full = new Map<DefId, number>();
  const at = new Map(defs.map((d, i) => [d.id, i]));
  // the loop's nodes with the inline defs and the named ones put in, each as often as it is called.
  // A named loop brings the names of its own rounds, and the names of the loop it is expanded in hold inside it
  // too. Which name holds where is not followed: every name of either counts wherever it is called, so the
  // weight is no less than what SBCL expands.
  const weigh = (d: InlineIn, i: number, names: readonly DefId[]): number => {
    const named = new Set<DefId>();
    const more = [...names];
    for (let k = more.pop(); k !== undefined; k = more.pop()) {
      if (named.has(k)) continue;
      named.add(k);
      more.push(...(takes.get(k) ?? []));
    }
    const put = (k: DefId, from: number): boolean => (at.get(k) ?? from) < from && (inline.has(k) || named.has(k));
    const need = new Set<DefId>();
    const todo = (calls.get(d.id) ?? []).filter((k) => put(k, i));
    for (let k = todo.pop(); k !== undefined; k = todo.pop()) {
      if (need.has(k)) continue;
      need.add(k);
      for (const c of calls.get(k) ?? []) if (put(c, at.get(k)!)) todo.push(c);
    }
    const w = new Map<DefId, number>();
    const sum = (k: DefId, from: number): number => sizes.get(k)! + (calls.get(k) ?? []).reduce((t, c) => t + (put(c, from) ? (w.get(c) ?? 0) : 0), 0);
    for (const k of [...need].sort((a, b) => at.get(a)! - at.get(b)!)) w.set(k, sum(k, at.get(k)!));
    return sum(d.id, i);
  };
  // the defs a loop may name
  const cand = new Set<DefId>();
  for (const d of defs) {
    // a def that calls itself on the machine stack has no expansion that ends
    if (inline.has(d.id) || single.has(d.id) || (d.loop.length > 0 && !own(d)) || d.stack) continue;
    if (exp.get(d.id)! <= limits.round) cand.add(d.id);
  }
  const none: ReadonlySet<DefId> = new Set();
  const union = (xs: readonly ReadonlySet<DefId>[]): ReadonlySet<DefId> => (xs.length === 1 ? xs[0]! : new Set(xs.flatMap((x) => [...x])));
  const meet = (xs: readonly ReadonlySet<DefId>[]): ReadonlySet<DefId> => (xs.length === 0 ? none : new Set([...xs[0]!].filter((k) => xs.every((x) => x.has(k)))));
  // what a call of the def reaches: the def when it is a candidate, and, of a def that is no loop, what its body calls every time
  const reach = new Map<DefId, ReadonlySet<DefId>>();
  // from: the place of the def the tree is of
  const call = (k: DefId, from: number): ReadonlySet<DefId> => ((at.get(k) ?? from) < from ? (reach.get(k) ?? none) : none);
  const args = (as: readonly Node[], from: number): ReadonlySet<DefId>[] => as.map((a) => must(a, from));
  // the candidates called whenever the tree is evaluated
  const must = (n: Node, from: number): ReadonlySet<DefId> => {
    switch (n.$) {
      case "Var":
      case "Lit":
      case "Lam":
        return none;
      case "Call":
        return union([call(n.def, from), ...args(n.args, from)]);
      case "Match":
        return union([must(n.on, from), meet(n.arms.map((a) => must(a.body, from)))]);
      default: {
        const kids = children(n);
        if (ops.first?.(n)) return must(kids[0]!, from);
        if (ops.pick(n)) return union([must(kids[0]!, from), meet(kids.slice(1).map((c) => must(c, from)))]);
        return union(kids.map((c) => must(c, from)));
      }
    }
  };
  // the candidates called whenever the tree is evaluated and ends in a jump of d; null: the tree has no jump
  let states = true; // whether the arms of a match on a word are rounds of their own
  const round = (n: Node, from: number): ReadonlySet<DefId> | null => {
    const alts = (first: Node, rest: readonly Node[]): ReadonlySet<DefId> | null => {
      const rs = rest.map((x) => round(x, from)).filter((x): x is ReadonlySet<DefId> => x !== null);
      return rs.length === 0 ? null : union([must(first, from), meet(rs)]);
    };
    switch (n.$) {
      case "Var":
      case "Lit":
      case "Lam":
        return null;
      case "Jump":
        return union(args(n.args, from));
      case "Match": {
        // a loop that goes by a word's value: each arm is a round of its own
        if (states && n.num === "U32" && n.on.$ === "Var" && n.arms.length >= limits.states) {
          const rs = n.arms.map((a) => round(a.body, from)).filter((x): x is ReadonlySet<DefId> => x !== null);
          return rs.length === 0 ? null : union(rs);
        }
        return alts(n.on, n.arms.map((a) => a.body));
      }
      default: {
        const kids = children(n);
        if (ops.pick(n) || ops.first?.(n)) return alts(kids[0]!, kids.slice(1));
        const rs = kids.map((c) => round(c, from));
        if (rs.every((x) => x === null)) return null;
        return union(kids.map((c, i) => rs[i] ?? must(c, from)));
      }
    }
  };
  defs.forEach((d, i) => {
    if (own(d)) {
      if (exp.get(d.id)! <= limits.caller) {
        for (states of [true, false]) {
          const ks = [...(round(d.body, i) ?? none)];
          const w = ks.length > 0 ? weigh(d, i, ks) : 0;
          if (ks.length > 0 && w <= limits.caller) {
            takes.set(d.id, ks);
            full.set(d.id, w);
            break;
          }
        }
        states = true;
      }
      if (cand.has(d.id)) reach.set(d.id, new Set([d.id]));
    } else if (cand.has(d.id)) reach.set(d.id, union([new Set([d.id]), must(d.body, i)]));
    else if (inline.has(d.id)) reach.set(d.id, must(d.body, i));
  });
  // only a def some loop names has its expansion kept
  return { kept: new Set([...takes.values()].flat()), takes, full };
}
