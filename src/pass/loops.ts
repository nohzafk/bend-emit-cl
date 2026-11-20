// ---- Recursion to a Loop ----
// A def that calls itself and then goes on with the answer, `x <> f(rest)`, takes one frame of the control stack
// for each call, and a thread's stack is a few megabytes. This pass makes such a def a loop. It runs on the machine
// phase, where what is evaluated is settled: after it, only the printer reads the loop.
//
// Each value the def can end in (through a Let, the arms of a Match, the two ends of a Bool.pick) is a site. A site
// E that holds a call of the def on a path that is always evaluated when E is (through the arguments of a call of a
// def of this unit, of a constructor, of cons and of the arithmetic sx_call_head names; not under a function value,
// a thunk or a test) is that call in a hole, E[r]:
//   the hole is r itself     the call is the round's last step: a Jump.
//   anything else            a Jump with a frame: the frame saves the variables the hole reads, and the hole is
//                            evaluated with them when the round the Jump starts has given r (Frames, ir/node.ts).
// It is sound because the code is pure: the other parts of E are evaluated after the call and not before it, which
// only a failure or a round that does not end could tell apart. A variable is bound once in each round, and a frame
// holds the values of that round, so a hole reads what E read.
//
// A call of itself that is not on such a path stays a call. A def of a loop that runs several defs is left as it is.
import { formOf } from "../codegen/form.ts";
import { name_id } from "../codegen/naming.ts";
import { showFrameLoop } from "../codegen/print-frames.ts";
import { showLoop } from "../codegen/print.ts";
import { C } from "../context.ts";
import { children, freeVars, fresh, ref, subst, withChildren } from "../ir/node.ts";
import type { Def, Frames, LoopArm, Node, Unit } from "../ir/node.ts";
import { headOf, unitCheck } from "../lower/heads.ts";
import { P } from "../lower/to-values.ts";
import { frameInlines, sx_call_head, sx_flat } from "../opt/frames.ts";
import { readBackWhy } from "../opt/pairs.ts";
import { sx_parse } from "../opt/strictness.ts";
import type { Sx } from "../opt/strictness.ts";
import { report } from "../report.ts";

type Loop = Extract<Node, { $: "Loop" }>;
type Call = Extract<Node, { $: "Call" }>;

/** How many calls of the def the tree holds. */
export const selfCalls = (n: Node, id: string): number => (n.$ === "Call" && n.def === id ? 1 : 0) + children(n).reduce((k, c) => k + selfCalls(c, id), 0);

export interface Looped {
  loop: Loop;
  jumps: number; // the calls of itself that became a Jump, with a frame or without
  calls: number; // those a round still makes as calls
  was: boolean; // the def's body was a loop before
}

/** A call, a make or an operation whose every part is evaluated, once, whenever it is: its form is such a head over its parts' forms. */
export function evaluatesAll(n: Node): boolean {
  const f = formOf(n);
  const kids = children(n);
  return typeof f !== "string" && sx_call_head(f[0]!) && f.length - 1 === kids.length && kids.every((k, i) => f[i + 1] === formOf(k));
}

/** The def's body as a loop, or null with `say` told why when the def calls itself and stays as it is. `all`: evaluatesAll. */
export function toLoop(u: Unit, d: Def, say: (text: string) => void, all: (n: Node) => boolean = evaluatesAll): Looped | null {
  const body = d.body;
  if (!body || selfCalls(body, d.id) === 0) return null;
  if (body.$ === "Loop" && body.arms.length !== 1) return say("declined: it is part of a loop that runs several defs"), null;
  if (body.$ === "Loop" && body.frames) return null;
  let arm: LoopArm;
  let inits: Node[];
  if (body.$ === "Loop") {
    arm = body.arms[0]!;
    inits = body.inits;
  } else {
    // the round's own parameters: the def's are the loop's start
    const params = d.params.map((p) => ({ v: fresh(u, p.v.hint, p.v.ty), mode: p.mode }));
    arm = { params, body: subst(body, new Map(d.params.map((p, i) => [p.v, ref(params[i]!.v)]))) };
    inits = d.params.map((p) => (p.mode === "lazy" ? { $: "Pass", v: p.v, ty: p.v.ty } : ref(p.v)));
  }
  const r = fresh(u, "$r", d.ret);
  const sites: Frames["sites"] = [];
  const stays = new Set<string>();
  let jumps = 0;
  // n with the last call of the def that is evaluated whenever n is replaced by r, and that call
  const hole = (n: Node): [Node, Call] | null => {
    if (n.$ === "Call" && n.def === d.id) return [ref(r), n];
    const kids = children(n);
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
      if (selfCalls(e, d.id) > 0) stays.add("a call of itself in a value it returns is under a form the pass does not know to evaluate it: a lambda, a thunk, a test, or a call other than of a def, a constructor, cons or arithmetic");
      return e;
    }
    jumps++;
    const jump: Node = { $: "Jump", to: 0, args: h[1].args, ty: d.ret };
    if (bare(h[0])) return jump;
    sites.push({ saved: [...freeVars(h[0])].filter((v) => v !== r), hole: h[0] });
    return { ...jump, frame: sites.length - 1 };
  };
  const branches = (n: Node): boolean => n.$ === "Let" || n.$ === "Match" || (n.$ === "Prim" && n.op === P.if);
  // n with each value it ends in, inside `wrap`, as a site
  const ends = (n: Node, wrap: (e: Node) => Node): Node => {
    switch (n.$) {
      case "Let":
        return { ...n, body: ends(n.body, wrap) };
      case "Match":
        return { ...n, arms: n.arms.map((a) => ({ pat: a.pat, body: ends(a.body, wrap) })) };
      case "Fail":
      case "Jump":
        return n;
      case "Prim": {
        const [a, b, c] = n.args;
        // a Bool.pick with a call of the def in an end: a Match on the Bool, so that a round can end there
        if (n.op === P.if && selfCalls(b!, d.id) + selfCalls(c!, d.id) > 0) return { $: "Match", on: a!, arms: [{ pat: { k: "ctor", ctor: "True", fields: [] }, body: ends(b!, wrap) }, { pat: { k: "default" }, body: ends(c!, wrap) }], ty: n.ty };
        // a declared type over a value that branches is that type over each end
        if (n.op === P.the && branches(b!) && selfCalls(b!, d.id) > 0) return ends(b!, (e) => wrap({ ...n, args: [a!, e] }));
      }
    }
    return site(wrap(n));
  };
  const out = ends(arm.body, (e) => e);
  if (jumps === 0) return say(`declined: ${stays.size > 0 ? [...stays].join("; ") : "no value it returns holds a call of itself: each call's result is bound to a name or tested first"}`), null;
  const loop: Loop = { $: "Loop", arms: [{ params: arm.params, body: out }], entry: 0, inits, ty: d.ret, ...(sites.length > 0 ? { frames: { r, sites } } : {}) };
  return { loop, jumps, calls: selfCalls(out, d.id), was: body.$ === "Loop" };
}

/**
 * The def texts with each def the pass makes a loop written again: the declaims in front of the defun stay, and the
 * defun takes the loop's slots. keys[i] is the def of defTexts[i]; `leave` says which texts another pass takes.
 */
export function loopsCl(defTexts: string[], keys: string[], leave: (def: string) => boolean): string[] {
  C.FRAMES_REPORT = [];
  const inl = frameInlines(defTexts);
  const out = defTexts.map((def, i) => {
    const d = headOf(keys[i]!);
    if (!d.body || selfCalls(d.body, d.id) === 0) return def;
    const fn = name_id("$", keys[i]!);
    const say = (text: string) => report("frames", fn, text);
    const no = (why: string): string => (say(`declined: ${why}`), def);
    if (leave(def)) return no("Forward String writes it as a loop over a buffer");
    const at = def.search(/^\(defun /m);
    if (at < 0) return def;
    if (def.indexOf("\n(defun ", at + 1) >= 0) return no(readBackWhy.several(def));
    const forms = sx_parse(def.slice(at));
    const form = forms[0];
    if (forms.length !== 1 || typeof form === "string" || form![1] !== fn || typeof form![2] === "string") return no(readBackWhy.name);
    const params = form![2] as Sx[];
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return no(readBackWhy.lambdaList);
    let decls: Sx[] = [];
    let rest = form!.slice(3);
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0]![0] === "declare") {
      decls.push(rest[0]!);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return no(readBackWhy.body);
    const res = toLoop(C.UNIT, d, say);
    if (!res) return def;
    if (!res.was) {
      // the defun's parameters are the loop's slots now
      const slot = new Map((params as string[]).map((p, j) => [p, `$${j}`]));
      const rename = (x: Sx): Sx => (typeof x === "string" ? (slot.get(x) ?? x) : x.map(rename));
      decls = decls.map(rename);
    }
    const ftype = def.slice(0, at).match(/^\(declaim \(ftype \(function \(.*\) (\S+|\(values (\S+) &optional\))\) (\S+)\)\)$/m);
    const pairRet = ftype !== null && ftype[3] === fn && (ftype[1] === "tuple" || ftype[2] === "tuple");
    const { text, pair } = res.loop.frames ? showFrameLoop(res.loop, pairRet, inl) : { text: showLoop(res.loop), pair: false };
    d.body = res.loop;
    C.FRAMES_REPORT.push([fn, res.jumps, res.calls, 0, pair]);
    say(`applied, calls of itself: ${res.jumps} on the heap, ${res.calls} on the stack${pair ? ", the pair result carried as two values" : ""}`);
    return `${def.slice(0, at)}(defun ${fn} (${params.map((_, j) => `$${j}`).join(" ")})\n${decls.map((x) => `  ${sx_flat(x)}\n`).join("")}  ${text})\n`;
  });
  unitCheck();
  return out;
}
