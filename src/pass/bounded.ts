// ---- A Recursion Of Known Depth ----
// A def that calls itself where the call's result is still needed is a loop that keeps what is left to do in a
// list of frames on the heap: a call of any depth ends. Where the depth is known and small, the machine stack
// holds it for less: no cell is made a level.
//
// The depth is known at a call that names it. A def has a fuel parameter when its body is a match on a Nat
// parameter, some call of the def by itself is no jump, and every call of the def by itself passes, for that parameter, the predecessor the match gave: the
// def calls itself at most as deep as the fuel it is given. A call from elsewhere that writes the fuel as a
// literal of at most DEPTH goes to a twin of the def that calls itself on the machine stack. The def itself stays
// the loop it is, for every other call: one that computes the fuel, one from outside the unit.
//
// The stack a twin takes has a bound only when nothing it calls comes back to a twin. So a def gets a twin only
// when no def it reaches, itself included, applies a function value, calls the def again, or holds a call that
// names a fuel (a call that could go to a twin): a twin's levels are never on the stack under another twin's.
// And only when its body is at most WIDTH nodes, as a level holds no more values than the body has nodes.
//
// A twin computes the arguments of a call in the order they are written. The frame loop of the def computes
// the call of itself first, so where two of them fail, the twin and the def may report different ones.
import { children, clone, fresh, withChildren } from "../ir/node.ts";
import type { DefId, Node, Unit, Var } from "../ir/node.ts";
import type { Ty } from "../ir/types.ts";

export interface BoundedDef {
  id: DefId;
  params: readonly Var[];
  ret: Ty;
  body: Node; // in the value phase
  loop: readonly DefId[];
}
export interface BoundedTwin {
  id: DefId;
  of: DefId;
  params: Var[];
  ret: Ty;
  body: Node;
  calls: number; // the calls from elsewhere that go to it
}
/** The deepest fuel a call may name to go to the twin. */
export const DEPTH = 256;
/** The most nodes a def's body has for it to get a twin. */
export const WIDTH = 200;
export const BOUNDED_SUFFIX = "$st";

/** The place of the def's fuel parameter, or -1. */
export function fuelOf(d: BoundedDef): number {
  if (d.loop.length > 1 || (d.loop.length === 1 && d.loop[0] !== d.id)) return -1;
  const m = d.body;
  if (m.$ !== "Match" || m.on.$ !== "Var" || m.num !== "Nat") return -1;
  const on = m.on.v;
  const i = d.params.indexOf(on);
  if (i < 0) return -1;
  const preds = new Set<Var>();
  for (const a of m.arms) if (a.pat.k === "lit" && a.pat.value >= 1) for (const f of a.pat.fields ?? []) preds.add(f);
  let self = 0; // the calls of itself whose result the def goes on with: what a frame would hold
  let ok = true;
  const walk = (n: Node): void => {
    if (n.$ === "Lam") {
      // a call of itself in a function value is made when the value is applied, at no known depth
      const inLam = (x: Node): void => {
        if ((x.$ === "Call" && x.def === d.id) || x.$ === "Jump") ok = false;
        children(x).forEach(inLam);
      };
      return inLam(n);
    }
    if ((n.$ === "Jump" && n.to === 0) || (n.$ === "Call" && n.def === d.id)) {
      if (n.$ === "Call") self++;
      const x = n.args[i];
      if (n.args.length !== d.params.length || !x || x.$ !== "Var" || !preds.has(x.v)) ok = false;
    } else if (n.$ === "Jump") ok = false;
    children(n).forEach(walk);
  };
  walk(m);
  return ok && self > 0 ? i : -1;
}

/** The twins, and each def's body where a call of it changed. */
export function bounded(u: Unit, defs: readonly BoundedDef[], depth: number = DEPTH, width: number = WIDTH): { twins: BoundedTwin[]; bodies: Map<DefId, Node>; dropped: DefId[] } {
  const dropped: DefId[] = []; // has a fuel, and what it reaches may come back to a twin, or it is too wide
  const fuel = new Map<DefId, number>();
  for (const d of defs) {
    const i = fuelOf(d);
    if (i >= 0) fuel.set(d.id, i);
  }
  const twins = new Map<DefId, BoundedTwin>();
  const byId = new Map(defs.map((d) => [d.id, d]));
  const named = (m: Node, from: DefId): m is Extract<Node, { $: "Call" }> => {
    if (m.$ !== "Call" || m.def === from || !fuel.has(m.def)) return false;
    const x = m.args[fuel.get(m.def)!];
    return !!x && x.$ === "Lit" && typeof x.value === "number" && Number.isInteger(x.value) && x.value >= 0 && x.value <= depth;
  };
  // of a def: the defs it calls, whether it applies a function value or names a fuel, its nodes
  const facts = new Map(
    defs.map((d) => {
      const calls = new Set<DefId>();
      let bad = false;
      let size = 0;
      const walk = (n: Node): void => {
        size++;
        if (n.$ === "Apply" || named(n, d.id)) bad = true;
        if (n.$ === "Call" && n.def !== d.id) calls.add(n.def);
        // a jump to another def of the loop reaches that def as a call does
        if (n.$ === "Jump" && d.loop[n.to] !== undefined && d.loop[n.to] !== d.id) calls.add(d.loop[n.to]!);
        children(n).forEach(walk);
      };
      walk(d.body);
      return [d.id, { calls, bad, size }];
    }),
  );
  const alone = (id: DefId): boolean => {
    const f0 = facts.get(id)!;
    if (f0.size > width) return false;
    const seen = new Set<DefId>([id]);
    const todo = [id];
    while (todo.length > 0) {
      const f = facts.get(todo.pop()!);
      if (!f) continue; // a def with no body here: a primitive of the runtime
      if (f.bad) return false;
      for (const c of f.calls) {
        if (c === id) return false;
        if (!seen.has(c)) seen.add(c), todo.push(c);
      }
    }
    return true;
  };
  for (const id of [...fuel.keys()]) if (!alone(id)) fuel.delete(id), dropped.push(id);
  const twin = (id: DefId): BoundedTwin => {
    const had = twins.get(id);
    if (had) return had;
    const d = byId.get(id)!;
    const tid = id + BOUNDED_SUFFIX;
    const ren = new Map<Var, Var>();
    const params = d.params.map((p) => {
      const q = fresh(u, p.hint, p.ty);
      ren.set(p, q);
      return q;
    });
    const own = (n: Node): Node => {
      const kids = children(n);
      const m = kids.length === 0 ? n : withChildren(n, kids.map(own));
      if (m.$ === "Jump") return { $: "Call", def: tid, args: m.args, ty: d.ret };
      if (m.$ === "Call" && m.def === id) return { ...m, def: tid };
      return m;
    };
    const t: BoundedTwin = { id: tid, of: id, params, ret: d.ret, body: own(clone(u, d.body, ren)), calls: 0 };
    twins.set(id, t);
    return t;
  };
  const bodies = new Map<DefId, Node>();
  for (const d of defs) {
    let changed = false;
    const go = (n: Node): Node => {
      const kids = children(n);
      const m = kids.length === 0 ? n : withChildren(n, kids.map(go));
      if (!named(m, d.id)) return m;
      const t = twin(m.def);
      t.calls++;
      changed = true;
      return { ...m, def: t.id };
    };
    const b = go(d.body);
    if (changed) bodies.set(d.id, b);
  }
  return { twins: [...twins.values()], bodies, dropped };
}
