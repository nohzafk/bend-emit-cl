// ---- The Normal Form of a Value-Phase Body ----
// Product and twin passes substitute constructors for parameters; this resolves the resulting
// matches on known products whose fields are literals, variables, function values, or products
// of those. A field read gives back the constructor argument; nonvariables keep a binding
// under the field's name. A same-type variable alias is replaced by its value, and an unused
// binding goes when evaluating its value has no observable effect. Running again changes nothing.
import { children, readsVar, subst, withChildren } from "../ir/node.ts";
import type { CtorId, Node, Unit, Var } from "../ir/node.ts";
import { tyEq } from "../ir/types.ts";

type Make = Extract<Node, { $: "Make" }>;

/** The constructor of a pair. */
export const PAIR: CtorId = "Tuple";

/** Normalize the body using `product` to identify product constructors. */
export function normal(u: Unit, body: Node, product: (c: CtorId) => boolean = (c) => c === PAIR || u.ctors.get(c)?.rep === "struct"): Node {
  const atHand = (n: Node): boolean => n.$ === "Lit" || n.$ === "Var";
  // evaluating it or not shows nowhere
  const idle = (n: Node): boolean => atHand(n) || n.$ === "Lam" || (n.$ === "Make" && product(n.ctor) && n.args.every(idle));
  const made = new Map<Var, Make>();
  const known = (n: Node): Make | null => {
    const m = n.$ === "Make" ? n : n.$ === "Var" ? made.get(n.v) : undefined;
    return m && product(m.ctor) && m.args.every(idle) && u.ctors.get(m.ctor)?.fields.length === m.args.length ? m : null;
  };
  const go = (x: Node): Node => {
    if (x.$ === "Let") {
      const val = go(x.val);
      if (val.$ === "Make") made.set(x.v, val);
      const rest = go(x.body);
      const was: Node = val === x.val && rest === x.body ? x : { ...x, val, body: rest };
      if (val.$ === "Var" && tyEq(val.v.ty, x.v.ty)) return go(subst(rest, new Map([[x.v, val]])));
      return !readsVar(rest, x.v) && idle(val) ? rest : was;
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
        return go(out);
      }
    }
    const kids = children(x);
    const next = kids.map(go);
    return next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
  };
  return go(body);
}
