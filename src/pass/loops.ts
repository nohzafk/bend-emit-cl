// ---- Recursion to a Loop ----
// A def that calls itself and then goes on with the answer, `x <> f(rest)`, takes one frame of the control stack
// for each call, and a thread's stack is a few megabytes. This pass makes such a def a loop. It runs on the machine
// phase, where what is evaluated is settled: after it, only the printer reads the loop.
//
// Each value the def can end in (through a Let, the arms of a Match, the two ends of a Bool.pick) is a site. A site
// E that holds a call of the def on a path that is always evaluated when E is (through the arguments of a call of a
// def of this unit, of a constructor, of cons and of the arithmetic sx_call_head names, and through what a
// Bool.pick, an and or an or tests first; not under a function value or what such a test chooses) is
// that call in a hole, E[r]:
//   the hole is r itself     the call is the round's last step: a Jump.
//   anything else            a Jump with a frame: the frame saves the variables the hole reads, and the hole is
//                            evaluated with them when the round the Jump starts has given r (Frames, ir/node.ts).
// A Let on the way to those values whose value is such an E is the same with the rest of the round for a hole:
// `b = f(right)` and then a match on b that ends in `f(left)` on one arm. The frame saves what the rest reads,
// and the rest ends as a round does, in a value that is the new r or in a Jump (a site with `ends`).
// It is sound because the code is pure: the other parts of E are evaluated after the call and not before it, which
// only a failure or a round that does not end could tell apart. A variable is bound once in each round, and a frame
// holds the values of that round, so a hole reads what E read.
//
// A call of itself that is not on such a path stays a call. A def of a loop that runs several defs is left as it is.
//
// A loop of one value whose every frame's hole is a list cell in front of r, `x <> f(t)` with x free of calls of
// the def, keeps no frames: it builds the list from its first cell (Loop.cells, ir/node.ts). Each such Jump makes
// its cell, with x, in the round and links it behind the last cell, and the round it starts fills that cell's tail.
// x is then evaluated in the round, before the Jump's arguments, as it is written, and not after the call.
//
// Before that, the def is tried as a loop over a buffer, which is cheaper than frames: a def whose every end is
// either a value without a call of the def, or characters and strings in front of its call of itself,
// `SCon{c, f(t)}` or `"&amp;" ++ f(t)`. Such an end is a Jump with pieces (Piece, ir/node.ts): the pieces are
// written forward into the loop's buffer, and the end without a call ends the string. The call may also be bound
// by a Let earlier on the path, `+r = f(t)`, and read at the ends behind more pieces: the Let becomes nothing, or
// temporaries for the parts it evaluated there, so each is evaluated where and as often as it was, and r must be
// what every end below it ends in. A def whose call is read anywhere else is no buffer loop.
import { formOf } from "../codegen/form.ts";
import { name_id } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { children, clone, freeVars, fresh, ref, subst, uses, withChildren } from "../ir/node.ts";
import { binds } from "../ir/node.ts";
import type { Def, Frames, LoopArm, Node, Piece, Unit, Var } from "../ir/node.ts";
import { BSTR, IDX } from "../ir/types.ts";
import { headOf, readTy, unitCheck } from "../lower/heads.ts";
import { P, bare } from "../lower/to-values.ts";
import { sx_call_head } from "../opt/frames.ts";
import { report, reportDefSyms, reportLocal, reportParam } from "../report.ts";

type Loop = Extract<Node, { $: "Loop" }>;
type Call = Extract<Node, { $: "Call" }>;

/** How many calls of the def the tree holds. */
export const selfCalls = (n: Node, id: string): number => (n.$ === "Call" && n.def === id ? 1 : 0) + children(n).reduce((k, c) => k + selfCalls(c, id), 0);

/** What the pass asks of a node beside its shape; FORMS answers from the form the printer writes. */
export interface Ops {
  all: (n: Node) => boolean; // evaluatesAll
  piece: (n: Node) => boolean | null; // a character (true) or a string (false) put in front of the node's second part; else null
  cell: (n: Node) => boolean; // a list cell of the node's two parts: a CL cons
  name: (v: Var) => string; // a variable as a report names it
  held: (v: Var) => boolean; // the lowering bound it itself: the source has no name for it
}

export interface Looped {
  kind: "buffer" | "frames" | "cells";
  loop: Loop;
  jumps: number; // the calls of itself that became a Jump, with a frame or without
  calls: number; // those a round still makes as calls
  was: boolean; // the def's body was a loop before
}

/** A call, a make or an operation whose every part is evaluated, once, whenever it is: its form is such a head over its parts' forms.
 *  The range check of a Nat result, around such a form, takes that one value and evaluates nothing else. */
export function evaluatesAll(n: Node): boolean {
  const whole = formOf(n);
  const f = typeof whole !== "string" && whole.length === 2 && whole[0] === "nat-chk" ? whole[1]! : whole;
  const kids = children(n);
  return typeof f !== "string" && sx_call_head(f[0]!) && f.length - 1 === kids.length && kids.every((k, i) => f[i + 1] === formOf(k));
}

export const FORMS: Ops = {
  all: evaluatesAll,
  piece: (n) => {
    if (n.$ !== "Make" && n.$ !== "Prim") return null;
    const f = formOf(n);
    const kids = children(n);
    if (typeof f === "string" || f.length !== 3 || kids.length !== 2 || (f[0] !== "bstr-con" && f[0] !== "bstr-append") || f[1] !== formOf(kids[0]!) || f[2] !== formOf(kids[1]!)) return null;
    return f[0] === "bstr-con";
  },
  cell: (n) => {
    if (n.$ !== "Make") return false;
    const f = formOf(n);
    const kids = children(n);
    return typeof f !== "string" && f.length === 3 && kids.length === 2 && f[0] === "cons" && f[1] === formOf(kids[0]!) && f[2] === formOf(kids[1]!);
  },
  name: (v) => (C.FL.held.has(v.hint) ? "a value it computes on the way" : reportLocal(v.hint)),
  held: (v) => C.FL.held.has(v.hint),
};

const unthe = (n: Node): Node => (n.$ === "Prim" && n.op === P.the ? unthe(n.args[1]!) : n);
const branches = (n: Node): boolean => n.$ === "Let" || n.$ === "Match" || (n.$ === "Prim" && n.op === P.if);
const pick = (n: Extract<Node, { $: "Prim" }>, yes: Node, no: Node): Node => ({ $: "Match", on: n.args[0]!, arms: [{ pat: { k: "ctor", ctor: "True", fields: [] }, body: yes }, { pat: { k: "default" }, body: no }], ty: n.ty });

class Bail {
  constructor(readonly why: string) {}
}

// The arm's body as a round of a loop over a buffer; a string: why it is none; null: it puts nothing in front of anything.
function buffered(u: Unit, d: Def, body: Node, ops: Ops): { body: Node; steps: number } | string | null {
  const any = (n: Node, f: (n: Node) => boolean): boolean => f(n) || children(n).some((c) => any(c, f));
  if (!any(body, (n) => ops.piece(n) !== null)) return null;
  const holeVars = new Set<Var>();
  const mentions = (n: Node): boolean => selfCalls(n, d.id) > 0 || [...holeVars].some((v) => uses(n, v) > 0);
  type Hole = { pieces: Piece[]; args: Node[] };
  type Env = { pending: Var | null; hole: Hole | null };
  const bail = (why: string): never => {
    throw new Bail(why);
  };
  const READ = "the result of its call of itself is read other than at the end of a value it returns";
  const unread = (v: Var): string => `on some path a value it returns does not end in ${ops.name(v)}, the call of itself bound to it`;
  // e as pieces in front of a call of the def (args) or of the pending variable (args null)
  // binds: what is bound around the call, outermost first; it is bound around the Jump
  type Bind = (rest: Node) => Node;
  const step = (e0: Node, env: Env): { pieces: Piece[]; args: Node[] | null; binds: Bind[] } | null => {
    const e = unthe(e0);
    if (e.$ === "Var") return e.v === env.pending ? { pieces: [], args: null, binds: [] } : null;
    if (e.$ === "Call" && e.def === d.id) return e.args.some(mentions) ? null : { pieces: [], args: e.args, binds: [] };
    if ((e.$ === "BindValues" || e.$ === "Let") && !mentions(e.val)) {
      const s = step(e.body, env);
      return s && { ...s, binds: [(rest) => ({ ...e, body: rest, ty: rest.ty }), ...s.binds] };
    }
    const char = ops.piece(e);
    if (char === null) return null;
    const [p, rest] = children(e) as [Node, Node];
    if (mentions(p)) return null;
    let r = unthe(rest);
    if (r.$ === "Prim" && r.op === P.store) r = r.args[0]!;
    const s = step(r, env);
    if (!s) return null;
    // the piece is evaluated before what is bound behind it: one that cannot wait is bound in front of that
    if (s.binds.length > 0 && !waits(p)) {
      const t = fresh(u, `fwd$${tmp++}`, p.ty);
      return { pieces: [{ char, e: ref(t) }, ...s.pieces], args: s.args, binds: [(x) => ({ $: "Let", v: t, val: p, body: x, ty: x.ty }), ...s.binds] };
    }
    return { pieces: [{ char, e: p }, ...s.pieces], args: s.args, binds: s.binds };
  };
  const bound = (binds: Bind[], rest: Node): Node => binds.reduceRight((x, b) => b(x), rest);
  let tmp = 0;
  let steps = 0;
  let bases = 0;
  // a value the round ends in
  const end = (e: Node, env: Env): Node => {
    if (!mentions(e)) {
      if (env.pending) bail(unread(env.pending));
      bases++;
      return e;
    }
    const s = step(e, env);
    if (!s) return bail("a value it returns uses its call of itself other than as the string after characters and strings in front of it");
    if (s.args !== null && env.pending) return bail(`a value it returns calls itself again while ${ops.name(env.pending)} holds a call of itself`);
    steps++;
    if (s.args !== null) return bound(s.binds, { $: "Jump", to: 0, args: s.args, ty: d.ret, pieces: s.pieces });
    // Several ends may end in the pending call, and each gets what it left to the Jump: a copy, since its expressions can bind
    // variables of their own.
    const hole = env.hole!;
    return { $: "Jump", to: 0, args: hole.args.map((a) => clone(u, a)), ty: d.ret, pieces: [...s.pieces, ...hole.pieces.map((p) => ({ char: p.char, e: clone(u, p.e) }))] };
  };
  // a declared type over a value that branches is that type over each end
  const typed = (t: Extract<Node, { $: "Prim" }>, x: Node): Node => {
    if (x.$ === "Let") return { ...x, body: typed(t, x.body) };
    if (x.$ === "Match") return { ...x, arms: x.arms.map((a) => ({ pat: a.pat, body: typed(t, a.body) })) };
    if (x.$ === "Prim" && x.op === P.if) return { ...x, args: [x.args[0]!, typed(t, x.args[1]!), typed(t, x.args[2]!)] };
    return { ...t, args: [t.args[0]!, x] };
  };
  // what evaluating it there costs or can do: a variable or a literal can wait for the Jump
  const waits = (y: Node): boolean => y.$ === "Var" || y.$ === "Lit";
  const walk = (n: Node, env: Env): Node => {
    switch (n.$) {
      case "Let": {
        if (!mentions(n.val)) return { ...n, body: walk(n.body, env) };
        const s = step(n.val, env);
        if (!s) return bail(ops.held(n.v) ? "a value it computes on the way uses its call of itself other than as the string after characters and strings in front of it" : `${ops.name(n.v)} is bound to its call of itself with something other than characters and strings in front of it`);
        if (s.args !== null && env.pending) return bail(`${ops.name(n.v)} is bound to a call of itself while ${ops.name(env.pending)} holds another`);
        // what the binding evaluated is evaluated there still, into temporaries
        const tmps: [Var, Node][] = [];
        const fix = (y: Node): Node => {
          if (waits(y)) return y;
          const t = fresh(u, `fwd$${tmp++}`, y.ty);
          tmps.push([t, y]);
          return ref(t);
        };
        // what is bound around the call binds what its arguments read: they wait for the Jump as they are
        if (s.binds.length > 0 && s.args !== null && !s.args.every(waits)) return bail(`${ops.name(n.v)} is bound to a call of itself whose arguments are computed under a binding`);
        const own = s.pieces.map((p) => ({ char: p.char, e: fix(p.e) }));
        const args = s.args === null ? env.hole!.args : s.binds.length > 0 ? s.args : s.args.map(fix);
        holeVars.add(n.v);
        let out = bound(s.binds, walk(n.body, { pending: n.v, hole: { pieces: [...own, ...(s.args === null ? env.hole!.pieces : [])], args } }));
        for (let i = tmps.length - 1; i >= 0; i--) out = { $: "Let", v: tmps[i]![0], val: tmps[i]![1], body: out, ty: out.ty, ...(i > 0 || n.more ? { more: true as const } : {}) };
        return out;
      }
      case "Match":
        // a Match of one arm tests nothing, and the printer writes its arm alone: with the call in what it is on, so does this
        if (mentions(n.on)) return n.arms.length === 1 ? walk(n.arms[0]!.body, env) : bail(READ);
        return { ...n, arms: n.arms.map((a) => ({ pat: a.pat, body: walk(a.body, env) })) };
      case "Prim":
        if (n.op === P.if && (env.pending || mentions(n))) {
          if (mentions(n.args[0]!)) return bail(READ);
          return pick(n, walk(n.args[1]!, env), walk(n.args[2]!, env));
        }
        if (n.op === P.the && branches(n.args[1]!) && (env.pending || mentions(n))) return walk(typed(n, n.args[1]!), env);
        return end(n, env);
      case "Jump":
        // the loop's own next round: what is in the buffer stays in front of it
        if (env.pending) return bail(unread(env.pending));
        if (n.args.some(mentions)) return bail(READ);
        return n;
      case "Fail":
        // the program stops there: an end without the call
        if (env.pending) return bail(unread(env.pending));
        bases++;
        return n;
      default:
        return end(n, env);
    }
  };
  try {
    const out = walk(body, { pending: null, hole: null });
    if (steps === 0) return "no value it returns ends in its call of itself";
    if (bases === 0) return "every value it returns holds a call of itself: none ends the string";
    return { body: out, steps };
  } catch (e) {
    if (e instanceof Bail) return e.why;
    throw e;
  }
}

// For the report, a def Forward String is told of: it has a character or a string in front of a call of itself,
// or of a variable a Let bound to a value that calls it.
function bufferCandidate(d: Def, body: Node, ops: Ops): boolean {
  const callVars = new Set<Var>();
  const lets = (n: Node): void => {
    if (n.$ === "Let" && selfCalls(n.val, d.id) > 0) callVars.add(n.v);
    children(n).forEach(lets);
  };
  lets(body);
  const rest = (e0: Node): boolean => {
    let e = unthe(e0);
    if (e.$ === "Prim" && e.op === P.store) e = unthe(e.args[0]!);
    if (e.$ === "Var") return callVars.has(e.v);
    if (e.$ === "Call" && e.def === d.id) return true;
    return ops.piece(e) !== null && rest(children(e)[1]!);
  };
  const find = (n: Node): boolean => (ops.piece(n) !== null && rest(children(n)[1]!)) || children(n).some(find);
  return find(body);
}

/**
 * The def's body as a loop, or null when it stays as it is. `say` is told what each of the two passes of the report,
 * fwd (the buffer) and frames, did or why it did not, when the def is a candidate of that pass.
 */
export function toLoop(u: Unit, d: Def, say: (pass: "fwd" | "frames", text: string) => void, ops: Ops = FORMS): Looped | null {
  const body = d.body;
  if (!body || selfCalls(body, d.id) === 0) return null;
  if (body.$ === "Loop" && body.arms.length !== 1) {
    if (bufferCandidate(d, body.arms[body.entry]!.body, ops)) say("fwd", "declined: it is part of a loop that runs several defs");
    return say("frames", "declined: it is part of a loop that runs several defs"), null;
  }
  if (body.$ === "Loop" && (body.frames || body.buffer || body.cells)) return null;
  let arm: LoopArm;
  let inits: Node[];
  if (body.$ === "Loop") {
    arm = body.arms[0]!;
    inits = body.inits;
  } else {
    // the round's own parameters: the def's are the loop's start
    const params = d.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty) }));
    arm = { params, body: subst(body, new Map(d.params.map((p, i) => [p.v, ref(params[i]!.v)]))) };
    inits = d.params.map((p) => ref(p.v));
  }
  const was = body.$ === "Loop";
  const several = d.ret.k === "values" ? d.ret.of : null;
  const buf = several ? null : buffered(u, d, arm.body, ops);
  if (buf !== null && typeof buf !== "string") {
    say("fwd", "applied, the pieces in front of its call of itself are written forward into a buffer, in a loop");
    say("frames", "declined: Forward String writes it as a loop over a buffer");
    return { kind: "buffer", loop: { $: "Loop", arms: [{ params: arm.params, body: buf.body }], entry: 0, inits, ty: d.ret, buffer: true }, jumps: buf.steps, calls: selfCalls(buf.body, d.id), was };
  }
  if (typeof buf === "string" && bufferCandidate(d, arm.body, ops)) say("fwd", `declined: ${buf}`);
  const all = ops.all;
  const r = fresh(u, "$r", several ? { k: "any" } : d.ret);
  // a loop that gives several values keeps them in $ra, $rb, ...
  const rs = several?.map((t, i) => fresh(u, "$r" + ("abcdefghijklmnopqrstuvwxyz"[i] ?? i), t));
  const sites: Frames["sites"] = [];
  const stays = new Set<string>();
  let jumps = 0;
  // n with the last call of the def that is evaluated whenever n is replaced by r, and that call
  const hole = (n: Node): [Node, Call] | null => {
    if (n.$ === "Call" && n.def === d.id) return [ref(r), n];
    const kids = children(n);
    // what a choice tests, and the first operand of an and or an or, is evaluated whenever the choice is
    if (n.$ === "Prim" && (n.op === P.if || n.op === P.and || n.op === P.or)) {
      const h = kids.length > 0 ? hole(kids[0]!) : null;
      return h ? [withChildren(n, [h[0], ...kids.slice(1)]), h[1]] : null;
    }
    let first = 0;
    if (n.$ === "Prim" && n.op === P.the) first = 1;
    else {
      if ((n.$ !== "Call" && n.$ !== "Make" && n.$ !== "Prim") || !all(n)) return null;
    }
    for (let i = kids.length - 1; i >= first; i--) {
      const h = hole(kids[i]!);
      if (h) return [withChildren(n, kids.map((k, j) => (j === i ? h[0] : k))), h[1]];
    }
    return null;
  };
  const bare = (h: Node): boolean => (h.$ === "Var" && h.v === r) || (h.$ === "Prim" && h.op === P.the && bare(h.args[1]!));
  const site = (e: Node): Node => {
    const h = hole(e);
    if (!h) {
      if (selfCalls(e, d.id) > 0) stays.add("a call of itself in a value it returns is under a form the pass does not know to evaluate it: a lambda, a test, or a call other than of a def, a constructor, cons or arithmetic");
      return e;
    }
    // a value that goes round at an end is no value for a hole: it is the rest of the round
    if (hasJump(h[0])) return leave(h, (v) => v);
    jumps++;
    const jump: Node = { $: "Jump", to: 0, args: h[1].args, ty: d.ret };
    if (bare(h[0])) return jump;
    sites.push({ saved: [...freeVars(h[0])].filter((v) => v !== r), hole: h[0] });
    return { ...jump, frame: sites.length - 1 };
  };
  // A call of the def under a Let or a BindValues that is an argument, as a twin's call has it when an argument of
  // its own is bound first: the bindings go round the whole value, after what is before them and computed, which is
  // bound first to stay first. The call is then an argument, where hole finds it.
  let floated = 0;
  const float = (n: Node): Node => {
    const the = n.$ === "Prim" && n.op === P.the;
    if (!the && ((n.$ !== "Call" && n.$ !== "Make" && n.$ !== "Prim") || !all(n))) return n;
    const kids = children(n);
    for (let i = kids.length - 1; i >= (the ? 1 : 0); i--) {
      if (selfCalls(kids[i]!, d.id) === 0) continue;
      const k = float(kids[i]!);
      if (k.$ !== "Let" && k.$ !== "BindValues") return k === kids[i] ? n : withChildren(n, kids.map((x, j) => (j === i ? k : x)));
      const wraps: Extract<Node, { $: "Let" | "BindValues" }>[] = [];
      let inner: Node = k;
      while (inner.$ === "Let" || inner.$ === "BindValues") {
        if (selfCalls(inner.val, d.id) > 0) return n;
        wraps.push(inner);
        inner = inner.body;
      }
      const next = kids.slice();
      const pre: [Var, Node][] = [];
      for (let j = the ? 1 : 0; j < i; j++) {
        const x = kids[j]!;
        if (x.$ === "Var" || x.$ === "Lit" || x.$ === "Lam") continue;
        const v = fresh(u, `$fl${floated++}`, x.ty);
        pre.push([v, x]);
        next[j] = ref(v);
      }
      next[i] = inner;
      let out: Node = withChildren(n, next);
      for (const w of wraps.reverse()) out = { ...w, body: out, ty: out.ty };
      for (const [v, x] of pre.reverse()) out = { $: "Let", v, val: x, body: out, ty: out.ty };
      return out;
    }
    return n;
  };
  // what a frame for the rest of a round saves: what the rest reads and does not bind, and the same of what
  // the frames of the Jumps in it save
  const needs = (rest: Node): Var[] => {
    const out = freeVars(rest);
    const own = new Set<Var>();
    const walk = (x: Node): void => {
      for (const b of binds(x)) own.add(b);
      children(x).forEach(walk);
    };
    walk(rest);
    const inner = (x: Node, mine: boolean): void => {
      // a Loop inside the rest has Jumps and frames of its own: what its frames save is read there
      if (x.$ === "Loop") {
        for (const s of x.frames?.sites ?? []) for (const v of s.saved) if (!own.has(v)) out.add(v);
        return children(x).forEach((c) => inner(c, false));
      }
      if (mine && x.$ === "Jump" && x.frame !== undefined) for (const v of sites[x.frame]!.saved) if (!own.has(v)) out.add(v);
      children(x).forEach((c) => inner(c, mine));
    };
    inner(rest, true);
    return [...out].filter((v) => v !== r);
  };
  // The call h found in a value the round goes on from: a Jump with a frame whose hole is the rest of the round,
  // `make` of that value with r where the call was. r is read there once, before anything sets it again.
  const leave = (h: [Node, Call], make: (v: Node) => Node): Node => {
    jumps++;
    const t = readTy(r.ty);
    const read: Node = t === null ? ref(r) : { $: "Prim", op: P.the, args: [{ $: "Lit", value: t, ty: { k: "any" } }, ref(r)], ty: r.ty };
    const rest = make(subst(h[0], new Map([[r, read]])));
    sites.push({ saved: needs(rest), hole: rest, ends: true });
    return { $: "Jump", to: 0, args: h[1].args, ty: d.ret, frame: sites.length - 1 };
  };
  // n with each value it ends in, inside `wrap`, as a site
  const ends = (n: Node, wrap: (e: Node) => Node): Node => {
    switch (n.$) {
      case "Let": {
        // the call's answer bound to a name
        const h = rs ? null : hole(n.val);
        return h ? leave(h, (v) => ({ ...n, val: v, body: ends(n.body, wrap) })) : { ...n, body: ends(n.body, wrap) };
      }
      case "Match":
        return { ...n, arms: n.arms.map((a) => ({ pat: a.pat, body: ends(a.body, wrap) })) };
      case "BindValues": {
        // the values of a call of the def, bound: what is under the binding is the hole, over $ra, $rb, ...
        if (!rs || n.val.$ !== "Call" || n.val.def !== d.id || n.vars.length !== rs.length || selfCalls(n.body, d.id) > 0 || n.val.args.some((a) => selfCalls(a, d.id) > 0)) return { ...n, body: ends(n.body, wrap) };
        jumps++;
        const jump: Node = { $: "Jump", to: 0, args: n.val.args, ty: d.ret };
        const h = subst(n.body, new Map(n.vars.map((v, i) => [v, ref(rs[i]!)])));
        if (h.$ === "Values" && h.vals.every((x, i) => x.$ === "Var" && x.v === rs[i])) return jump;
        sites.push({ saved: [...freeVars(h)].filter((v) => !rs.includes(v)), hole: h });
        return { ...jump, frame: sites.length - 1 };
      }
      case "Fail":
      case "Jump":
        return n;
      case "Prim": {
        const [a, b, c] = n.args;
        if (n.op === P.if) {
          // a Bool.pick with a call of the def in an end: a Match on the Bool, so that a round can end there
          const inEnds = selfCalls(b!, d.id) + selfCalls(c!, d.id) > 0;
          // and on a test that holds a call of the def as well: the choice is the rest of the round
          const h = rs || !inEnds ? null : hole(a!);
          if (h) return leave(h, (test) => pick({ ...n, args: [test, b!, c!] }, ends(b!, wrap), ends(c!, wrap)));
          if (inEnds) return pick(n, ends(b!, wrap), ends(c!, wrap));
        }
        if (rs) return n;
        // a declared type over a value that branches is that type over each end
        if (n.op === P.the && branches(b!) && selfCalls(b!, d.id) > 0) return ends(b!, (e) => wrap({ ...n, args: [a!, e] }));
      }
    }
    // a call of the def an end of several values is: the next round, with no frame
    if (rs && n.$ === "Call" && n.def === d.id && !n.args.some((a) => selfCalls(a, d.id) > 0)) {
      jumps++;
      return { $: "Jump", to: 0, args: n.args, ty: d.ret };
    }
    if (rs) return n;
    const whole = wrap(n);
    const f = float(whole);
    return f === whole ? site(whole) : ends(f, (e) => e);
  };
  const out = ends(arm.body, (e) => e);
  // every frame's hole a list cell in front of r: the cells are linked forward, and there are no frames
  const cellOf = (h: Node): Node | null => {
    const m = unthe(h);
    if (m.$ !== "Make" || !ops.cell(m)) return null;
    const [e, rest] = m.args as [Node, Node];
    return bare(rest) && selfCalls(e, d.id) === 0 ? e : null;
  };
  const cells = sites.length === 0 || d.ret.k !== "list" ? null : sites.map((s) => (s.ends ? null : cellOf(s.hole)));
  if (cells && cells.every((e) => e !== null)) {
    const linked = ownJumps(out, (j) => (j.frame === undefined ? j : { $: "Jump", to: j.to, args: j.args, ty: j.ty, cell: cells[j.frame]! }));
    const loop: Loop = { $: "Loop", arms: [{ params: arm.params, body: linked }], entry: 0, inits, ty: d.ret, cells: true };
    return { kind: "cells", loop, jumps, calls: selfCalls(linked, d.id), was };
  }
  if (jumps === 0) return say("frames", `declined: ${stays.size > 0 ? [...stays].join("; ") : "no value it returns and no name bound on the way to one holds a call of itself: each call left is in an argument of the next round, or gives several values"}`), null;
  const loop: Loop = { $: "Loop", arms: [{ params: arm.params, body: out }], entry: 0, inits, ty: d.ret, ...(sites.length > 0 ? { frames: { r, ...(rs ? { rs } : {}), sites } } : {}) };
  return { kind: "frames", loop, jumps, calls: selfCalls(out, d.id), was };
}

// ---- A String Built from the Back ----
// A loop that puts one character in front of an accumulator parameter each round, acc' = SCon{c, acc}, and reads
// acc nowhere but where it ends, makes a node for each character, and the string is a chain of them until something
// flattens it. Such a loop keeps the characters in a buffer of its own, filled from the back: two more slots, the
// buffer and where its characters start (Loop.own, ir/node.ts). The parameter keeps the string it came in with, and
// an end that reads it reads the buffer joined to that string, made once there (bsb-con, bsb-done in the runtime).
// A parameter that some Jump gives a character in front of something is a candidate, and is reported once.
type Jump = Extract<Node, { $: "Jump" }>;
const hasJump = (n: Node): boolean => n.$ === "Jump" || children(n).some(hasJump);
// n with each Jump of its own loop replaced; a Loop inside it keeps its own
const ownJumps = (n: Node, f: (j: Jump) => Node): Node => {
  if (n.$ === "Jump") return f(n);
  if (n.$ === "Loop") return n;
  const kids = children(n);
  const next = kids.map((k) => ownJumps(k, f));
  return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
};
const jumpsOf = (n: Node, out: Jump[] = []): Jump[] => (n.$ === "Jump" ? (out.push(n), out) : (children(n).forEach((c) => jumpsOf(c, out)), out));
const reads = (n: Node, v: Var): number => (n.$ === "Var" && n.v === v ? 1 : 0) + children(n).reduce((k, c) => k + reads(c, v), 0);
const deferred = (n: Node, v: Var): boolean => (n.$ === "Lam" ? reads(n, v) > 0 : children(n).some((c) => deferred(c, v)));
// The nodes an arm ends in, as the printer takes them (showTail): a Jump goes round, any other gives the loop's value.
function mapEnds(n: Node, jump: (j: Jump) => Node, end: (x: Node) => Node): Node {
  switch (n.$) {
    case "Let":
    case "BindValues":
      return { ...n, body: mapEnds(n.body, jump, end) };
    case "Match":
      return { ...n, arms: n.arms.map((a) => ({ ...a, body: mapEnds(a.body, jump, end) })) };
    case "Jump":
      return jump(n);
    case "Fail":
      return n;
    case "Prim":
      if (n.op === P.if && hasJump(n)) return { ...n, args: [n.args[0]!, mapEnds(n.args[1]!, jump, end), mapEnds(n.args[2]!, jump, end)] };
      if (n.op === P.the && hasJump(n.args[1]!)) return { ...n, args: [n.args[0]!, mapEnds(n.args[1]!, jump, end)] };
      return end(n);
    default:
      return end(n);
  }
}

/** The loop with a buffer for each parameter it builds from the back, or null when it has none. name: a parameter as a report names it. */
export function toBuilder(u: Unit, loop: Loop, say: (text: string) => void, name: (k: number, v: Var | null) => string, ops: Ops = FORMS): Loop | null {
  const front = (a: Node | undefined): boolean => a !== undefined && ops.piece(a) === true;
  if (loop.arms.length > 1) {
    const all = loop.arms.flatMap((a) => jumpsOf(a.body));
    loop.arms[loop.entry]!.params.forEach((_, k) => {
      if (all.some((j) => front(j.args[k]))) say(`declined: parameter ${name(k, null)}: its loop runs several defs that call each other in tail position, and they share its parameters`);
    });
    return null;
  }
  const arm = loop.arms[0]!;
  // A piece bound to a name whose one read is an argument of the Jump its bindings lead to is that piece in the
  // Jump: the product pass binds the arguments ahead of one that gives several values, to keep their order. Only
  // bindings are between the name and the Jump, and a character of the piece that is computed stays bound where
  // the name was, so everything is computed in the round and the order it was.
  let chars = 0; // each kept character has its own name: one may be bound inside another's scope
  const unbind = (n: Node): Node => {
    const kept: [Var, Node][] = [];
    // the piece with each computed character a variable; null when what its characters are in front of is computed
    const still = (p: Node): Node | null => {
      const [c, rest] = children(p);
      const tail = rest!.$ === "Var" || rest!.$ === "Lit" ? rest! : ops.piece(rest!) === true ? still(rest!) : null;
      if (!tail) return null;
      if (c!.$ === "Var" || c!.$ === "Lit") return tail === rest ? p : withChildren(p, [c!, tail]);
      const t = fresh(u, `ch$${chars++}`, c!.ty);
      kept.push([t, c!]);
      return withChildren(p, [ref(t), tail]);
    };
    const piece = n.$ === "Let" && front(n.val) && reads(n.body, n.v) === 1 ? still(n.val) : null;
    if (n.$ === "Let" && piece) {
      let put = false;
      const at = (x: Node): Node => {
        if (x.$ === "Jump" && x.args.some((a) => a.$ === "Var" && a.v === n.v)) {
          put = true;
          return { ...x, args: x.args.map((a) => (a.$ === "Var" && a.v === n.v ? piece : a)) };
        }
        if (x.$ !== "Let" && x.$ !== "BindValues") return x;
        const body = at(x.body);
        return body === x.body ? x : { ...x, body };
      };
      const body = at(n.body);
      if (put) return kept.reduce<Node>((b, [t, val]) => ({ $: "Let", v: t, val, body: b, ty: b.ty }), unbind(body));
    }
    const kids = children(n);
    const next = kids.map(unbind);
    return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
  };
  const armBody = unbind(arm.body);
  const cands = arm.params.map((_, k) => k).filter((k) => jumpsOf(armBody).some((j) => front(j.args[k])));
  if (cands.length === 0) return null;
  if (loop.frames || loop.buffer || loop.cells || loop.own) {
    for (const k of cands) say(`declined: parameter ${name(k, arm.params[k]!.v)}: its loop has variables of its own or more than one form: another pass (Heap Frames, Forward String) made it`);
    return null;
  }
  // (bstr-store x) is x for what is put in front of what
  const unstore = (n: Node): Node => {
    const f = formOf(n);
    const kids = children(n);
    return typeof f !== "string" && f[0] === "bstr-store" && kids.length === 1 ? kids[0]! : n;
  };
  let body = armBody;
  const params = [...arm.params];
  const inits = [...loop.inits];
  let own = 0;
  let tmp = 0;
  for (const k of cands) {
    const v = arm.params[k]!.v;
    const no = (why: string): void => say(`declined: parameter ${name(k, v)}: ${why}`);
    const js = jumpsOf(body);
    let why = "";
    for (const j of js) {
      const a = j.args[k]!;
      if (a.$ === "Var" && a.v === v) why = "a call of itself in tail position passes it on as it is";
      else if (!front(a)) why = "a call of itself in tail position passes something other than a character in front of it";
      else {
        const [c, acc] = children(a) as [Node, Node];
        const inner = unstore(acc);
        if (!(inner.$ === "Var" && inner.v === v))
          why = "a call of itself in tail position puts a character in front of something other than it";
        else if (reads(c, v) > 0) why = "a call of itself in tail position reads it to compute the character it puts in front";
      }
      if (why) break;
    }
    if (why) {
      no(why);
      continue;
    }
    // the rest of the reads are where the loop ends, evaluated there
    let atEnds = 0;
    let late = false;
    mapEnds(body, (j) => j, (x) => {
      const r = reads(x, v);
      atEnds += r;
      if (r > 0 && deferred(x, v)) late = true;
      return x;
    });
    if (late) {
      no("a value the loop returns reads it inside a lambda");
      continue;
    }
    if (reads(body, v) !== js.length + atEnds) {
      no("a round reads it other than to put a character in front of it");
      continue;
    }
    const sb = fresh(u, `${v.hint}$sb`, BSTR);
    const sp = fresh(u, `${v.hint}$sp`, IDX);
    body = mapEnds(
      body,
      (j) => {
        const [c] = children(j.args[k]!) as [Node, Node];
        // what the Jump evaluated before the character is evaluated before it still
        const early: [Var, Node][] = [];
        const args = j.args.map((x, i): Node => {
          if (i === k) return ref(v);
          if (i > k || bare(x)) return x;
          const t = fresh(u, `$bd${tmp++}`, x.ty);
          early.push([t, x]);
          return ref(t);
        });
        const nb = fresh(u, `${v.hint}$nb`, BSTR);
        const np = fresh(u, `${v.hint}$np`, IDX);
        let out: Node = { $: "BindValues", vars: [nb, np], val: { $: "Prim", op: P.sbCon, args: [ref(sb), ref(sp), c], ty: { k: "values", of: [BSTR, IDX] } }, body: { ...j, args: [...args, ref(nb), ref(np)] }, ty: j.ty };
        for (const [t, x] of early.reverse()) out = { $: "BindValues", vars: [t], val: { $: "Values", vals: [x], ty: { k: "values", of: [x.ty] } }, body: out, ty: j.ty };
        return out;
      },
      (x) => {
        if (reads(x, v) === 0) return x;
        // the whole string, made once: the name stands for it in this end
        const whole = fresh(u, v.hint, v.ty);
        return { $: "Let", v: whole, val: { $: "Prim", op: P.sbDone, args: [ref(sb), ref(sp), ref(v)], ty: v.ty }, body: subst(x, new Map([[v, ref(whole)]])), ty: x.ty };
      },
    );
    params.push({ v: sb }, { v: sp });
    inits.push({ $: "Lit", value: '""', ty: BSTR }, { $: "Lit", value: 0, ty: IDX });
    own += 2;
    say(`applied, parameter ${name(k, v)}: the characters go into a buffer`);
  }
  // each Jump gives every own slot: one a later parameter added is handed on as it is by the Jumps before it
  return own === 0 ? null : { ...loop, arms: [{ params, body }], inits, own };
}

// Build a string from the back in the loop's own slots.
function builderCl(key: string, d: Def): void {
  if (d.body?.$ !== "Loop") return;
  const fn = name_id("$", key);
  const syms: ReturnType<typeof reportDefSyms> = C.REPORTING ? reportDefSyms() : new Map();
  const name = (k: number, v: Var | null): string => (v && C.FL.locals.has(v.hint) ? reportLocal(v.hint) : reportParam(syms, fn, k, "$" + k));
  const res = toBuilder(C.UNIT, d.body, (text) => report("build", fn, text), name);
  if (res) d.body = res;
}

/** Turn recursive calls in the machine-phase defs into loops. */
export function loopsCl(keys: string[]): void {
  C.FWD_USED = false;
  for (const key of keys) {
    const d = headOf(key);
    if (!d.body) continue;
    const fn = name_id("$", key);
    const say = (pass: "fwd" | "frames", text: string) => report(pass, fn, text);
    const res = C.ON_STACK.has(key) ? null : toLoop(C.UNIT, d, say);
    if (res) d.body = res.loop;
    builderCl(key, d);
    if (res?.kind === "buffer") C.FWD_USED = true;
    else if (res?.kind === "cells") say("frames", `applied, as list cells linked forward, no frames: calls of itself: ${res.jumps} in the loop, ${res.calls} on the stack`);
    else if (res) say("frames", `applied, calls of itself: ${res.jumps} on the heap, ${res.calls} on the stack`);
  }
  unitCheck();
}
