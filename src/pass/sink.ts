// ---- A Small Def's Body At Its Call, Its Arguments Where The Body Reads Them ----
// Bend chooses with `match` only, so a choice between a value and a longer computation is written as a
// helper def that matches on a Bool: `find.pick(String.eq(n, m), h, find(n, t))`. The helper does not read
// its last parameter on every path, and the argument there is what the caller would rather not compute:
// the rest of a search, the text of an error.
//
// Where such a call is of a small def that is no loop and does not call itself, the def's body takes the
// call's place:
//   an argument that is a variable   takes the parameter's place by name;
//   a constant                       is written at each place the body reads the parameter;
//   for a parameter every path reads is bound ahead of the body, in the order of the arguments;
//   for any other parameter          is put where the body reads it, so it is evaluated only if that read
//                                    is reached; nowhere, when the body never reads it.
// Putting an argument where it is read holds when no run of the body reads the parameter twice, and not
// in a function value, which may run many times. Otherwise the call is left as it is. It is left too
// when an argument every path reads calls the def being rewritten: the helper's call says what the def
// does with that call's value, and the loop passes read it there (pass/loops.ts). And where the body's
// type is not the call's, or an argument's not its parameter's: Bend's types can be the same by a proof
// and written differently, and what is around the call reads the type the def says.
//
// A function value written out and called where it stands, which is what a helper that takes `_ => rest` and
// calls it leaves behind, is its body with the arguments bound first.
//
// So nothing is computed that the call would not compute, and each argument is computed once at most. A
// call of the def itself that ends up as the last thing a path does is a Jump from then on: the search
// above is a loop that makes no thunk and keeps no frame.
import { children, clone, fresh, withChildren } from "../ir/node.ts";
import type { DefId, Node, Unit, Var } from "../ir/node.ts";
import { tyFits } from "../ir/types.ts";
import { mostReads, put } from "./merge.ts";
import type { MergeOps } from "./merge.ts";

export interface SinkIn {
  id: DefId;
  params: readonly Var[];
  body: Node; // in the value phase
  loop: readonly DefId[];
}
export interface SinkOps extends MergeOps {
  /** A constant: writing it twice computes nothing twice. */
  constant: (n: Node) => boolean;
  /** The weight of a body (pass/inline.ts). */
  size: (n: Node) => number;
}
/** size: the heaviest body that takes a call's place. most: the most bodies one def takes in. */
export const SINK = { size: 24, most: 16 };

const callsDef = (n: Node, d: DefId): boolean => (n.$ === "Call" && n.def === d) || children(n).some((c) => callsDef(c, d));
const hasJump = (n: Node): boolean => n.$ === "Jump" || children(n).some(hasJump);

/** Whether the def's body can take the place of a call of it. */
export function sinkable(d: SinkIn, ops: SinkOps): boolean {
  return d.loop.length === 0 && !hasJump(d.body) && !callsDef(d.body, d.id) && ops.size(d.body) <= SINK.size;
}

/** The tree with each call of a function value written out there replaced by the function's body, its arguments bound first. */
export function applied(n: Node): Node {
  const kids = children(n);
  const next = kids.map(applied);
  const self = next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
  if (self.$ !== "Apply" || self.f.$ !== "Lam" || self.f.params.length !== self.args.length) return self;
  const f = self.f;
  return f.params.reduceRight<Node>((body, v, i) => ({ $: "Let", v, val: self.args[i]!, body, ty: body.ty }), f.body);
}

export interface Sunk {
  body: Node;
  /** The defs whose bodies took a call's place, once each, in the order met. */
  took: DefId[];
}

/**
 * The body of d with the calls that pass a computed argument to a parameter not read on every path replaced
 * by the callee's body. null when there is none. lazy: of a def, which parameters not every path reads.
 * The defs' own bodies are left as they are.
 */
export function sinkCalls(u: Unit, d: SinkIn, defs: ReadonlyMap<DefId, SinkIn>, lazy: (d: DefId) => readonly boolean[], ops: SinkOps): Sunk | null {
  let left = SINK.most;
  const took: DefId[] = [];
  const can = new Map<DefId, boolean>();
  const open = (e: SinkIn): boolean => can.get(e.id) ?? (can.set(e.id, sinkable(e, ops)), can.get(e.id)!);
  const go = (n: Node, within: readonly DefId[]): Node => {
    const kids = children(n);
    const next = kids.map((c) => go(c, within));
    const self = next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
    if (self.$ !== "Call" || self.declared) return self;
    const e = defs.get(self.def);
    // within: two @unsafe defs may call each other, and neither body goes into its own
    if (!e || e.id === d.id || within.includes(e.id) || self.args.length !== e.params.length) return self;
    const lz = lazy(e.id);
    if (!self.args.some((a, i) => lz[i] === true && a.$ !== "Var" && !ops.constant(a)) || !open(e) || left <= 0) return self;
    // the value of a call of d that every path of the body reads is what d goes on with after the call: the body
    // is where that is said, and loops.ts reads it there
    if (self.args.some((a, i) => lz[i] !== true && callsDef(a, d.id))) return self;
    // a def may give a value of another type than the one it says (a proof makes the two the same type), and take
    // one: the body stays behind its call, where what is around it reads the type the def says
    if (!tyFits(e.body.ty, self.ty) || self.args.some((a, i) => !tyFits(a.ty, e.params[i]!.ty))) return self;
    const ren = new Map<Var, Var>();
    const ahead: [Var, Node][] = [];
    const late: [Var, Node, boolean][] = [];
    e.params.forEach((p, i) => {
      const a = self.args[i]!;
      if (a.$ === "Var") return void ren.set(p, a.v);
      const w = fresh(u, p.hint, p.ty);
      ren.set(p, w);
      if (ops.constant(a)) late.push([w, a, true]);
      else if (lz[i] === true) late.push([w, a, false]);
      else ahead.push([w, a]);
    });
    let body = clone(u, e.body, ren);
    for (const [w, a, constant] of late) {
      if (!constant && mostReads(body, w, ops) > 1) return self;
      body = put(u, body, w, a, { n: 0 });
    }
    for (const [w, a] of ahead.reverse()) body = { $: "Let", v: w, val: a, body, ty: body.ty };
    left--;
    if (!took.includes(e.id)) took.push(e.id);
    return go(applied(body), [...within, e.id]);
  };
  const body = go(d.body, []);
  return took.length === 0 ? null : { body, took };
}
