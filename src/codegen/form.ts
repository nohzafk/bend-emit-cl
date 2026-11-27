import { C } from "../context.ts";
import type { Node } from "../ir/node.ts";
import { clTy, readTy } from "../lower/heads.ts";
import { CL_OPERATIONS, CL_OPTIMIZED } from "../lower/intrinsics.ts";
import { CUR_FORMS, P, PAIR_VALUES } from "../lower/to-values.ts";
import { frameLoopForm } from "./frame-loop-form.ts";
import { sx_parse, type Sx } from "./lisp-forms.ts";
import { READS_ANY, clSlotSym, ctorName, fnSym, slotDeclared } from "./naming.ts";
import { show } from "./print.ts";
// ---- The Form of a Node ----
// The Lisp form the printer writes for a machine-phase node, as a tree and without its
// declarations, built from the node: what the lowering asks of a body it has just made
// (is a parameter always evaluated, is a value cheap) it asks of this tree, not of text.

const FORM = new WeakMap<Node, Sx>();
const TPL = new Map<string, Sx>();

// A template of the printer's tables with the forms xs at its $0 to $9.
function tpl(t: string, xs: Sx[]): Sx {
  let tree = TPL.get(t);
  if (tree === undefined) {
    const read = sx_parse(t);
    if (read.length !== 1) throw new Error(`bend-emit-cl: the template ${t} is not one form`);
    TPL.set(t, (tree = undeclared(read[0]!)));
  }
  const fill = (f: Sx): Sx => {
    if (typeof f !== "string") return f.map(fill);
    if (/^\$\d$/.test(f)) return xs[Number(f[1])]!;
    if (/\$\d/.test(f)) throw new Error(`bend-emit-cl: the template ${t} has an argument inside the atom ${f}`);
    return f;
  };
  return fill(tree);
}

// A template's form less each (declare ...).
const undeclared = (f: Sx): Sx => (Array.isArray(f) ? f.filter((x) => !(Array.isArray(x) && x[0] === "declare")).map(undeclared) : f);

/** The node's form: what sx_parse reads of its text, less each (declare ...). */
export function formOf(n: Node): Sx {
  let f = FORM.get(n);
  if (f === undefined) FORM.set(n, (f = form(n)));
  return f;
}

function form(n: Node): Sx {
  switch (n.$) {
    case "Var":
      return n.v.hint;
    case "Lit": {
      const read = sx_parse(show(n));
      if (read.length !== 1) throw new Error(`bend-emit-cl: the literal ${show(n)} is not one form`);
      return read[0]!;
    }
    case "Prim": {
      const xs = n.args.map(formOf);
      switch (n.op) {
        case P.nil:
          return "nil";
        case P.and:
          return ["and", xs[0]!, xs[1]!];
        case P.or:
          return ["or", xs[0]!, xs[1]!];
        case P.if:
          return ["if", xs[0]!, xs[1]!, xs[2]!];
        case P.the:
          return ["the", xs[0]!, xs[1]!];
        case P.store:
          return ["bstr-store", xs[0]!];
        case P.natAdd:
          return ["nat-chk", ["+", xs[0]!, xs[1]!]];
        case P.f32Bits:
          return ["f32-from-bits", xs[0]!];
        case P.f32Read:
          return ["f32-read-raw", ["bstr->string", xs[0]!]];
        case P.natSub:
        case P.toWord:
        case P.wordTail:
        case P.wordHead:
        case P.bitsOf:
        case P.lt:
        case P.aref:
          return [n.op.slice(1), ...xs];
      }
      if (CUR_FORMS[n.op]) return tpl(CUR_FORMS[n.op]!, xs);
      const elem = n.elem;
      if (n.ty.k === "values" && PAIR_VALUES[n.op]) return tpl(PAIR_VALUES[n.op]!(elem ? (x) => `(the ${elem} ${x})` : (x) => x), xs);
      if (elem) return tpl(n.op === "array_get" ? `(array-get-as ${elem} $0 $1)` : n.op === "array_swap" ? `(array-swap-as ${elem} $0 $1 $2)` : `(make-tuple $0 (the ${elem} (aref $0 $1)))`, xs);
      return tpl(CL_OPERATIONS[n.op]!, xs);
    }
    case "Lam":
      return ["lambda", [n.params[0]!.hint], formOf(n.body)];
    case "Call":
      return [fnSym(n.def), ...n.args.map(formOf)];
    case "Apply":
      return ["funcall", formOf(n.f), ...n.args.map(formOf)];
    case "Make": {
      const xs = n.args.map(formOf);
      const native = CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f];
      if (native) return tpl(native[n.ctor]!.intr, xs);
      return xs.length === 0 ? ctorName(n.ctor, (s) => `+${s}+`) : [ctorName(n.ctor, (s) => `make-${s}`), ...xs];
    }
    case "Fill": {
      const into = formOf(n.into);
      const binds: Sx[] = [];
      const sets: Sx[] = [];
      n.args.forEach((arg, i) => {
        if (n.same?.[i]) return;
        const expr = formOf(arg);
        const v = typeof expr === "string" ? expr : `$u${binds.length}`;
        if (typeof expr !== "string") binds.push([v, expr]);
        const slot = clSlotSym(C.UNIT.ctors.get(n.ctor)!.fields[i]!.name);
        sets.push([ctorName(n.ctor, (s) => `${s}-${slot}`), into], v);
      });
      const body: Sx[] = sets.length ? [["setf", ...sets], into] : [into];
      return binds.length ? ["let", binds, ...body] : ["cl:progn", ...body];
    }
    case "Let": {
      const binds: Sx[] = [];
      let b: Node = n;
      do {
        binds.push([b.v.hint, formOf(b.val)]);
        b = b.body;
      } while (b.$ === "Let" && b.more);
      return ["let*", binds, formOf(b)];
    }
    case "Values":
      return ["values", ...n.vals.map(formOf)];
    case "BindValues":
      return ["multiple-value-bind", n.vars.map((v) => v.hint), formOf(n.val), formOf(n.body)];
    case "Fail":
      return ["error", '"bend: runtime fail-stop"'];
    case "Jump":
      // a round of the loop: the slots' names and the def it goes to are not in the form
      return ["cl:progn", ...(n.cell ? [cellLink(formOf(n.cell))] : []), ["cl:psetq", ...n.args.map(formOf)], ["cl:go", ":loop"]];
    case "Field": {
      const ty = readTy(n.ty);
      const typed = (read: Sx, any: boolean): Sx => (any && ty !== null ? ["the", ty, read] : read);
      const native = CL_OPTIMIZED[C.FL.book.ctrs[n.ctor]!.f];
      if (native) {
        const elim = native[n.ctor]!.elim![n.index]!;
        return typed(tpl(elim, [formOf(n.of)]), READS_ANY.test(elim));
      }
      const field = C.UNIT.ctors.get(n.ctor)!.fields[n.index]!;
      const slotTy = clTy(field.ty);
      return typed([ctorName(n.ctor, (s) => `${s}-${clSlotSym(field.name)}`), formOf(n.of)], !slotDeclared(slotTy) || slotTy !== ty);
    }
    case "Match": {
      const s = formOf(n.on);
      const last = n.arms.length - 1;
      if (last === 0) return formOf(n.arms[0]!.body);
      const test = (k: string): Sx => {
        const native = CL_OPTIMIZED[C.FL.book.ctrs[k]!.f];
        return native ? tpl(native[k]!.cond ?? "t", [s]) : [ctorName(k, (c) => `${c}-p`), s];
      };
      const lit = (bits: number, value: number): Sx => (bits >= 32 ? ["=", s, String(value)] : ["=", ["logand", s, String(2 ** bits - 1)], String(value)]);
      return ["cond", ...n.arms.map((a, i): Sx => [i === last || a.pat.k === "default" ? "t" : a.pat.k === "lit" ? lit(a.pat.bits!, a.pat.value) : test(a.pat.ctor), formOf(a.body)])];
    }
    default:
      throw new Error(`bend-emit-cl: no form for ${n.$}`);
  }
}

/** What a Jump of a Loop with cells does before it goes round: a cell holding e, linked behind the last cell or made the first. */
export function cellLink(e: Sx): Sx {
  return ["cl:let", [["$cell", ["cons", e, "nil"]]], ["cl:if", "$last", ["cl:setf", ["cl:cdr", "$last"], "$cell"], ["cl:setq", "$head", "$cell"]], ["cl:setq", "$last", "$cell"]];
}

/** A form sx_parse read, less each (declare ...) and with a loop's exits taken off: what formOf gives for the node it was printed from. */
export function formRead(f: Sx): Sx {
  if (typeof f === "string") return f;
  if (f[0] === "frame-loop") return formRead(frameLoopForm(f));
  if ((f[0] === "cl:return" || f[0] === "done") && f.length === 2) return formRead(f[1]!);
  if (f[0] === "again") return ["cl:progn", ["cl:psetq", ...f.slice(1).map(formRead)], ["cl:go", ":loop"]];
  if (f[0] === "collect") return cellLink(formRead(f[1]!));
  if (f[0] === "put-char" || f[0] === "put-string")
    return ["multiple-value-setq", ["$fb", "$fp"], [f[0] === "put-char" ? "bfwd-con" : "bfwd-append", "$fb", "$fp", formRead(f[1]!)]];
  if (f[0] === "cl:progn" && f.slice(1).some((x) => Array.isArray(x) && x[0] === "again"))
    return ["cl:progn", ...f.slice(1).flatMap((x) => Array.isArray(x) && x[0] === "again" ? (formRead(x) as Sx[]).slice(1) : [formRead(x)])];
  if (f[0] === "cl:psetq") return ["cl:psetq", ...f.slice(1).filter((_, i) => i % 2 === 1 && f[i] !== "$pc").map(formRead)];
  return f.filter((x) => !(Array.isArray(x) && x[0] === "declare")).map(formRead);
}
export function formSame(a: Sx, b: Sx): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.length === b.length && a.every((x, i) => formSame(x, b[i]!));
}
