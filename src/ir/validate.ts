// ---- IR: The Validator ----
// What must hold of a unit after every pass. docs/ir-rfc.md, section 3.4. It knows the unit's
// phase; a def of a machine-phase unit that keeps its value-phase body has that checked as one.
// It checks value counts and known types. A Fill writes a non-lazy parameter at an end;
// its reads can only take it apart, return or hand it on, or target a Fill, never in a closure.
// Linear use in general is lowering's dup_check's job on the Bend terms.
import { children, MACHINE_ONLY, reads, varShow } from "./node.ts";
import { tyFits, tyShow } from "./types.ts";
import type { Ty } from "./types.ts";
import type { Frames, Node, Param, Unit, Var } from "./node.ts";

interface Ctx {
  scope: Set<Var>;
  lazy: Set<Var>; // the parameters in scope whose mode is lazy
  loop: Param[][] | null; // the parameters of each arm of the loop a Jump here would go round
  tail: boolean; // the node's value is the value of the def, of the function value or of the loop's round
  want: number | null; // how many values are expected here; null: one, as a single value
  frames?: Frames | null; // the frames of the loop a Jump here would go round
  buffer?: boolean; // that loop has a buffer
  closure?: "Lam" | "Thunk"; // the innermost closure containing this node
  fill?: { targets: ReadonlySet<Var>; err: Err; late?: true }; // only for the machine-phase def body; late: something of the def runs after what is a last step here
}
type Bind = (v: Var, cx: Ctx) => void;
type Err = (what: string) => void;

/** Every rule the unit breaks, one line each: "<def>: <what>". Empty when it is well formed. */
export function validate(u: Unit): string[] {
  const errs: string[] = [];
  const bound = new Map<Var, string>(); // each variable and the def that binds it
  const ids = new Map<number, Var>();
  for (const d of u.defs.values()) {
    const err: Err = (what) => errs.push(`${d.id}: ${what}`);
    if (!u.modules.has(d.module)) err(`its module ${d.module} is not in the unit`);
    for (const k of d.loop) if (!u.defs.has(k)) err(`its loop names ${k}, which is not in the unit`);
    if (d.loop.length > 0 && !d.loop.includes(d.id)) err("its loop does not name it");
    const bind: Bind = (v, cx) => {
      const at = bound.get(v);
      if (at !== undefined) err(`${varShow(v)} is bound twice${at === d.id ? "" : `, also in ${at}`}`);
      else {
        const other = ids.get(v.id);
        if (other) err(`${varShow(v)} has the id of ${varShow(other)}`);
        ids.set(v.id, v);
      }
      if (v.ty.k === "values") err(`${varShow(v)} holds several values`);
      bound.set(v, d.id);
      cx.scope.add(v);
    };
    // in the value phase a def of a loop ends in a Jump to a def of that loop; in the machine phase its body is the Loop
    const group = (): Param[][] | null => (d.loop.length > 0 ? d.loop.map((k) => u.defs.get(k)?.params ?? []) : null);
    const cx: Ctx = { scope: new Set(), lazy: new Set(), loop: u.phase === "values" ? group() : null, tail: true, want: d.ret.k === "values" ? d.ret.of.length : null };
    for (const p of d.params) {
      bind(p.v, cx);
      if (p.mode === "lazy") cx.lazy.add(p.v);
    }
    // a Jump gives what the def it goes to gives: the defs of a loop give as many values each
    const count = (t: Ty): number => (t.k === "values" ? t.of.length : 1);
    for (const k of d.loop) {
      const o = u.defs.get(k);
      if (o && count(o.ret) !== count(d.ret)) err(`it gives ${count(d.ret)} value(s) and ${k}, of its loop, ${count(o.ret)}`);
    }
    if (d.values) {
      if (u.phase === "values") err("it keeps a value-phase body beside its body, which is one");
      check({ ...u, phase: "values" }, d.values, { scope: new Set(cx.scope), lazy: new Set(), loop: group(), tail: true, want: cx.want }, bind, (what) => err(`in the value phase: ${what}`));
    }
    if (d.body) {
      if (u.phase === "machine") {
        const filled = new Set<Var>();
        const collect = (n: Node) => {
          if (n.$ === "Fill" && n.into.$ === "Var") filled.add(n.into.v);
          children(n).forEach(collect);
        };
        collect(d.body);
        if (filled.size) {
          cx.fill = { targets: filled, err };
          for (const v of filled) {
            const p = d.params.find((p) => p.v === v);
            if (!p || p.mode === "lazy") err(`a Fill target ${varShow(v)} is not a non-lazy parameter`);
          }
        }
      }
      check(u, d.body, cx, bind, err);
    }
  }
  return errs;
}

const index = (i: number, n: number): boolean => Number.isInteger(i) && i >= 0 && i < n;

function checkFilledRead(v: Var, cx: Ctx, allowed: boolean): void {
  if (!cx.fill?.targets.has(v)) return;
  if (!allowed) cx.fill.err(`an unsupported read of Fill target ${varShow(v)}`);
  if (cx.closure) cx.fill.err(`a read of Fill target ${varShow(v)} inside a ${cx.closure}`);
}

function check(u: Unit, n: Node, cx: Ctx, bind: Bind, err: Err, allowedRead = false): void {
  // A part gives one value and is not its parent's last step. The operand permission
  // applies only to a read by the operand itself, not to reads deeper in its tree.
  const operand = (x: Node, allowed: boolean) => check(u, x, { ...cx, tail: false, want: null }, bind, err, allowed);
  const go = (x: Node) => operand(x, false);
  const read = cx.fill && reads(n);
  // an end of the def: the last step, with nothing of the def after it
  const end = cx.tail && !cx.fill?.late;
  if (read) checkFilledRead(read, cx, allowedRead || (n.$ === "Var" && end));
  const inner = (): Ctx => ({ ...cx, scope: new Set(cx.scope), lazy: new Set(cx.lazy) });
  const thunk = (body: Node, b = bind, e = err) =>
    check(u, body, { ...inner(), loop: null, tail: false, want: null, closure: "Thunk" }, b, e);
  const seen = (v: Var) => {
    if (!cx.scope.has(v)) err(`${varShow(v)} is read outside its scope`);
  };
  // The node gives its own value (it does not hand on that of a part): the count must be the one expected.
  const gives = (may: boolean) => {
    if (n.ty.k !== "values") {
      if (cx.want !== null) err(`${n.$} gives one value where ${cx.want} are expected`);
    } else if (!may) err(`${n.$} has several values`);
    else if (cx.want === null) err(`${n.$} gives several values where one is expected`);
    else if (n.ty.of.length !== cx.want) err(`${n.$} gives ${n.ty.of.length} values where ${cx.want} are expected`);
  };
  // The arguments of a call or of a jump, or a loop's first values: a Thunk only where the parameter is lazy, a Pass there
  // or, of a variable that holds no thunk, where the parameter is lazy to its body and no call passes a thunk (value).
  // ps: the parameters; null: `what` has none that is lazy; undefined: not known, an error said why.
  const args = (xs: Node[], ps: Param[] | null | undefined, what: string) => {
    if (ps && xs.length !== ps.length) err(`${what} has ${xs.length} arguments for ${ps.length} parameters`);
    xs.forEach((a, i) => {
      const allowed = n.$ === "Call" && end;
      if (a.$ !== "Thunk" && a.$ !== "Pass") return operand(a, allowed);
      if (u.phase === "values") return err(`${a.$} in the value phase`);
      if (a.ty.k === "values") err(`${a.$} has several values`);
      if (ps === null) err(`a ${a.$} is an argument of ${what}, which has no lazy parameter`);
      else if (ps && ps[i] && (ps[i]!.mode === "strict" || (ps[i]!.mode === "value" && a.$ === "Thunk"))) err(`${what} passes a ${a.$} to parameter ${i + 1}, which is not lazy`);
      else if (ps && ps[i] && ps[i]!.mode === "value" && a.$ === "Pass" && cx.lazy.has(a.v)) err(`${what} passes ${varShow(a.v)}, which may hold a thunk, to parameter ${i + 1}, which holds none`);
      if (a.$ === "Pass") {
        seen(a.v);
        checkFilledRead(a.v, cx, allowed);
        return;
      }
      thunk(a.body);
      if (!a.round) return;
      // a thunk of a round: at a Jump, and each variable it follows or tests is one that may hold a thunk
      if (n.$ !== "Jump") err(`a Thunk of a round is an argument of ${what}, which is no round of a loop`);
      for (const p of [...a.round.after, ...(a.round.now?.unless ?? [])]) {
        seen(p.v);
        if (!cx.lazy.has(p.v)) err(`a Thunk at ${varShow(p.v)}, which holds no thunk`);
      }
      if (a.round.now) operand(a.round.now.val, false);
    });
  };
  if (u.phase === "values" && MACHINE_ONLY.has(n.$)) return err(`${n.$} in the value phase`);
  switch (n.$) {
    case "Var":
      gives(false);
      seen(n.v);
      if (!tyFits(n.ty, n.v.ty)) err(`${varShow(n.v)} is read as ${tyShow(n.ty)}`);
      if (cx.lazy.has(n.v) && u.phase === "machine") err(`${varShow(n.v)} is lazy and is read without a Force`);
      return;
    case "Lit":
      return gives(false);
    case "Fail":
      return; // it gives nothing, so it stands where any count is expected
    case "Prim":
      // a choice of several values: each end gives them
      if (n.op === ":if" && n.args.length === 3 && n.ty.k === "values") {
        if (cx.want !== n.ty.of.length) err(`${n.$} gives ${n.ty.of.length} values where ${cx.want ?? "one"} ${cx.want === null ? "is" : "are"} expected`);
        go(n.args[0]!);
        for (const end of n.args.slice(1)) check(u, end, cx, bind, err);
        return;
      }
      // a choice: each end stands where the choice does, and may be a Jump; so the end under a type
      if ((n.op === ":if" && n.args.length === 3) || (n.op === ":the" && n.args.length === 2)) {
        go(n.args[0]!);
        for (const end of n.args.slice(1)) check(u, end, cx, bind, err);
        return;
      }
      gives(true);
      return args(n.args, null, `the operation ${n.op}`);
    case "Call": {
      gives(true);
      const callee = u.defs.get(n.def);
      if (!callee) err(`a call of ${n.def}, which is not in the unit`);
      else {
        const [has, says] = [callee.ret, n.ty].map((t) => (t.k === "values" ? t.of.length : null));
        if (has === null && !tyFits(n.ty, callee.ret)) err(`a call of ${n.def} is typed ${tyShow(n.ty)}, and the def returns ${tyShow(callee.ret)}`);
        n.args.forEach((x, i) => {
          const p = callee.params[i];
          if (p && x.ty.k !== "values" && !tyFits(x.ty, p.v.ty)) err(`a call of ${n.def} passes ${tyShow(x.ty)} to parameter ${i + 1}, which is ${tyShow(p.v.ty)}`);
        });
        if (has !== says) err(`a call of ${n.def} is typed as ${says ?? "one value"}${says === null ? "" : " values"}, and the def returns ${has ?? "one"}`);
      }
      return args(n.args, callee?.params, `a call of ${n.def}`);
    }
    case "Apply":
      gives(false);
      go(n.f);
      return args(n.args, null, "a call of a function value");
    case "Make":
    case "Fill": {
      gives(false);
      const c = u.ctors.get(n.ctor);
      if (!c) err(`${n.$} of ${n.ctor}, which is not in the unit`);
      else if (c.fields.length !== n.args.length) err(`${n.$} of ${n.ctor} has ${n.args.length} fields for ${c.fields.length}`);
      else n.args.forEach((x, i) => !tyFits(x.ty, c.fields[i]!.ty) && err(`${n.$} of ${n.ctor} has ${tyShow(x.ty)} for field ${i + 1}, which is ${tyShow(c.fields[i]!.ty)}`));
      if (n.$ === "Fill") {
        if (n.into.$ !== "Var") err("a Fill whose target is not a Var");
        else {
          if (c && n.into.ty.k === "adt" && n.into.ty.id !== c.type) err(`a Fill of ${n.ctor} into ${tyShow(n.into.ty)}, not ${c.type}`);
          if (cx.fill && !end) cx.fill.err(`a Fill into ${varShow(n.into.v)} that is not an end`);
        }
        if (c && u.types.get(c.type)?.kind !== "type") err(`a Fill of ${n.ctor} whose type ${c.type} is not linear`);
        if (cx.closure) err(`a Fill inside a ${cx.closure}`);
        if (n.same && n.same.length !== n.args.length) err(`a Fill with ${n.same.length} same flags for ${n.args.length} fields`);
        operand(n.into, n.into.$ === "Var");
      }
      return args(n.args, null, `${n.$} of ${n.ctor}`);
    }
    case "Field": {
      gives(false);
      const c = u.ctors.get(n.ctor);
      if (!c) err(`a field of ${n.ctor}, which is not in the unit`);
      else if (!index(n.index, c.fields.length)) err(`field ${n.index} of ${n.ctor}, which has ${c.fields.length}`);
      return operand(n.of, true);
    }
    case "Lam": {
      gives(false);
      const cx2: Ctx = { ...inner(), loop: null, tail: true, want: null, closure: "Lam" };
      for (const p of n.params) bind(p, cx2);
      return check(u, n.body, cx2, bind, err);
    }
    case "Thunk":
      // A misplaced thunk still contains reads, though its body is not checked for shape.
      if (cx.fill) thunk(n.body, () => {}, () => {});
      return err("a Thunk that is not an argument of a call");
    case "Pass":
      // one that is an argument was taken by args()
      return err(`a ${n.$} that is not an argument of a call`);
    case "Force":
      gives(false);
      seen(n.v);
      if (!cx.lazy.has(n.v)) err(`Force of ${varShow(n.v)}, which is not a lazy parameter`);
      return;
    case "Values":
      if (n.ty.k !== "values" || n.ty.of.length !== n.vals.length) err(`Values of ${n.vals.length} is typed as ${n.ty.k === "values" ? n.ty.of.length + " values" : "one value"}`);
      else gives(true);
      return n.vals.forEach(go);
    // The four below hand on the value of their last part, which sees the same expectation.
    case "Let": {
      go(n.val);
      if (n.val.ty.k !== "values" && !tyFits(n.val.ty, n.v.ty)) err(`${varShow(n.v)} is bound to a value typed ${tyShow(n.val.ty)}`);
      const cx2 = inner();
      bind(n.v, cx2);
      return check(u, n.body, cx2, bind, err);
    }
    case "BindValues": {
      check(u, n.val, { ...cx, tail: false, want: n.vars.length }, bind, err);
      const cx2 = inner();
      for (const v of n.vars) bind(v, cx2);
      return check(u, n.body, cx2, bind, err);
    }
    case "Match": {
      operand(n.on, true);
      if (n.self && u.phase === "machine") err("a Match names the matched value in the machine phase");
      let first = true;
      for (const a of n.arms) {
        const cx2 = inner();
        // the matched value under its own name is in scope of every arm, and bound once
        if (n.self && first) bind(n.self, cx2);
        else if (n.self) cx2.scope.add(n.self);
        first = false;
        if (a.pat.k === "ctor") {
          const c = u.ctors.get(a.pat.ctor);
          if (!c) err(`an arm for ${a.pat.ctor}, which is not in the unit`);
          else if (u.phase === "values") {
            const at = a.pat.at ?? a.pat.fields.map((_, i) => i);
            if (at.length !== a.pat.fields.length || at.some((i, j) => !index(i, c.fields.length) || at.indexOf(i) !== j)) err(`an arm for ${a.pat.ctor}, which has ${c.fields.length} fields, binds ${a.pat.fields.length} at ${at.join(" ")}`);
          }
          if (u.phase === "machine" && a.pat.fields.length > 0) err(`an arm for ${a.pat.ctor} binds fields in the machine phase`);
          for (const f of a.pat.fields) bind(f, cx2);
        } else if (a.pat.k === "lit" && a.pat.fields) {
          // a row of a match on a number binds what the number is made of: a Nat's predecessor, a word's bits
          if (u.phase === "machine" && a.pat.fields.length > 0) err(`an arm for ${a.pat.value} binds fields in the machine phase`);
          for (const f of a.pat.fields) bind(f, cx2);
        }
        check(u, a.body, cx2, bind, err);
      }
      return;
    }
    case "Loop": {
      const first = index(n.entry, n.arms.length) ? n.arms[n.entry]! : null;
      if (!first) err(`a Loop that starts at arm ${n.entry} of ${n.arms.length}`);
      args(n.inits, first?.params, "a Loop's start");
      for (const a of n.arms) {
        // an arm sees its own parameters, not another arm's
        // a round's last step is the def's only when the Loop is, and nothing (a frame's hole, the buffer's end) comes after the rounds
        const late = cx.fill && (!cx.tail || n.frames || n.buffer) ? { ...cx.fill, late: true as const } : cx.fill;
        const cx2: Ctx = { ...inner(), loop: n.arms.map((x) => x.params), tail: true, frames: n.frames ?? null, buffer: n.buffer === true, ...(late ? { fill: late } : {}) };
        for (const p of a.params) {
          bind(p.v, cx2);
          if (p.mode === "lazy") cx2.lazy.add(p.v);
        }
        check(u, a.body, cx2, bind, err);
      }
      if (n.own && (n.arms.length !== 1 || n.frames || n.buffer || n.own > (first?.params.length ?? 0))) err(`a Loop with ${n.own} slots of its own that has several arms, frames, a buffer or fewer parameters`);
      if (n.buffer && n.ty.k === "values") err("a Loop with a buffer that gives several values");
      if (n.frames && (n.ty.k === "values" ? n.frames.rs?.length !== n.ty.of.length : n.frames.rs !== undefined)) err("a Loop with frames whose result variables are not as many as the values it gives");
      if (n.buffer && (n.frames || n.arms.length !== 1)) err(n.frames ? "a Loop with a buffer and frames" : `a Loop with a buffer and ${n.arms.length} arms`);
      if (n.frames) {
        if (n.arms.length !== 1) err(`a Loop with frames and ${n.arms.length} arms`);
        const lazy = new Set(n.arms.flatMap((a) => a.params.filter((p) => p.mode === "lazy").map((p) => p.v)));
        if (n.frames.sites.length === 0) err("a Loop with frames and no site");
        const base: Ctx = { scope: new Set(), lazy: new Set(), loop: null, tail: false, want: n.frames.rs ? n.frames.rs.length : null, frames: null, closure: cx.closure, fill: cx.fill };
        bind(n.frames.r, base);
        for (const v of n.frames.rs ?? []) bind(v, base);
        for (const s of n.frames.sites) {
          // a hole is evaluated after the round that made its frame, and outside the arm: it reads r and what the
          // frame saved, and nothing else, not even what is in scope where the Loop is
          const cx3: Ctx = { ...base, scope: new Set([...base.scope, ...s.saved]), lazy: new Set(s.saved.filter((v) => lazy.has(v))) };
          check(u, s.hole, cx3, bind, err);
        }
      }
      return;
    }
    case "Jump": {
      const to = cx.loop && index(n.to, cx.loop.length) ? cx.loop[n.to]! : null;
      if (!cx.loop) err(u.phase === "values" ? "a Jump in a def that is in no loop, or in a function value" : "a Jump outside a Loop");
      else {
        if (!cx.tail) err("a Jump that is not the last thing its Loop's round does");
        if (!to) err(`a Jump to arm ${n.to} of a Loop with ${cx.loop.length}`);
      }
      if (n.pieces) {
        if (!cx.buffer) err("a Jump that writes pieces in a Loop without a buffer");
        for (const p of n.pieces) go(p.e);
      }
      if (n.frame !== undefined) {
        const site = cx.frames && index(n.frame, cx.frames.sites.length) ? cx.frames.sites[n.frame]! : null;
        if (!site) err(`a Jump that leaves frame ${n.frame} in a Loop with ${cx.frames ? cx.frames.sites.length : "no frames"}`);
        for (const v of site?.saved ?? []) {
          if (!cx.scope.has(v)) err(`a Jump that saves ${varShow(v)}, which is not in scope there`);
          checkFilledRead(v, cx, false);
        }
      }
      return args(n.args, to ?? undefined, `a Jump to arm ${n.to}`);
    }
  }
}
