// ---- IR: The Validator ----
// What must hold of a unit after every pass. docs/ir-rfc.md, section 3.4. It knows the unit's
// phase. It does not check that a linear value is used once: lowering's dup_check does that on
// the Bend terms.
import { MACHINE_ONLY, varShow } from "./node.ts";
import type { Def, Node, Param, Unit, Var } from "./node.ts";

interface Ctx {
  scope: Set<Var>;
  lazy: Set<Var>; // the parameters in scope whose mode is lazy
  loop: { params: Param[]; arms: number } | null; // the loop a Jump here would go round
  tail: boolean; // the node's value is the value of the def or of the loop's round
  mv: boolean; // several values are expected here
}

/** Every rule the unit breaks, one line each: "<def>: <what>". Empty when it is well formed. */
export function validate(u: Unit): string[] {
  const errs: string[] = [];
  const bound = new Map<Var, string>(); // each variable and the def that binds it
  for (const d of u.defs.values()) {
    const err = (what: string) => errs.push(`${d.id}: ${what}`);
    if (!u.modules.has(d.module)) err(`its module ${d.module} is not in the unit`);
    for (const k of d.loop) if (!u.defs.has(k)) err(`its loop names ${k}, which is not in the unit`);
    if (d.loop.length > 0 && !d.loop.includes(d.id)) err("its loop does not name it");
    const bind = (v: Var, cx: Ctx) => {
      const at = bound.get(v);
      if (at !== undefined) err(`${varShow(v)} is bound twice${at === d.id ? "" : `, also in ${at}`}`);
      bound.set(v, d.id);
      cx.scope.add(v);
    };
    const cx: Ctx = { scope: new Set(), lazy: new Set(), loop: null, tail: true, mv: d.ret.k === "values" };
    for (const p of d.params) {
      bind(p.v, cx);
      if (p.mode === "lazy") cx.lazy.add(p.v);
    }
    if (d.ret.k === "values" && u.phase === "values") err("it returns several values in the value phase");
    if (d.body) check(u, d, d.body, cx, bind, err);
  }
  return errs;
}

function check(u: Unit, d: Def, n: Node, cx: Ctx, bind: (v: Var, cx: Ctx) => void, err: (what: string) => void): void {
  const go = (x: Node, over: Partial<Ctx> = {}) => check(u, d, x, { ...cx, tail: false, mv: false, ...over }, bind, err);
  const inner = (): Ctx => ({ ...cx, scope: new Set(cx.scope), lazy: new Set(cx.lazy) });
  const seen = (v: Var) => {
    if (!cx.scope.has(v)) err(`${varShow(v)} is read outside its scope`);
  };
  // the arguments of a call of a def or of a jump: a Thunk or a Pass only where the parameter is lazy
  const args = (xs: Node[], ps: Param[] | null, what: string) => {
    if (ps && xs.length !== ps.length) err(`${what} has ${xs.length} arguments for ${ps.length} parameters`);
    xs.forEach((a, i) => {
      if (a.$ === "Thunk" || a.$ === "Pass") {
        if (ps && ps[i] && ps[i]!.mode !== "lazy") err(`${what} passes a ${a.$} to parameter ${i + 1}, which is not lazy`);
        if (!ps) err(`a ${a.$} is an argument of ${what}, which has no lazy parameter`);
        if (a.$ === "Pass") seen(a.v);
        else check(u, d, a.body, { ...inner(), loop: null, tail: false, mv: false }, bind, err);
      } else go(a);
    });
  };
  if (u.phase === "values" && MACHINE_ONLY.has(n.$)) {
    err(`${n.$} in the value phase`);
    return;
  }
  if (n.ty.k === "values" && n.$ !== "Values" && n.$ !== "Call" && n.$ !== "Let" && n.$ !== "Match" && n.$ !== "Loop" && n.$ !== "Jump" && n.$ !== "BindValues" && n.$ !== "Fail") {
    err(`${n.$} has several values`);
  }
  if (n.ty.k === "values" && !cx.mv && n.$ !== "Jump") err(`${n.$} gives several values where one is expected`);
  switch (n.$) {
    case "Var":
      seen(n.v);
      if (cx.lazy.has(n.v) && u.phase === "machine") err(`${varShow(n.v)} is lazy and is read without a Force`);
      return;
    case "Lit":
    case "Fail":
      return;
    case "Prim":
      return args(n.args, null, `the operation ${n.op}`);
    case "Call": {
      const callee = u.defs.get(n.def);
      if (!callee) err(`a call of ${n.def}, which is not in the unit`);
      return args(n.args, callee?.params ?? null, `a call of ${n.def}`);
    }
    case "Apply":
      go(n.f);
      return args(n.args, null, "a call of a function value");
    case "Make":
    case "Fill": {
      const c = u.ctors.get(n.ctor);
      if (!c) err(`${n.$} of ${n.ctor}, which is not in the unit`);
      else if (c.fields.length !== n.args.length) err(`${n.$} of ${n.ctor} has ${n.args.length} fields for ${c.fields.length}`);
      if (n.$ === "Fill") go(n.into);
      return args(n.args, null, `${n.$} of ${n.ctor}`);
    }
    case "Field": {
      const c = u.ctors.get(n.ctor);
      if (!c) err(`a field of ${n.ctor}, which is not in the unit`);
      else if (n.index < 0 || n.index >= c.fields.length) err(`field ${n.index} of ${n.ctor}, which has ${c.fields.length}`);
      return go(n.of);
    }
    case "Lam": {
      const cx2 = { ...inner(), loop: null, tail: true, mv: false };
      for (const p of n.params) bind(p, cx2);
      return check(u, d, n.body, cx2, bind, err);
    }
    case "Thunk":
    case "Pass":
      // one that is an argument of a call was taken by args()
      err(`a ${n.$} that is not an argument of a call`);
      return;
    case "Force":
      seen(n.v);
      if (!cx.lazy.has(n.v)) err(`Force of ${varShow(n.v)}, which is not a lazy parameter`);
      return;
    case "Let": {
      go(n.val);
      const cx2 = inner();
      bind(n.v, cx2);
      return check(u, d, n.body, cx2, bind, err);
    }
    case "BindValues": {
      go(n.val, { mv: true });
      if (n.val.ty.k !== "values") err("BindValues of a node that gives one value");
      else if (n.val.ty.of.length !== n.vars.length) err(`BindValues of ${n.val.ty.of.length} values to ${n.vars.length} variables`);
      const cx2 = inner();
      for (const v of n.vars) bind(v, cx2);
      return check(u, d, n.body, cx2, bind, err);
    }
    case "Match": {
      go(n.on);
      for (const a of n.arms) {
        const cx2 = inner();
        if (a.pat.k === "ctor") {
          const c = u.ctors.get(a.pat.ctor);
          if (!c) err(`an arm for ${a.pat.ctor}, which is not in the unit`);
          else if (u.phase === "values" && c.fields.length !== a.pat.fields.length) err(`an arm for ${a.pat.ctor} binds ${a.pat.fields.length} fields of ${c.fields.length}`);
          if (u.phase === "machine" && a.pat.fields.length > 0) err(`an arm for ${a.pat.ctor} binds fields in the machine phase`);
          for (const f of a.pat.fields) bind(f, cx2);
        }
        check(u, d, a.body, cx2, bind, err);
      }
      return;
    }
    case "Loop": {
      if (n.inits.length !== n.params.length) err(`a Loop with ${n.inits.length} first values for ${n.params.length} parameters`);
      args(n.inits, n.inits.length === n.params.length ? n.params : null, "a Loop");
      const cx2 = { ...inner(), loop: { params: n.params, arms: n.arms.length }, tail: true };
      for (const p of n.params) {
        bind(p.v, cx2);
        if (p.mode === "lazy") cx2.lazy.add(p.v);
      }
      for (const a of n.arms) check(u, d, a, cx2, bind, err);
      return;
    }
    case "Jump":
      if (!cx.loop) err("a Jump outside a Loop");
      else {
        if (!cx.tail) err("a Jump that is not the last thing its Loop's round does");
        if (n.to < 0 || n.to >= cx.loop.arms) err(`a Jump to arm ${n.to} of a Loop with ${cx.loop.arms}`);
      }
      return args(n.args, cx.loop?.params ?? null, "a Jump");
    case "Values":
      return n.vals.forEach((x) => go(x));
  }
}
