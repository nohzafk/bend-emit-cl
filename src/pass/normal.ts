// ---- The Normal Form of a Value-Phase Body ----
// Three rewrites, repeated until none applies. Each gives the same value on every input and
// evaluates nothing more, nothing sooner, and no parameter less:
//   known constructor   a Match on a Make, or on a variable a Let binds to a Make, whose
//                       arguments are variables and constants, is the arm of that
//                       constructor, each field the argument it is. An arm that reads the
//                       matched value reads the variable, or the Make under the value's name.
//   alias               a Let of a variable to a variable that is no parameter is its body
//                       over that variable. A parameter may hold a thunk, and the Let is
//                       where the source reads it: that Let stays.
//   dead binding        a Let nothing reads, whose value is cheap, total and reads no
//                       parameter, is its body.
// A pass that puts a Make where a parameter was (a twin that takes the parameter apart) runs
// this to take the Matches on it away. It may run any number of times.
import { children, readsVar, subst, withChildren } from "../ir/node.ts";
import type { Node, Unit, Var } from "../ir/node.ts";
import { CHEAP_MAX, cheap } from "./strict.ts";
import type { StrictCx, StrictOps } from "./strict.ts";
import { STRICT_OPS } from "./strict-ops.ts";

type Make = Extract<Node, { $: "Make" }>;

/** The body in normal form. params: the def's parameters that may hold a thunk; when that is not known, all of them. */
export function normal(u: Unit, params: readonly Var[], body: Node, ops: StrictOps = STRICT_OPS): Node {
  const own = new Set(params);
  // cheap and total, with every parameter taken to hold a thunk and no def known to be cheap
  const cx: StrictCx = { ops, lazy: () => [], thunk: (v) => own.has(v), steps: () => undefined };
  const made = new Map<Var, Make>();
  const known = (n: Node): Make | null => {
    const m = n.$ === "Make" ? n : n.$ === "Var" ? made.get(n.v) : undefined;
    return m && m.args.every(ops.bare) && u.ctors.get(m.ctor)?.fields.length === m.args.length ? m : null;
  };
  const go = (x: Node): Node => {
    if (x.$ === "Let") {
      const val = go(x.val);
      if (val.$ === "Var" && !own.has(val.v)) return go(subst(x.body, new Map([[x.v, val]])));
      if (val.$ === "Make") made.set(x.v, val);
      const rest = go(x.body);
      if (!readsVar(rest, x.v) && cheap(val, { n: CHEAP_MAX }, cx)) return rest;
      return val === x.val && rest === x.body ? x : { ...x, val, body: rest };
    }
    if (x.$ === "Match" && !x.num) {
      const m = known(x.on);
      const arm = m && (x.arms.find((a) => a.pat.k === "ctor" && a.pat.ctor === m.ctor) ?? x.arms.find((a) => a.pat.k === "default"));
      if (m && arm) {
        const map = new Map<Var, Node>();
        if (arm.pat.k === "ctor") arm.pat.fields.forEach((f, j) => map.set(f, m.args[(arm.pat as Extract<typeof arm.pat, { k: "ctor" }>).at?.[j] ?? j]!));
        const named = x.self !== undefined && readsVar(arm.body, x.self);
        if (named && x.on.$ === "Var") map.set(x.self!, x.on);
        const out = subst(arm.body, map);
        return go(named && x.on.$ !== "Var" ? { $: "Let", v: x.self!, val: x.on, body: out, ty: out.ty } : out);
      }
    }
    const kids = children(x);
    const next = kids.map(go);
    return next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
  };
  for (;;) {
    made.clear();
    const out = go(body);
    if (out === body) return out;
    body = out;
  }
}
