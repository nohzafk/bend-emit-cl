import { externFn, name_id, name_local } from "../codegen/naming.ts";
import { show, showTail } from "../codegen/print.ts";
import { C } from "../context.ts";
import type { Name, Scope } from "../emit-cl.ts";
import { markThunked } from "../frontend/file.ts";
import { fun_of } from "../frontend/terms.ts";
import { formCheck } from "./dup-check.ts";
import { reportLocal, reportRef } from "../report.ts";
import { children, fresh, readsVar, ref } from "../ir/node.ts";
import type { Def, Node, Var } from "../ir/node.ts";
import { CHEAP_MAX, always, argKind, cheap, reads, stepsSeen } from "../pass/strict.ts";
import { STRICT_OPS } from "../pass/strict-ops.ts";
import type { StrictCx } from "../pass/strict.ts";
import type { Round } from "../ir/node.ts";
import { TWINS, headExtern } from "./heads.ts";
import { CL_OPTIMIZED } from "./intrinsics.ts";
import { LITS_TABLE_MIN, lits_const, lits_spare, lits_table } from "./match.ts";
import { P, bare, unsupported } from "./to-values.ts";
// ---- Lowering: the Value Phase to the Machine Phase ----
// The def's body as it is emitted. A value used twice in a scope is bound once (hold): two
// values are the same when they print the same, so this lowering prints as it goes, and a
// variable's hint is its Lisp name.

interface MScope {
  names: Scope; // the def's counters for local names
  binds: { v: Var; val: Node; text: string }[];
  d: DefCx;
}
// The def being lowered: its parameters, those of them that may hold a thunk, and the defs of the loop it is in.
interface DefCx {
  self: Name;
  over: Var[]; // the parameters as the value-phase body names them
  params: Var[];
  lazy: Set<Var>;
  loop: Name[];
}
// A variable of the value phase is a variable here: the one that holds it. late: the fields to bind where the lowering
// comes to an arm's body, of a Match around it.
class Env extends Map<Var, Var> {
  late = new Map<Node, { f: Var; val: Node }[]>();
  sub(): Env {
    const e = new Env(this);
    e.late = this.late;
    return e;
  }
}

/** The machine-phase body of the def over head's parameters, from its value-phase body over `over`. `names`: the def's scope after its parameters were named. */
export function bodyMachine(k: Name, head: Def, body: Node, over: Var[], names: Scope): Node {
  const d: DefCx = { self: k, over, params: head.params.map((p) => p.v), lazy: new Set(head.params.filter((p) => p.mode === "lazy").map((p) => p.v)), loop: head.loop };
  const env = new Env(over.flatMap((v, i): [Var, Var][] => (v === d.params[i] ? [] : [[v, d.params[i]!]])));
  return scoped({ names, binds: [], d }, (sc) => expr(sc, body, env));
}

// An argument for a lazy parameter (parameter `at` of `callee`, a def of this unit, or null):
// a constant as it is; a variable passed on as it is, thunk or value; a value that is cheap
// and total computed before the call; anything else a thunk, its body in a scope of its own.
// At a round of the def's own loop (acc: the parameter the argument is for), an argument that
// reads variables that may hold a thunk is a thunk too: the source computes it only where the
// parameter is read after the round, and it, or a thunk it reads, may fail. Two things keep
// that cheap (Round, ir/node.ts): it follows what the variables it always reads hold, so a
// loop's worth of such thunks is forced without a frame each; and where it is cheap and total
// once those it reads hold values, a round that finds values in them computes it.
function lazyArg(sc: MScope, a: Node, env: Env, callee: Name | null, at: number, acc?: Var): Node {
  const cx: StrictCx = {
    ops: STRICT_OPS,
    lazy: (d) => C.LAZY.get(d) ?? [],
    thunk: (v) => sc.d.lazy.has(env.get(v) ?? v),
    steps: stepsSeen(C.STEPS, sc.d.self),
  };
  const budget: { n: number; why?: string } = { n: CHEAP_MAX };
  const kind = argKind(a, cx, acc, budget);
  const site = (): string => `argument for ${(TWINS.has(callee!) ? undefined : fun_of(callee!).live[at]?.[1]) ?? `parameter ${at + 1}`} at the call in ${reportRef(name_id("$", sc.names.def))}`;
  if (acc && (kind === "round" || kind === "thunk")) {
    const seen = new Set<Var>();
    const walk = (n: Node): void => (n.$ === "Var" ? void seen.add(n.v) : children(n).forEach(walk));
    walk(a);
    const held = [...seen].filter((v) => cx.thunk(v) && reads(a, v, cx));
    const own: { n: number; why?: string } = { n: CHEAP_MAX };
    const ok = held.length > 0 && cheap(a, own, { ...cx, thunk: (v) => !held.includes(v) && cx.thunk(v) });
    const pass = (vs: Var[]): Round["after"] => [...new Set(vs.map((v) => env.get(v) ?? v))].map((v) => ({ $: "Pass", v, ty: v.ty }));
    const after = pass(held.filter((v) => always(a, v, cx)));
    if (after.length > 0 || ok) {
      const lower = (): Node => scoped(sc, (inner) => expr(inner, a, env.sub()));
      const body = lower();
      if (process.env.BEND_EMIT_IR_CHECK) formCheck(sc.names.def, body, show(body));
      if (kind === "thunk") markThunked(callee, at, () => `${site()} is not cheap: ${budget.why ?? "it is not cheap and total"}`);
      const round: Round = { after, ...(ok ? { now: { unless: pass(held), val: { $: "Prim", op: P.eager, args: [lower()], ty: body.ty } } } : {}) };
      return { $: "Thunk", body, ty: body.ty, round };
    }
  }
  if (kind === "const") return a.$ === "Prim" && a.op === P.nil ? a : expr(sc, a, env);
  if (kind === "pass") {
    const to = env.get((a as Extract<Node, { $: "Var" }>).v) ?? (a as Extract<Node, { $: "Var" }>).v;
    if (sc.d.lazy.has(to)) markThunked(callee, at, () => `${site()} is ${reportLocal(to.hint)}, which may hold a thunk`);
    return { $: "Pass", v: to, ty: a.ty };
  }
  const body = scoped(sc, (inner) => expr(inner, a, env.sub()));
  if (process.env.BEND_EMIT_IR_CHECK) formCheck(sc.names.def, body, show(body));
  if (kind === "now") return { $: "Prim", op: P.eager, args: [body], ty: body.ty };
  markThunked(callee, at, () => `${site()} is not cheap: ${budget.why ?? "it is not cheap and total"}`);
  return { $: "Thunk", body, ty: body.ty };
}

// What fn makes in a scope of its own, inside the let* of what it bound there.
function scoped(sc: MScope, fn: (inner: MScope) => Node): Node {
  const inner: MScope = { names: sc.names, binds: [], d: sc.d };
  const body = fn(inner);
  return inner.binds.reduceRight<Node>((b, { v, val }, i) => ({ $: "Let", v, val, body: b, ty: b.ty, ...(i > 0 ? { more: true } : {}) }), body);
}

// The variable that holds the value in this scope: one that holds a value that prints the same, or a new one.
function hold(sc: MScope, val: Node, k: string, data: boolean, named: boolean): Var {
  const text = show(val);
  const prior = sc.binds.find((b) => b.text === text);
  if (prior && (/^[^()\s]+$/.test(text) || val.$ === "Force" || data)) return prior.v;
  const name = name_local(sc.names, k);
  if (!named) C.FL.held.add(name);
  const v = fresh(C.UNIT, name, val.ty);
  sc.binds.push({ v, val, text });
  return v;
}

const POLY_RET_TYPES: Record<string, string> = { u32: "bend-u32", nat: "bend-nat", bool: "boolean", f32: "single-float" };
// A call the value phase typed (its def's own result type is a type parameter) is declared with that type.
function typed(src: Node, out: Node): Node {
  const t = src.declared ? POLY_RET_TYPES[src.ty.k] : undefined;
  return t ? { $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: { k: "any" } }, out], ty: out.ty } : out;
}

// A match on a number: the rows in order as a chain of tests. A masked row whose arm is the last row's
// leaves (lits_spare), and the literals 0 to n-1 with constant arms are read from a table (lits_table).
// An arm's body in a scope of its own: each field the body reads is bound first, under the name the source gives it.
// A cheap field is bound where the arm begins, even when only one inner arm reads it. A late field
// (half of an Array is a copy, a String's tail a slice) is bound in the inner arm that needs it.
// self: the matched value under its own name, and the variable that holds it.
function arm(sc: MScope, body: Node, fields: readonly Var[], given: readonly Node[], env: Env, self: readonly [Var, Var] | null, late: readonly boolean[] = []): Node {
  const e = env.sub();
  if (self) e.set(self[0], self[1]);
  return scoped(sc, (inner) => {
    const bind = (f: Var, val: Node | null): void => {
      const name = name_local(inner.names, f.hint || "t");
      if (f.hint === "") C.FL.held.add(name);
      const v = fresh(C.UNIT, name, f.ty);
      if (val) inner.binds.push({ v, val, text: show(val) });
      e.set(f, v);
    };
    for (const { f, val } of env.late.get(body) ?? []) bind(f, val);
    fields.forEach((f, j) => {
      if (!readsVar(body, f)) return bind(f, null);
      let at = body;
      while (late[j] && at.$ === "Match" && !readsVar(at.on, f)) {
        const reading = at.arms.filter((a) => readsVar(a.body, f));
        if (reading.length !== 1) break;
        at = reading[0]!.body;
      }
      if (at === body) bind(f, given[j]!);
      else env.late.set(at, [...(env.late.get(at) ?? []), { f, val: given[j]! }]);
    });
    return expr(inner, body, e);
  });
}

function matchNumber(sc: MScope, n: Extract<Node, { $: "Match" }>, s: Var, env: Env, self: readonly [Var, Var] | null): Node {
  const kind = n.num!;
  const any = { k: "any" } as const;
  const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: any });
  const num = (value: number): Node => ({ $: "Lit", value, ty: any });
  const bits = kind === "F32" ? prim(P.bitsOf, ref(s)) : ref(s);
  const word = (j: number): Node => Array.from({ length: j }).reduce<Node>((w) => prim(P.wordTail, w), prim(P.toWord, bits));
  const rows = n.arms.map((a) => a.pat as Extract<typeof a.pat, { k: "lit" }>);
  const arms = n.arms.map((a, i) => {
    const { value, fields = [] } = rows[i]!;
    const b = rows[i]!.bits!;
    const given = kind === "Nat" ? [prim(P.natSub, ref(s), num(value))] : fields.length === 1 ? [word(b)] : [prim(P.wordHead, word(b)), word(b + 1)];
    return { pat: { k: "lit" as const, value, bits: b }, body: arm(sc, a.body, fields, given, env, self) };
  });
  const text = (i: number): string => (sc.d.loop.length > 0 ? showTail(arms[i]!.body, sc.d.loop.length) : show(arms[i]!.body));
  const bare = (i: number): boolean => (rows[i]!.fields ?? []).length === 0;
  const last = arms.length - 1;
  const spare =
    kind !== "Nat" && bare(last)
      ? lits_spare(rows.map((r) => [null as never, r.bits!, r.value, 0]), (i) => bare(i) && text(i) === text(last))
      : new Set<number>();
  const kept = arms.map((_, i) => i).filter((i) => i !== last && !spare.has(i));
  if (kind === "U32" && sc.d.loop.length === 0 && kept.length >= LITS_TABLE_MIN && bare(last) && kept.every((i) => rows[i]!.bits! >= 32 && bare(i) && lits_const(text(i)))) {
    const at = new Map<number, string>();
    for (const i of kept) if (!at.has(rows[i]!.value)) at.set(rows[i]!.value, text(i));
    const size = Math.max(...at.keys()) + 1;
    if (at.size === size || (lits_const(text(last)) && size <= 2 * at.size)) {
      const vals = Array.from({ length: size }, (_, k) => at.get(k) ?? text(last));
      const table: Node = { $: "Lit", value: lits_table(vals), ty: any };
      return prim(P.if, prim(P.lt, ref(s), num(size)), prim(P.aref, table, ref(s)), arms[last]!.body);
    }
  }
  return { $: "Match", on: bits, arms: arms.filter((_, i) => !spare.has(i)), ty: n.ty };
}

function expr(sc: MScope, n: Node, env: Env): Node {
  const go = (x: Node) => expr(sc, x, env);
  // a scope of its own: what it binds and names is not there for what comes after it
  const own = (x: Node, e: Env = env.sub()) => scoped(sc, (inner) => expr(inner, x, e));
  switch (n.$) {
    case "Var": {
      const to = env.get(n.v) ?? n.v;
      return sc.d.lazy.has(to) ? { $: "Force", v: to, ty: to.ty } : ref(to);
    }
    case "Lit":
    case "Fail":
      return n;
    case "Match": {
      // the matched value: a variable's own, or of a parameter that may hold a thunk, forced into a binding made here
      const on = (n.on as Extract<Node, { $: "Var" }>).v;
      const cur = env.get(on) ?? on;
      const s = sc.d.lazy.has(cur) ? hold(sc, { $: "Force", v: cur, ty: cur.ty }, "t", false, false) : cur;
      const self = n.self ? ([n.self, s] as const) : null;
      if (n.num) return matchNumber(sc, n, s, env, self);
      const struct = (k: string) => !CL_OPTIMIZED[C.FL.book.ctrs[k]!.f];
      for (const a of n.arms) if (a.pat.k === "ctor" && struct(a.pat.ctor)) C.FL.usedCtrs.add(a.pat.ctor);
      const arms = n.arms.map((a) => {
        const pat = a.pat;
        if (pat.k !== "ctor") return { pat, body: arm(sc, a.body, [], [], env, self) };
        const given = pat.fields.map((f, j): Node => ({ $: "Field", ctor: pat.ctor, index: pat.at?.[j] ?? j, of: ref(s), ty: f.ty }));
        const late = pat.fields.map((_, j) => !STRICT_OPS.field(pat.ctor, pat.at?.[j] ?? j));
        return { pat: { k: "ctor" as const, ctor: pat.ctor, fields: [] }, body: arm(sc, a.body, pat.fields, given, env, self, late) };
      });
      return { $: "Match", on: ref(s), arms, ty: n.ty };
    }
    case "Let": {
      const v = hold(sc, go(n.val), n.v.hint, n.val.data === true, true);
      env.set(n.v, v);
      return go(n.body);
    }
    case "Prim": {
      switch (n.op) {
        case P.and:
        case P.or:
          return { ...n, args: [go(n.args[0]!), own(n.args[1]!)] };
        case P.if:
          return typed(n, { ...n, args: [go(n.args[0]!), own(n.args[1]!), own(n.args[2]!)] });
        case P.nil:
        case P.eager:
        case P.store:
        case P.curSlice: // its index may be a call, which stays where it stands among the arguments around
        case P.natAdd:
        case P.f32Bits:
          return { ...n, args: n.args.map(go) };
      }
      // an intrinsic: an argument that is no variable and no constant is bound first
      const xs = n.args.map(go);
      const out: Node = { ...n, args: xs.map((e, i) => (bare(n.args[i]!) ? e : ref(hold(sc, e, "x", n.args[i]!.data === true, false)))) };
      if (n.op === "f32_read") {
        // the number read and whether there was one, as an Option
        C.FL.usedCtrs.add("None");
        C.FL.usedCtrs.add("Some");
        const v = fresh(C.UNIT, name_local(sc.names, "v"), { k: "f32" });
        const ok = fresh(C.UNIT, name_local(sc.names, "ok"), { k: "bool" });
        const some: Node = { $: "Make", ctor: "Some", args: [ref(v)], ty: n.ty };
        const body: Node = { $: "Prim", op: P.if, args: [ref(ok), some, { $: "Make", ctor: "None", args: [], ty: n.ty }], ty: n.ty };
        return { $: "BindValues", vars: [v, ok], val: { $: "Prim", op: P.f32Read, args: out.args, ty: { k: "values", of: [v.ty, ok.ty] } }, body, ty: n.ty };
      }
      return out;
    }
    case "Call": {
      const ext = externFn(n.def);
      if (ext) headExtern(n.def, ext.lazy);
      const lz = ext?.lazy ?? C.LAZY.get(n.def) ?? [];
      const out: Node = { ...n, args: n.args.map((a, i) => (lz[i] ? lazyArg(sc, a, env, ext ? null : n.def, i) : go(a))) };
      // the def's Lisp name is taken here, after its arguments' names, not where the printer comes to it
      return ext ? out : (name_id("$", n.def), typed(n, out));
    }
    case "Jump": {
      const d = sc.d.loop[n.to]!;
      const lz = C.LAZY.get(d) ?? [];
      return { ...n, args: n.args.map((a, i) => (lz[i] ? lazyArg(sc, a, env, d, i, d === sc.d.self ? sc.d.over[i] : undefined) : go(a))) };
    }
    case "Lam": {
      const v = fresh(C.UNIT, name_local(sc.names, "x"), n.params[0]!.ty);
      const e = env.sub();
      e.set(n.params[0]!, v);
      return { ...n, params: [v], body: own(n.body, e) };
    }
    case "Apply":
      return { ...n, f: go(n.f), args: n.args.map(go) };
    case "Make": {
      const out: Node = { ...n, args: n.args.map(go) };
      if (!CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f]) C.FL.usedCtrs.add(n.ctor);
      return out;
    }
    case "Values":
      return { ...n, vals: n.vals.map(go) };
    case "BindValues": {
      const val = go(n.val);
      const e = env.sub();
      const vars = n.vars.map((v) => {
        const name = name_local(sc.names, v.hint || "t");
        if (v.hint === "") C.FL.held.add(name);
        const w = fresh(C.UNIT, name, v.ty);
        e.set(v, w);
        return w;
      });
      return { ...n, vars, val, body: own(n.body, e) };
    }
    default:
      return unsupported(`${n.$} in the machine lowering`);
  }
}
