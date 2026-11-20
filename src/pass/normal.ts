// ---- The Normal Form of a Value-Phase Body ----
// For the passes that make a twin of a def by putting a Make where a parameter was: this takes
// the Matches on that Make away. It runs on no other body. Three rewrites; each gives the same
// value on every input, evaluates nothing more and nothing sooner, and leaves out no
// evaluation that may fail, not end, or force a parameter:
//   known constructor   a Match on a Make, or on a variable a Let binds to a Make, is the
//                       first arm that takes that constructor (its own, or a default), each
//                       field the argument it is: a variable in its place, a constant under
//                       the field's name. Only for a product (a record emitted as a struct,
//                       a pair): making one cannot fail, and a field read gives back the
//                       argument, which a String's or an Array's constructor does not. And
//                       only where every argument is at hand: a constant, a variable that
//                       is no parameter that may hold a thunk (the Make evaluates such a
//                       parameter, and the field is its value where the parameter is the
//                       thunk), a function value, or a product of such, which is then made
//                       under the field's name where the arm reads the field whole. An arm that reads the matched value reads the variable, or
//                       the Make under the value's name.
//   alias               a Let of a variable to a variable at hand, of the same type, is its
//                       body over that variable. A Let to a parameter that may hold a thunk
//                       is where the source reads it: it stays.
//   dead binding        a Let nothing reads goes when its value is at hand, a function
//                       value, or a product made of such values.
// None is done where what is left would be just a parameter that may hold a thunk: an
// operation evaluates an argument that is computed before it starts, and reads one that is a
// variable only where it needs it, so the parameter would be read on fewer paths.
// Running it again changes nothing. The values are taken to be of their types, as checked
// Bend's are: a record's fields fit its slots.
import { children, readsVar, subst, withChildren } from "../ir/node.ts";
import type { CtorId, Node, Unit, Var } from "../ir/node.ts";
import { tyEq } from "../ir/types.ts";

type Make = Extract<Node, { $: "Make" }>;

/** The constructor of a pair. */
export const PAIR: CtorId = "Tuple";

/** The body in normal form. lazy: the def's parameters that may hold a thunk; when that is not known, all of them.
 *  product: the constructor makes a product. */
export function normal(u: Unit, lazy: readonly Var[], body: Node, product: (c: CtorId) => boolean = (c) => c === PAIR || u.ctors.get(c)?.rep === "struct"): Node {
  const own = new Set(lazy);
  const atHand = (n: Node): boolean => n.$ === "Lit" || (n.$ === "Var" && !own.has(n.v));
  // evaluating it or not shows nowhere
  const idle = (n: Node): boolean => atHand(n) || n.$ === "Lam" || (n.$ === "Make" && product(n.ctor) && n.args.every(idle));
  const made = new Map<Var, Make>();
  const known = (n: Node): Make | null => {
    const m = n.$ === "Make" ? n : n.$ === "Var" ? made.get(n.v) : undefined;
    return m && product(m.ctor) && m.args.every(idle) && u.ctors.get(m.ctor)?.fields.length === m.args.length ? m : null;
  };
  // the rewrite's result, unless that is just a parameter that may hold a thunk
  const or = (was: Node, now: Node): Node => (now.$ === "Var" && own.has(now.v) ? was : now);
  const go = (x: Node): Node => {
    if (x.$ === "Let") {
      const val = go(x.val);
      if (val.$ === "Make") made.set(x.v, val);
      const rest = go(x.body);
      const was: Node = val === x.val && rest === x.body ? x : { ...x, val, body: rest };
      if (val.$ === "Var" && !own.has(val.v) && tyEq(val.v.ty, x.v.ty)) return or(was, go(subst(rest, new Map([[x.v, val]]))));
      return !readsVar(rest, x.v) && idle(val) ? or(was, rest) : was;
    }
    if (x.$ === "Match" && !x.num) {
      const on = go(x.on);
      const m = known(on);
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
        if (named && on.$ === "Var") map.set(x.self!, on);
        let out = subst(arm.body, map);
        // what is no variable keeps the field's name: a Match in the arm may be on the field
        for (const [f, a] of consts.reverse()) out = { $: "Let", v: f, val: a, body: out, ty: out.ty };
        if (named && on.$ !== "Var") out = { $: "Let", v: x.self!, val: on, body: out, ty: out.ty };
        const now = go(out);
        if (!(now.$ === "Var" && own.has(now.v))) return now;
      }
    }
    const kids = children(x);
    const next = kids.map(go);
    return next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
  };
  return go(body);
}
