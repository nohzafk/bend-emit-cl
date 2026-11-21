import { C } from "../context.ts";
import { tpl } from "../emit-cl.ts";
import { children } from "../ir/node.ts";
import type { LoopArm, Node } from "../ir/node.ts";
import { clF32, clQuoteString, identSet, ignorableBinds } from "../lower/emit.ts";
import { CL_OPERATIONS, CL_OPTIMIZED } from "../lower/intrinsics.ts";
import { cl_lits_cond } from "../lower/match.ts";
import { clTy, readTy } from "../lower/heads.ts";
import { CUR_FORMS, P, PAIR_VALUES } from "../lower/to-values.ts";
import { READS_ANY, clSlotSym, ctorName, externFn, name_id, slotDeclared } from "./naming.ts";
// ---- The Printer ----
// A machine-phase node as Lisp text. It decides nothing: each node has one form.

const TEXT = new WeakMap<Node, string>();
/** The node's Lisp text. */
export function show(n: Node): string {
  let s = TEXT.get(n);
  if (s === undefined) TEXT.set(n, (s = print(n)));
  return s;
}

// The node where an arm of a loop of `arms` arms ends: its value leaves the loop, a Jump goes round.
export function showTail(n: Node, arms: number): string {
  switch (n.$) {
    case "Let":
    case "Match":
    case "BindValues":
      return print(n, (x) => showTail(x, arms));
    case "Fail":
      return show(n);
    case "Jump": {
      const nexts = n.args.map((a, i) => `$${i} ${show(a)}`);
      if (arms > 1) nexts.push(`$pc ${n.to}`);
      return `(cl:progn (cl:psetq ${nexts.join(" ")}) (cl:go :loop))`;
    }
    case "Prim":
      // a choice that goes round at one end: each end is written as an end
      if (n.op === P.if && jumps(n)) return `(if ${show(n.args[0]!)} ${showTail(n.args[1]!, arms)} ${showTail(n.args[2]!, arms)})`;
      if (n.op === P.the && jumps(n.args[1]!)) return showTail(n.args[1]!, arms);
      return `(cl:return ${show(n)})`;
    default:
      return `(cl:return ${show(n)})`;
  }
}
const jumps = (n: Node): boolean => n.$ === "Jump" || children(n).some(jumps);

/** The node's text with `sub` writing the nodes it ends in: the body of a Let, the arms of a Match. */
export function showSub(n: Node, sub: (n: Node) => string): string {
  return print(n, sub);
}

/** An arm of a loop of n arms: its parameters, named params, take the loop's slots. `tail` writes where it ends. */
export function showArm(params: string[], body: Node, n: number, tail: (x: Node) => string = (x) => showTail(x, n), slot: (j: number) => string = (j) => `$${j}`): string {
  const binds: [string, string][] = params.map((p, j) => [p, slot(j)]);
  let b = body;
  if (b.$ === "Let") {
    do {
      binds.push([b.v.hint, show(b.val)]);
      b = b.body;
    } while (b.$ === "Let" && b.more);
  }
  const inner = tail(b);
  return binds.length === 0 ? inner : `(let* (${binds.map(([v, e]) => `(${v} ${e})`).join("\n          ")})\n${ignorableBinds(binds, inner, "        ")}        ${inner})`;
}

/** A loop: each arm's parameters take the loop's slots $0, $1, …; with more than one arm, $pc says which arm runs.
 *  The slots up to the entry arm's arity are the parameters of the defun the loop is the body of. */
export function showLoop(loop: Extract<Node, { $: "Loop" }>): string {
  if (loop.frames) throw new Error("bend-emit-cl: a loop with frames is written by showFrameLoop");
  const n = loop.arms.length;
  // The arms of several defs share the slots, so a slot has no type of its own: each arm's read of a slot says
  // the type of the parameter it is there (a parameter that may hold a thunk is typed where it is forced).
  const typed = (a: LoopArm) => (j: number): string => {
    const q = a.params[j]!;
    const ty = q.mode === "lazy" ? null : readTy(q.v.ty);
    return ty === null ? `$${j}` : `(the ${ty} $${j})`;
  };
  const forms = loop.arms.map((a) => showArm(a.params.map((q) => q.v.hint), a.body, n, undefined, n > 1 ? typed(a) : undefined));
  if (n === 1) {
    const prog = `(cl:prog ()\n   :loop\n    ${forms[0]})`;
    const own = loop.own ?? 0;
    if (own === 0) return prog;
    // the loop's own slots come after the defun's parameters
    const ps = loop.arms[0]!.params;
    const at = ps.length - own;
    const mine = ps.slice(at).map((q, i) => ({ slot: `$${at + i}`, init: show(loop.inits[at + i]!), type: clTy(q.v.ty) }));
    return `(let (${mine.map((m) => `(${m.slot} ${m.init})`).join(" ")})\n    (declare ${mine.map((m) => `(type ${m.type} ${m.slot})`).join(" ")})\n    ${prog})`;
  }
  const mine = loop.arms[loop.entry]!.params.length;
  const most = Math.max(...loop.arms.map((a) => a.params.length));
  const vars = [`($pc ${loop.entry})`];
  for (let j = mine; j < most; j++) vars.push(`($${j} nil)`);
  return `(let (${vars.join(" ")})\n    (cl:prog ()\n     :loop\n      (cl:ecase $pc\n${forms.map((f, i) => `      (${i}\n       ${f})`).join("\n")})))`;
}

function print(n: Node, sub: (n: Node) => string = show): string {
  switch (n.$) {
    case "Var":
      return n.v.hint;
    case "Lit":
      return typeof n.value === "string" ? (n.ty.k === "string" ? clQuoteString(n.value) : n.value) : n.ty.k === "f32" ? clF32(n.value as number) : String(n.value);
    case "Prim": {
      const xs = n.args.map(show);
      switch (n.op) {
        case P.nil:
          return "nil";
        case P.and:
          return `(and ${xs[0]} ${xs[1]})`;
        case P.or:
          return `(or ${xs[0]} ${xs[1]})`;
        case P.if:
          return `(if ${xs[0]} ${xs[1]} ${xs[2]})`;
        case P.the:
          return `(the ${xs[0]} ${xs[1]})`;
        case P.store:
          return `(bstr-store ${xs[0]})`;
        case P.natAdd:
          return `(nat-chk (+ ${xs[0]} ${xs[1]}))`;
        case P.f32Bits:
          return `(f32-from-bits ${xs[0]})`;
        case P.eager:
          return `(beager ${xs[0]})`;
        case P.f32Read:
          return `(f32-read-raw (bstr->string ${xs[0]}))`;
        case P.natSub:
        case P.toWord:
        case P.wordTail:
        case P.wordHead:
        case P.bitsOf:
        case P.lt:
        case P.aref:
          return `(${n.op.slice(1)} ${xs.join(" ")})`;
      }
      if (CUR_FORMS[n.op]) return tpl(CUR_FORMS[n.op]!, xs);
      const elem = n.elem;
      // an operation that makes a pair, giving its two parts as values
      if (n.ty.k === "values" && PAIR_VALUES[n.op]) return tpl(PAIR_VALUES[n.op]!(elem ? (x) => `(the ${elem} ${x})` : (x) => x), xs);
      if (elem) return tpl(n.op === "array_get" ? `(array-get-as ${elem} $0 $1)` : n.op === "array_swap" ? `(array-swap-as ${elem} $0 $1 $2)` : `(make-tuple $0 (the ${elem} (aref $0 $1)))`, xs);
      return tpl(CL_OPERATIONS[n.op]!, xs);
    }
    case "Lam": {
      const arg = n.params[0]!.hint;
      const body = show(n.body);
      return `(lambda (${arg}) ${identSet(body).has(arg) ? "" : `(declare (ignorable ${arg})) `}${body})`;
    }
    case "Call": {
      const f = externFn(n.def)?.sym ?? name_id("$", n.def);
      return n.args.length === 0 ? `(${f})` : `(${f} ${n.args.map(show).join(" ")})`;
    }
    case "Apply":
      return `(funcall ${show(n.f)} ${n.args.map(show).join(" ")})`;
    case "Make": {
      const xs = n.args.map(show);
      const native = CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f];
      if (native) return tpl(native[n.ctor]!.intr, xs);
      return xs.length === 0 ? ctorName(n.ctor, (s) => `+${s}+`) : `(${ctorName(n.ctor, (s) => `make-${s}`)} ${xs.join(" ")})`;
    }
    case "Fill": {
      const into = show(n.into);
      const binds: string[] = [];
      const sets: string[] = [];
      n.args.forEach((arg, i) => {
        if (n.same?.[i]) return;
        const text = show(arg);
        const compound = text.trimStart().startsWith("(");
        const v = compound ? `$u${binds.length}` : text;
        if (compound) binds.push(`(${v} ${text})`);
        const slot = clSlotSym(C.UNIT.ctors.get(n.ctor)!.fields[i]!.name);
        sets.push(`(${ctorName(n.ctor, (s) => `${s}-${slot}`)} ${into}) ${v}`);
      });
      const body = sets.length ? `(setf ${sets.join(" ")}) ${into}` : into;
      return binds.length ? `(let (${binds.join(" ")}) ${body})` : `(cl:progn ${body})`;
    }
    case "Let": {
      // the bindings of one let*: this one and each below it that goes on with it
      const binds: [string, string][] = [];
      let b: Node = n;
      do {
        binds.push([b.v.hint, show(b.val)]);
        b = b.body;
      } while (b.$ === "Let" && b.more);
      const body = sub(b);
      return `(let* (${binds.map(([v, e]) => `(${v} ${e})`).join("\n        ")})\n${ignorableBinds(binds, body, "    ")}    ${body})`;
    }
    case "Values":
      return `(values ${n.vals.map(show).join(" ")})`;
    case "BindValues":
      return `(multiple-value-bind (${n.vars.map((v) => v.hint).join(" ")}) ${show(n.val)} ${sub(n.body)})`;
    case "Force": {
      // SBCL knows nothing of what a thunk gives: the read says the parameter's type
      const ty = clTy(n.v.ty);
      return ty === "t" ? `(bforce ${n.v.hint})` : `(the ${ty} (bforce ${n.v.hint}))`;
    }
    case "Pass":
      return `(bpass ${n.v.hint})`;
    case "Thunk": {
      const r = n.round;
      // a thunk that follows what variables hold is given their values under the variables' names
      const th = r?.after.length ? `(make-bchain (lambda (${r.after.map((p) => p.v.hint).join(" ")}) ${show(n.body)}) ${r.after.map(show).join(" ")})` : `(make-bthunk (lambda () ${show(n.body)}))`;
      if (!r?.now) return th;
      const held = r.now.unless.map((p) => `(bthunk-p ${show(p)})`);
      return `(if ${held.length === 1 ? held[0] : `(or ${held.join(" ")})`} ${th} ${show(r.now.val)})`;
    }
    case "Fail":
      return `(error "bend: runtime fail-stop")`;
    case "Field": {
      // A read from a cell, a pair, or a slot that is not declared says the field's type: SBCL has none for it.
      const ty = readTy(n.ty);
      const typed = (read: string, any: boolean): string => (any && ty !== null ? `(the ${ty} ${read})` : read);
      const native = CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f];
      if (native) {
        const elim = native[n.ctor]!.elim![n.index]!;
        return typed(tpl(elim, [show(n.of)]), READS_ANY.test(elim));
      }
      const field = C.UNIT.ctors.get(n.ctor)!.fields[n.index]!;
      const slotTy = clTy(field.ty);
      return typed(`(${ctorName(n.ctor, (s) => `${s}-${clSlotSym(field.name)}`)} ${show(n.of)})`, !slotDeclared(slotTy) || slotTy !== ty);
    }
    case "Match": {
      const s = show(n.on);
      const last = n.arms.length - 1;
      if (last === 0) return sub(n.arms[0]!.body);
      const test = (k: string): string => {
        const native = CL_OPTIMIZED[C.FL.book.ctrs[k]!.f];
        return native ? tpl(native[k]!.cond ?? "t", [s]) : `(${ctorName(k, (c) => `${c}-p`)} ${s})`;
      };
      const clauses = n.arms.map((a, i) => `    (${i === last || a.pat.k === "default" ? "t" : a.pat.k === "lit" ? cl_lits_cond(s, a.pat.bits!, a.pat.value) : test(a.pat.ctor)}\n     ${sub(a.body)})`);
      return `(cond\n${clauses.join("\n")})`;
    }
    default:
      throw new Error(`bend-emit-cl: the printer has no form for ${n.$}`);
  }
}

