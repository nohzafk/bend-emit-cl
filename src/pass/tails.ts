// ---- Tail calls SBCL keeps ----
// A def's ftype says its result, and SBCL checks a value against it where it cannot tell: the value of a call of a
// function value (its type and how many values it is), or of a def whose own declaration says less. A call whose
// value is checked after it returns is no tail call: it leaves a frame. One frame is nothing; one for every time
// round a cycle of tail calls is a stack that grows with the input. Bend runs a program in continuation-passing style in constant
// stack, and such a program would exhaust the control stack here. So a def that ends in such a call declares no
// result: nothing is checked after the call, and the call is a jump. What a caller knew from the declaration, each
// call of such a def that is not itself where a function ends says with a checked `the`.
import { C } from "../context.ts";
import { children, withChildren } from "../ir/node.ts";
import type { Def, DefId, Node } from "../ir/node.ts";
import { defClTypes, headOf } from "../lower/heads.ts";
import { P } from "../lower/to-values.ts";

/** Whether the i-th child of n is where n ends: its value is n's value, and n has nothing left to do after it. */
function last(n: Node, i: number): boolean {
  switch (n.$) {
    case "Let":
    case "BindValues":
      return i === 1;
    case "Match":
      return i > 0;
    case "Loop":
      // a round of a loop with frames or a buffer ends in the loop, which goes on with its value
      return !n.frames && !n.buffer && i >= n.inits.length;
    case "Prim":
      return n.op === P.if ? i > 0 : n.op === P.the || n.op === P.and || n.op === P.or ? i === 1 : false;
    default:
      return false;
  }
}

/** The nodes a function's body ends in: the value of each is the function's value. A Jump is none: it goes round. */
export function ends(n: Node, out: Node[] = []): Node[] {
  if (n.$ === "Jump") return out;
  let through = false;
  children(n).forEach((k, i) => {
    if (!last(n, i)) return;
    through = true;
    ends(k, out);
  });
  if (!through) out.push(n);
  return out;
}

const isCall = (n: Node): boolean => n.$ === "Call" || n.$ === "Apply";

/**
 * Marks each def that ends in a call SBCL would check after it returns (Def.anyResult), drops a declared type from
 * around such a call, and declares each other call of a marked def with the def's result type.
 */
export function tailsCl(defs: Def[]): void {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const types = new Map<DefId, string[]>();
  const results = (id: DefId): string[] => {
    let r = types.get(id);
    if (!r) types.set(id, (r = defClTypes(byId.get(id) ?? headOf(id)).results));
    return r;
  };
  const bodies = defs.filter((d) => d.body !== null && !C.DUP_STUBS.has(d.id));
  const tails = new Map(bodies.map((d) => [d.id, ends(d.body!).filter(isCall)]));
  const open = new Set<DefId>();
  // Whether d is reached from e by calls that are each where a def ends: then a call of e where d ends is on a
  // round of tail calls, and a frame it left behind would be one for every time round.
  const round = (d: DefId, e: DefId): boolean => {
    const seen = new Set<DefId>([e]);
    const todo = [e];
    while (todo.length > 0) {
      for (const c of tails.get(todo.pop()!) ?? []) {
        if (c.$ !== "Call" || seen.has(c.def)) continue;
        if (c.def === d) return true;
        seen.add(c.def);
        todo.push(c.def);
      }
    }
    return false;
  };
  // The value of e, where d ends, is checked against d's declaration after e returns, and the frame that check
  // needs is one of a number the program does not bound: e is a function value, which may call anything, or a def
  // that declares no result, or a def on a round of tail calls with d whose declaration says less than d's.
  const checked = (d: Def, e: Node): boolean => {
    if (e.$ !== "Call") return true;
    if (open.has(e.def)) return true;
    const mine = results(d.id);
    const theirs = results(e.def);
    const less = mine.length !== theirs.length || mine.some((t, i) => t !== "t" && t !== theirs[i]);
    return less && (e.def === d.id || round(d.id, e.def));
  };
  for (let again = true; again; ) {
    again = false;
    for (const d of bodies) {
      if (open.has(d.id) || !tails.get(d.id)!.some((e) => checked(d, e))) continue;
      open.add(d.id);
      again = true;
    }
  }
  if (open.size === 0 && !bodies.some((d) => hasFn(d.body!))) return;

  const the = (t: string, n: Node): Node => ({ $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: { k: "any" } }, n], ty: n.ty });
  // a node that is not where a function ends: a call of a marked def says the def's result type
  const inner = (n: Node): Node => {
    if (n.$ === "Lam" || n.$ === "Thunk") {
      const body = end(n.body, true);
      return body === n.body ? n : { ...n, body };
    }
    const ks = children(n);
    const ms = ks.map(inner);
    const m = ms.every((k, i) => k === ks[i]) ? n : withChildren(n, ms);
    if (m.$ !== "Call" || !open.has(m.def)) return m;
    const r = results(m.def);
    return r.every((t) => t === "t") ? m : the(r.length === 1 ? r[0]! : `(values ${r.join(" ")} &optional)`, m);
  };
  // a node where a function ends. free: the function declares no result, so a type said around a call it ends in
  // would be a check after the call, and is dropped.
  const end = (n: Node, free: boolean): Node => {
    if (n.$ === "Lam" || n.$ === "Thunk") return inner(n);
    const ks = children(n);
    const ms = ks.map((k, i) => (last(n, i) ? end(k, free) : inner(k)));
    if (free && n.$ === "Prim" && n.op === P.the && ends(ms[1]!).some(isCall)) return ms[1]!;
    return ms.every((k, i) => k === ks[i]) ? n : withChildren(n, ms);
  };
  for (const d of bodies) {
    if (open.has(d.id)) d.anyResult = true;
    d.body = end(d.body!, open.has(d.id));
  }
}

const hasFn = (n: Node): boolean => n.$ === "Lam" || n.$ === "Thunk" || children(n).some(hasFn);
