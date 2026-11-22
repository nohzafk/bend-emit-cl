// ---- Strictness on the Value Phase ----
// Three questions about a value-phase node, answered from the node:
//   always(n, p)   evaluating n reads the value of the variable p, whatever path it takes
//   cheap(n)       evaluating n ends, without an error, in at most CHEAP_MAX steps, and reads
//                  no variable that may hold a thunk
//   argKind(a)     how an argument for a lazy parameter is passed
// and settle, which answers them for every def of a unit until nothing changes: a parameter
// that its def's body does not always read is lazy; an argument for a lazy parameter that is
// cheap is evaluated before the call, any other is a thunk; a lazy parameter that no call
// passes a thunk never holds one. The lowering to the machine phase asks argKind again, of
// the settled facts, so both give each argument the same kind.
//
// What is evaluated where, in the value phase:
//   a Call evaluates its arguments for the parameters that are not lazy; a Make all of them;
//   an argument for a lazy parameter is evaluated by nobody here, cheap or not: always must
//     not depend on what is cheap, or the two questions would wait on each other;
//   a Jump to the def's own arm, for a lazy parameter, is computed in that round where the
//     argument names a parameter that may hold a thunk and whose value, any number of rounds
//     back, is made from the parameter the argument is for: that parameter itself, or another
//     the rounds make from it (argKind: round, roundVars; kept lazy, each round's thunk would
//     hold the thunk of a round before, and a read after n rounds would be n thunks deep).
//     Naming is enough: an argument that passes the parameter on as it is to a lazy parameter
//     of a call holds it all the same, and the call may read it.
//     It is computed in that round too where it reads a variable that a match on the parameter
//     it is for bound, a field of it or a field of a field (Round.parts), whether or not the
//     parameter may hold a thunk: the round has read the parameter, and makes the next value
//     from what it took out. That is a state the loop carries (a parser's, behind a fuel count
//     whose last round does not read it); kept lazy, every round would make a thunk and the
//     next one force it. Each such value is computed in a round that read the parameter; it
//     is computed for nothing when no round reads the parameter again before it is written
//     again or the loop ends. A field of another parameter does not count: the round has not
//     read this one, and a thunk that holds a field holds no thunk.
//     That is the emitter's doing, not the source's: always does not count it as a read of
//     anything;
//   and, or evaluate their first argument; if its test; a Match what it is on, then one arm,
//     also a Match of one arm whose fields nothing reads;
//   a pattern's field is a value: reading one evaluates nothing, and where an arm reads one it is read out of the
//     matched value, which costs steps; so is the matched value under its own name (Match.self): a read of it is
//     no read of the parameter the Match is on, which may hold a thunk and is forced again where it is read;
//   another operation evaluates each argument that is no variable and no constant (the
//     lowering binds it first), and a variable or constant where the operation's form always
//     evaluates it (a division reads its divisor first and may not read the dividend);
//   a function value evaluates nothing.
//
// What an operation or a constructor does alone is not known here: StrictOps answers it
// (pass/strict-ops.ts, from the printer's tables).
import { children, readsVar } from "../ir/node.ts";
import type { CtorId, DefId, Node, Var } from "../ir/node.ts";

/** The most steps a cheap value takes: computing one that is not needed costs about as much as the thunk. */
export const CHEAP_MAX = 64;

type Op = Extract<Node, { $: "Prim" | "Make" }>;
export interface StrictOps {
  /** The node is a variable or a constant: an argument that is one is evaluated nowhere. */
  bare: (n: Node) => boolean;
  /** and, or: the second argument is evaluated only after the first. pick: if. delay: evaluates nothing. */
  shape: (n: Extract<Node, { $: "Prim" }>) => "and" | "pick" | "delay" | null;
  /** The operation always evaluates its argument i, when that is a variable or a constant. */
  reads: (n: Op, i: number) => boolean;
  /** The steps of the operation or constructor alone, when it is cheap and total; else why it is not. */
  steps: (n: Op) => number | string;
  /** Testing a value for the constructor is cheap and total. */
  test: (c: CtorId) => boolean;
  /** Reading field `at` of a value of the constructor is cheap and total. */
  field: (c: CtorId, at: number) => boolean;
}

export interface StrictCx {
  ops: StrictOps;
  /** For each parameter of a def of this unit: whether it is lazy. */
  lazy: (d: DefId) => readonly boolean[];
  /** The variable may hold a thunk: a lazy parameter of the def at hand that some call passes one. */
  thunk: (v: Var) => boolean;
  /** The steps of the def's body when a call of it is cheap, else undefined. */
  steps: (d: DefId) => number | undefined;
  /** The def at hand, when it is in a loop: the loop's defs and the def's own parameters. */
  self?: { def: DefId; loop: readonly DefId[]; params: readonly Var[] };
}



/** Evaluating n reads the value of p on every path. */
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
      const lz = cx.lazy(n.def);
      return n.args.some((a, i) => !lz[i] && go(a));
    }
    case "Jump": {
      if (!cx.self) return n.args.some(go);
      const lz = cx.lazy(cx.self.loop[n.to]!);
      return n.args.some((a, i) => !lz[i] && go(a));
    }
    default:
      return false;
  }
}

/** n: what is left of the steps. why: the first reason the value is not cheap. */
export interface Budget {
  n: number;
  why?: string;
}
const no = (b: Budget, why: string): false => ((b.why ??= why), false);
const take = (b: Budget, n: number): boolean => (b.n -= n) >= 0 || no(b, `it takes more than ${CHEAP_MAX} operations, counting the bodies of the defs it calls`);

/** Evaluating n is cheap and total. */
export function cheap(n: Node, b: Budget, cx: StrictCx): boolean {
  const go = (x: Node): boolean => cheap(x, b, cx);
  switch (n.$) {
    case "Var":
      return cx.thunk(n.v) ? no(b, "it forces a value that may be a thunk") : take(b, 1);
    case "Lit":
    case "Lam":
      return take(b, 1);
    case "Fail":
      return no(b, "it may stop the program");
    case "Let":
    case "BindValues":
      return go(n.val) && go(n.body);
    case "Values":
      return n.vals.every(go);
    case "Match": {
      if (!go(n.on)) return false;
      if (n.num === "F32") return no(b, "it matches on an F32");
      for (const { pat, body } of n.arms) {
        if (pat.k === "ctor" && n.arms.length > 1 && !cx.ops.test(pat.ctor)) return no(b, "it matches on a value that is not cheap to test");
        // each field the arm reads is read out here; a row of a Nat gives its predecessor, of a word, cheaply, only the whole word
        const fields = pat.k === "default" ? [] : (pat.fields ?? []);
        for (const [j, f] of fields.entries()) {
          if (!readsVar(body, f)) continue;
          const ok = pat.k === "ctor" ? cx.ops.field(pat.ctor, pat.at?.[j] ?? j) : n.num === "Nat" || (fields.length === 1 && (pat.k === "lit" ? (pat.bits ?? 0) : 0) === 0);
          if (!ok) return no(b, "it reads a field that is not cheap to read");
          if (!take(b, 2)) return false;
        }
        if (!take(b, 2) || !go(body)) return false;
      }
      return true;
    }
    case "Prim":
    case "Make": {
      if (n.$ === "Prim" && cx.ops.shape(n) === "delay") return take(b, 1);
      const steps = n.$ === "Prim" && cx.ops.shape(n) ? 1 : cx.ops.steps(n);
      return typeof steps === "string" ? no(b, steps) : take(b, steps) && n.args.every(go);
    }
    case "Apply":
      return no(b, "it calls a closure");
    case "Call": {
      const steps = cx.steps(n.def);
      if (steps === undefined) return no(b, `it calls ${n.def}`);
      if (!take(b, steps + 1)) return false;
      const lz = cx.lazy(n.def);
      return n.args.every((a, i) => {
        if (!lz[i]) return go(a);
        // for a lazy parameter: as it is, or computed here when that is cheap, or a thunk, which is cheap to make
        if (cx.ops.bare(a)) return take(b, 1);
        const own: Budget = { n: CHEAP_MAX };
        return take(b, cheap(a, own, cx) ? CHEAP_MAX - own.n + 1 : 3);
      });
    }
    default:
      return no(b, `it is a ${n.$}`);
  }
}

/** How an argument for a lazy parameter is passed: a constant as it is; a variable as it is, thunk or value;
 *  computed where the Jump is (round); computed before the call (now); as a thunk. */
export type ArgKind = "const" | "pass" | "round" | "now" | "thunk";
/** What decides that an argument for one parameter, at a Jump to the def's own arm, is computed in the round. */
export interface Round {
  /** The lazy parameters whose value is made, any number of rounds back, from the parameter's; itself first. */
  made: readonly Var[];
  /** The variables that a match on the parameter, or on one of these, binds. */
  parts: readonly Var[];
}
/** acc: at a Jump to the def's own arm, what roundVars gives for the parameter the argument is for. b.why: when a
 *  thunk, why it is not cheap. */
export function argKind(a: Node, cx: StrictCx, acc?: Round, b: Budget = { n: CHEAP_MAX }): ArgKind {
  if (cx.ops.bare(a)) return a.$ === "Var" ? "pass" : "const";
  if (acc?.made.some((v) => cx.thunk(v) && readsVar(a, v))) return "round";
  if (acc?.parts.some((v) => readsVar(a, v))) return "round";
  return cheap(a, b, cx) ? "now" : "thunk";
}

/**
 * For each parameter of a def that goes round by calls of itself: the lazy parameters whose value is made, any number
 * of rounds back, from that parameter's value; the parameter itself is the first of them. An argument for the
 * parameter that names one of them and stays a thunk holds what an earlier round made the same way: a thunk for
 * every round. With them, parts: the variables the def's matches bind out of the parameter itself.
 */
export function roundVars(d: Pick<DefIn, "id" | "params" | "body" | "loop">, lazy: readonly boolean[]): Round[] {
  // part: a variable bound by a match on a parameter, or by a match on such a variable -> the parameter's place
  const part = new Map<Var, number>();
  const parts = (n: Node): void => {
    if (n.$ === "Match" && n.on.$ === "Var") {
      const j = part.get(n.on.v) ?? d.params.indexOf(n.on.v);
      if (j >= 0) for (const a of n.arms) for (const f of ("fields" in a.pat ? (a.pat.fields ?? []) : [])) part.set(f, j);
    }
    children(n).forEach(parts);
  };
  if (d.loop.includes(d.id)) parts(d.body);
  // from[i]: the parameters that an argument for the lazy parameter i names, at some call of the def by itself. A
  // parameter that is not lazy has none: it is a value every round, and nothing is made from a thunk through it.
  const from: Set<number>[] = d.params.map(() => new Set());
  const walk = (n: Node): void => {
    children(n).forEach(walk);
    if (n.$ !== "Jump" || d.loop[n.to] !== d.id) return;
    n.args.forEach((a, i) => {
      if (lazy[i]) d.params.forEach((p, j) => readsVar(a, p) && from[i]!.add(j));
    });
  };
  if (d.loop.includes(d.id)) walk(d.body);
  // j's value is made from i's: j is i, or an argument for j reads a parameter whose value is
  const made = (j: number, i: number, seen: Set<number>): boolean => {
    if (j === i) return true;
    if (seen.has(j)) return false;
    seen.add(j);
    return [...from[j]!].some((k) => made(k, i, seen));
  };
  return d.params.map((p, i) => {
    const vs = lazy[i] ? [p, ...d.params.filter((_, j) => j !== i && lazy[j] && made(j, i, new Set()))] : [];
    return { made: vs, parts: lazy[i] ? [...part].filter(([, k]) => k === i).map(([v]) => v) : [] };
  });
}

/** A def of the unit for the analysis: its value-phase body over its parameters. */
export interface DefIn {
  id: DefId;
  params: readonly Var[];
  body: Node;
  loop: readonly DefId[];
  /** Which parameters are lazy, where that is known and not to be found out: a twin's, and its def's as they were. */
  fixed?: readonly boolean[];
}
/** Where a parameter was first found to be passed a thunk: a call in the def `from`, in some round. The tables of a
 *  later round may give that argument another kind; the parameter stays one that may hold a thunk all the same. */
export interface Witness {
  from: DefId;
}
/** Whether the lowering lowers the def's body. It writes a def that only signals (stub) without its body, but lowers
 *  that body as an arm of each other def of its loop that it does write in full. */
export const bodyLowered = (stub: (d: DefId) => boolean, d: DefId, loop: readonly DefId[]): boolean => !stub(d) || loop.some((x) => !stub(x));
export interface Facts {
  lazy: Map<DefId, boolean[]>; // the parameter is not read on every path of the body
  thunked: Map<DefId, boolean[]>; // some call of this unit passes the parameter a thunk, or a variable that may hold one
  why: Map<DefId, (Witness | undefined)[]>;
  steps: Map<DefId, number>; // the defs whose body is cheap, and what it costs; no def of a loop
  order: Map<DefId, number>; // where each def is among the defs given
}

/** The steps of a def as the def `self` sees them: only of a def given before it. So no def counts its own steps or
 *  those of a def that calls it back, and a call that would go round is never computed early. */
export const stepsSeen =
  (f: Pick<Facts, "steps" | "order">, self: DefId) =>
  (x: DefId): number | undefined => {
    const [mine, its] = [f.order.get(self), f.order.get(x)];
    return mine !== undefined && its !== undefined && its < mine ? f.steps.get(x) : undefined;
  };

/** The facts where they stop changing. First which parameters are lazy: that depends on nothing else, and a parameter
 *  only turns lazy (unreadOnSomePath). Then, in rounds, the steps of each def (anew each round, the defs in order) and which parameters
 *  are passed a thunk (kept from round to round); the last round changes nothing, so every argument has, under the
 *  tables returned, the kind the round gave it. */
const selfOf = (d: DefIn) => (d.loop.length > 0 ? { self: { def: d.id, loop: d.loop, params: d.params } } : {});

/** Of each def, which parameters not every path of its body reads. It depends on nothing else, and a parameter only
 *  turns into one. */
export function unreadOnSomePath(defs: readonly DefIn[], ops: StrictOps, maxRounds: number): Map<DefId, boolean[]> {
  const lazy = new Map<DefId, boolean[]>(defs.map((d) => [d.id, d.fixed ? [...d.fixed] : d.params.map(() => false)]));
  const none: readonly boolean[] = [];
  for (let round = 0; ; round++) {
    let changed = false;
    for (const d of defs) {
      const lz = lazy.get(d.id)!;
      const cx: StrictCx = { ops, lazy: (x) => lazy.get(x) ?? none, thunk: () => false, steps: () => undefined, ...selfOf(d) };
      d.params.forEach((p, i) => {
        if (d.fixed || lz[i] || always(d.body, p, cx)) return;
        lz[i] = changed = true;
      });
    }
    if (!changed) return lazy;
    if (round > maxRounds) throw new Error(`bend-emit-cl: lazy parameters did not settle in ${maxRounds} rounds`);
  }
}

/** allStrict: no parameter is lazy but a twin's fixed ones (an experiment's switch, docs/eval-timing-checks.md). */
export function settle(defs: readonly DefIn[], ops: StrictOps, maxRounds: number, allStrict = false): Facts {
  const lazy = allStrict ? new Map<DefId, boolean[]>(defs.map((d) => [d.id, d.fixed ? [...d.fixed] : d.params.map(() => false)])) : unreadOnSomePath(defs, ops, maxRounds);
  const thunked = new Map<DefId, boolean[]>(defs.map((d) => [d.id, d.params.map(() => false)]));
  const why = new Map<DefId, (Witness | undefined)[]>(defs.map((d) => [d.id, []]));
  const order = new Map<DefId, number>(defs.map((d, i) => [d.id, i]));
  const none: readonly boolean[] = [];
  for (let round = 0; ; round++) {
    let changed = false;
    const steps = new Map<DefId, number>();
    for (const d of defs) {
      const lz = lazy.get(d.id)!;
      const th = thunked.get(d.id)!;
      const cx: StrictCx = {
        ops,
        lazy: (x) => lazy.get(x) ?? none,
        thunk: (v) => {
          const i = d.params.indexOf(v);
          return i >= 0 && lz[i]! && th[i]!;
        },
        steps: stepsSeen({ steps, order }, d.id),
        ...selfOf(d),
      };
      const accs = d.loop.length > 0 ? roundVars(d, lz) : [];
      // every call, also inside an argument or a function value: the lowering lowers them all
      const walk = (n: Node): void => {
        children(n).forEach(walk);
        const callee = n.$ === "Call" ? n.def : n.$ === "Jump" ? d.loop[n.to]! : null;
        if (callee === null || (n.$ !== "Call" && n.$ !== "Jump")) return;
        const clz = lazy.get(callee) ?? none;
        const cth = thunked.get(callee);
        n.args.forEach((a, i) => {
          if (!clz[i] || !cth || cth[i]) return;
          const kind = argKind(a, cx, n.$ === "Jump" && callee === d.id ? accs[i] : undefined);
          if (kind !== "thunk" && !(kind === "pass" && a.$ === "Var" && cx.thunk(a.v))) return;
          cth[i] = changed = true;
          why.get(callee)![i] = { from: d.id };
        });
      };
      walk(d.body);
      if (d.loop.length === 0) {
        const b: Budget = { n: CHEAP_MAX };
        if (cheap(d.body, b, cx)) steps.set(d.id, CHEAP_MAX - b.n);
      }
    }
    if (!changed) return { lazy, thunked, why, steps, order };
    if (round > maxRounds) throw new Error(`bend-emit-cl: thunk-free parameters did not settle in ${maxRounds} rounds`);
  }
}
