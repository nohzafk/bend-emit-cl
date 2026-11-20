// ---- The Normal Form of a Value-Phase Body ----
// Three rewrites. Each gives the same value on every input, evaluates nothing more and nothing
// sooner, and leaves out no evaluation that may fail, not end, or force a parameter:
//   known constructor   a Match on a Make, or on a variable a Let binds to a Make, is the
//                       first arm that takes that constructor (its own, or a default), each
//                       field the argument it is: an argument that is a variable in its
//                       place, a constant under the field's name. Only where every argument
//                       is at hand: a constant, or a variable that is no parameter that may
//                       hold a thunk. The Make evaluates such a parameter, and the field is
//                       the value where the parameter is the thunk. A Make that is the
//                       scrutinee itself goes with the Match, so its constructor has to be
//                       total. An arm that reads the matched value reads the variable, or
//                       the Make under the value's name.
//   alias               a Let of a variable to a variable at hand is its body over that
//                       variable. A Let to a parameter that may hold a thunk is where the
//                       source reads it: it stays.
//   dead binding        a Let nothing reads goes when its value is at hand, a function
//                       value, or a Make of such values by a total constructor.
// A pass that puts a Make where a parameter was (a twin that takes the parameter apart) runs
// this to take the Matches on it away. Running it again changes nothing.
import { children, readsVar, subst, withChildren } from "../ir/node.ts";
import type { Node, Unit, Var } from "../ir/node.ts";
import type { StrictOps } from "./strict.ts";
import { STRICT_OPS } from "./strict-ops.ts";

type Make = Extract<Node, { $: "Make" }>;

/** The body in normal form. lazy: the def's parameters that may hold a thunk; when that is not known, all of them. */
export function normal(u: Unit, lazy: readonly Var[], body: Node, ops: Pick<StrictOps, "steps"> = STRICT_OPS): Node {
  const own = new Set(lazy);
  const atHand = (n: Node): boolean => n.$ === "Lit" || (n.$ === "Var" && !own.has(n.v));
  const total = (m: Make): boolean => typeof ops.steps(m) === "number";
  // evaluating it or not shows nowhere
  const idle = (n: Node): boolean => atHand(n) || n.$ === "Lam" || (n.$ === "Make" && total(n) && n.args.every(idle));
  const made = new Map<Var, Make>();
  const known = (n: Node): Make | null => {
    const m = n.$ === "Make" ? (total(n) ? n : undefined) : n.$ === "Var" ? made.get(n.v) : undefined;
    return m && m.args.every(atHand) && u.ctors.get(m.ctor)?.fields.length === m.args.length ? m : null;
  };
  const go = (x: Node): Node => {
    if (x.$ === "Let") {
      const val = go(x.val);
      if (val.$ === "Var" && !own.has(val.v)) return go(subst(x.body, new Map([[x.v, val]])));
      if (val.$ === "Make") made.set(x.v, val);
      const rest = go(x.body);
      if (!readsVar(rest, x.v) && idle(val)) return rest;
      return val === x.val && rest === x.body ? x : { ...x, val, body: rest };
    }
    if (x.$ === "Match" && !x.num) {
      const m = known(x.on);
      const arm = m && x.arms.find((a) => a.pat.k === "default" || (a.pat.k === "ctor" && a.pat.ctor === m.ctor));
      if (m && arm) {
        const map = new Map<Var, Node>();
        const consts: [Var, Node][] = [];
        if (arm.pat.k === "ctor") {
          const at = arm.pat.at;
          arm.pat.fields.forEach((f, j) => {
            const a = m.args[at?.[j] ?? j]!;
            if (a.$ === "Var") map.set(f, a);
            else consts.push([f, a]);
          });
        }
        const named = x.self !== undefined && readsVar(arm.body, x.self);
        if (named && x.on.$ === "Var") map.set(x.self!, x.on);
        let out = subst(arm.body, map);
        // a constant keeps the field's name: a Match in the arm may be on the field
        for (const [f, a] of consts.reverse()) out = { $: "Let", v: f, val: a, body: out, ty: out.ty };
        return go(named && x.on.$ !== "Var" ? { $: "Let", v: x.self!, val: x.on, body: out, ty: out.ty } : out);
      }
    }
    const kids = children(x);
    const next = kids.map(go);
    return next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
  };
  return go(body);
}
