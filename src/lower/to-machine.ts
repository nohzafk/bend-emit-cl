import { externFn, name_local } from "../codegen/naming.ts";
import { show } from "../codegen/print.ts";
import { C } from "../context.ts";
import type { Name, Scope } from "../emit-cl.ts";
import { fun_of, tele_fill } from "../frontend/terms.ts";
import { fresh, ref } from "../ir/node.ts";
import type { Def, Node, Var } from "../ir/node.ts";
import { clTypeOf } from "./emit.ts";
import { CL_OPTIMIZED } from "./intrinsics.ts";
import { ALIAS, FIELD_AT, BARE, DATA, P, POLY, POLY_ARGS, unsupported } from "./to-values.ts";
// ---- Lowering: the Value Phase to the Machine Phase ----
// The def's body as it is emitted. A value used twice in a scope is bound once, as cl_expr's
// emit_hold does it: two values are the same when they print the same, so this lowering
// prints as it goes, and a variable's hint is its Lisp name. Where a value-phase shape needs
// what this lowering does not do yet (a thunk, a loop), it throws Unsupported.

interface MScope {
  names: Scope; // the def's counters for local names
  binds: { v: Var; val: Node; text: string }[];
}
// A variable of the value phase: another name for a bound one, or a field of a matched value that no binding holds yet.
type Env = Map<Var, Var | Node>;
const isNode = (x: Var | Node | undefined): x is Node => x !== undefined && "$" in x;

/** The machine-phase body of the def, from its value-phase body. `names`: the def's scope after its parameters were named. */
export function bodyMachine(k: Name, head: Def, body: Node, names: Scope): Node {
  if (head.params.some((p) => p.mode === "lazy")) return unsupported("a lazy parameter");
  return scoped({ names, binds: [] }, (sc) => expr(sc, body, new Map()));
}

// What fn makes in a scope of its own, inside the let* of what it bound there.
function scoped(sc: MScope, fn: (inner: MScope) => Node): Node {
  const inner: MScope = { names: sc.names, binds: [] };
  const body = fn(inner);
  return inner.binds.reduceRight<Node>((b, { v, val }, i) => ({ $: "Let", v, val, body: b, ty: b.ty, ...(i > 0 ? { more: true } : {}) }), body);
}

// The variable that holds the value in this scope: one that holds a value that prints the same, or a new one.
function hold(sc: MScope, val: Node, k: string, data: boolean, named: boolean): Var {
  const text = show(val);
  const prior = sc.binds.find((b) => b.text === text);
  if (prior && (/^[^()\s]+$/.test(text) || /^\(bforce [^()\s]+\)$/.test(text) || data)) return prior.v;
  const name = name_local(sc.names, k);
  if (!named) C.FL.held.add(name);
  const v = fresh(C.UNIT, name, val.ty);
  sc.binds.push({ v, val, text });
  return v;
}

const POLY_RET_TYPES = new Set(["bend-u32", "bend-nat", "boolean", "single-float"]);
// A call of a def whose own result type is a type parameter is declared with the type at the call's arguments, when that is a scalar.
function typed(src: Node, out: Node, k: Name): Node {
  const T = POLY.get(src);
  if (!T || clTypeOf(fun_of(k).ret, false) !== "t") return out;
  const t = clTypeOf(tele_fill(T, POLY_ARGS.get(src)!), false);
  return POLY_RET_TYPES.has(t) ? { $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: { k: "any" } }, out], ty: out.ty } : out;
}

function expr(sc: MScope, n: Node, env: Env): Node {
  const go = (x: Node) => expr(sc, x, env);
  // a scope of its own: what it binds and names is not there for what comes after it
  const own = (x: Node, e: Env = new Map(env)) => scoped(sc, (inner) => expr(inner, x, e));
  switch (n.$) {
    case "Var": {
      const to = env.get(n.v);
      return isNode(to) ? unsupported("a matched field read before it is named") : ref(to ?? n.v);
    }
    case "Lit":
    case "Fail":
      return n;
    case "Match": {
      const on = (n.on as Extract<Node, { $: "Var" }>).v;
      const cur = env.get(on);
      // the matched value has a name: its own, or a binding made here
      const s = isNode(cur) ? hold(sc, cur, "t", false, false) : (cur ?? on);
      env.set(on, s);
      const struct = (k: string) => !CL_OPTIMIZED[C.FL.book.ctrs[k]!.f];
      for (const a of n.arms) if (a.pat.k === "ctor" && struct(a.pat.ctor)) C.FL.usedCtrs.add(a.pat.ctor);
      const arms = n.arms.map((a) => {
        const pat = a.pat;
        const e: Env = new Map(env);
        if (pat.k === "ctor") pat.fields.forEach((f) => e.set(f, { $: "Field", ctor: pat.ctor, index: FIELD_AT.get(f)!, of: ref(s), ty: f.ty }));
        return { pat: pat.k === "ctor" ? { ...pat, fields: [] } : pat, body: own(a.body, e) };
      });
      return { $: "Match", on: ref(s), arms, ty: n.ty };
    }
    case "Let": {
      if (ALIAS.has(n)) {
        // a matched field under the name the arm's function gives it; bound only where the arm reads it
        const src = env.get((n.val as Extract<Node, { $: "Var" }>).v);
        if (!isNode(src)) return unsupported("a named field under a second name");
        const v = fresh(C.UNIT, name_local(sc.names, n.v.hint), n.v.ty);
        if (ALIAS.get(n)) sc.binds.push({ v, val: src, text: show(src) });
        env.set(n.v, v);
        return go(n.body);
      }
      const v = hold(sc, go(n.val), n.v.hint, DATA.has(n.val), true);
      env.set(n.v, v);
      return go(n.body);
    }
    case "Prim": {
      switch (n.op) {
        case P.and:
        case P.or:
          return { ...n, args: [go(n.args[0]!), own(n.args[1]!)] };
        case P.if:
          return typed(n, { ...n, args: [go(n.args[0]!), own(n.args[1]!), own(n.args[2]!)] }, "Bool.pick");
        case P.nil:
        case P.store:
        case P.natAdd:
        case P.f32Bits:
          return { ...n, args: n.args.map(go) };
      }
      // an intrinsic: an argument that is no variable and no constant is bound first
      const xs = n.args.map(go);
      return { ...n, args: xs.map((e, i) => (BARE.has(n.args[i]!) ? e : ref(hold(sc, e, "x", DATA.has(n.args[i]!), false)))) };
    }
    case "Call": {
      const ext = externFn(n.def);
      const lz = ext?.lazy ?? C.LAZY.get(n.def) ?? [];
      if (n.args.some((_, i) => lz[i])) return unsupported("an argument for a lazy parameter");
      const out: Node = { ...n, args: n.args.map(go) };
      return ext ? out : typed(n, out, n.def);
    }
    case "Apply":
      return { ...n, f: go(n.f), args: n.args.map(go) };
    case "Make": {
      const out: Node = { ...n, args: n.args.map(go) };
      if (!CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f]) C.FL.usedCtrs.add(n.ctor);
      return out;
    }
    default:
      return unsupported(`${n.$} in the machine lowering`);
  }
}
