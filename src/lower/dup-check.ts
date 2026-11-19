import { HUGE_BODY_LEN, INLINE_CALLER_MAX, INLINE_EXP_MAX, INLINE_MAX, hugeDecl, ifaceOf, isExtern, name_id, name_local } from "../codegen/naming.ts";
import { C } from "../context.ts";
import type { HTerm, Name, Of, Scope } from "../emit-cl.ts";
import { DEFPARAMS, thunkFree } from "../frontend/file.ts";
import { loop_of } from "../frontend/reach.ts";
import { ctr_flds, fun_of, intr_of, op_name, term_any, term_force, term_spine, term_strip, tld_of, ty_adt, ty_ann } from "../frontend/terms.ts";
import { inlineCallsIn } from "./arena.ts";
import { headOf, headParams, headParts } from "./heads.ts";
import { show, showArm } from "../codegen/print.ts";
import { formOf, formRead, formSame } from "../codegen/form.ts";
import { sx_parse, sx_strict } from "../opt/strictness.ts";
import { bodyMachine } from "./to-machine.ts";
import { Unsupported, bodyValues } from "./to-values.ts";
import { valuePasses } from "../pass/values.ts";
import type { PassNote } from "../pass/values.ts";
import type { Def, Mode, Node, Param } from "../ir/node.ts";
import { fresh, ref, varShow } from "../ir/node.ts";
import { nodeShow } from "../ir/dump.ts";
import { tyShow } from "../ir/types.ts";
import { appendFileSync } from "node:fs";
import { die } from "../emit-cl.ts";
import { clQuoteString, clTypeOf, identSet, scope_new, ty_data } from "./emit.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- @unsafe Duplication Check ----
// Bend lets an @unsafe def use a value of any kind more than once: its +
// binders form at any kind. The emitter updates a linear value in place
// (Array.set; the Cell Reuse Pass, here and in every module compiled apart with
// --iface), so a second use of a non-Data value could read what the first use
// wrote. An @unsafe def that may use a non-Data variable more than once on one
// path is refused; a def of Base that does is emitted as a function that
// signals (DUP_STUBS), so --base still builds.
// A use is an occurrence of the variable, a match on it, or, in a match arm,
// the variable rebuilt from the fields the arm bound: Bend's parser writes a
// later mention of a matched variable that way, a constructor whose span is
// that mention's. Uses add along a path and take the larger across the arms of
// a match and the two arms of Bool.pick, of which one runs. A use inside a
// lambda counts once: the closure that holds the value is linear itself, so
// using the closure twice is caught on the closure's own variable.
// A type is Data-kinded when the emitter's ty_data says so (an `is Data`
// datatype, scalars included) or Bend's kinding checks it at Kind(&2) (a type
// parameter declared Data, a meet, ...); any other type is not.


type DupUses = Map<number, number>;
type DupPos = { id: number; used: boolean };
type DupArm = { k: Name; scrut: number; n: number; fields: number[] };
type DupBnd = { id: number; k: Name; q: Bend.Quant; A: HTerm | null; ctx: Bend.Ctx; file?: Bend.File };

function dup_add(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.min(2, (o.get(i) ?? 0) + n));
  return o;
}

function dup_join(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.max(o.get(i) ?? 0, n));
  return o;
}

function dup_same(a?: Bend.Span, b?: Bend.Span): boolean {
  return a !== undefined && b !== undefined && a.file === b.file && a.beg === b.beg && a.end === b.end;
}

// True for a type Bend may copy, in the context ctx at depth d.
function dup_data(A: HTerm | null, ctx: Bend.Ctx, d: number, def: Name): boolean {
  if (A === null) return false;
  if (ty_data(A)) return true;
  try {
    Bend.term_check(C.FL.book, { t: Bend.Ref(def), n: 0, def, qs: [] }, A, Bend.None(), Bend.Typ(Bend.Qua(Bend.Many())), ctx, d);
    return true;
  } catch {
    return false;
  }
}

function dup_tele(ty: HTerm | null): Of<"All"> | null {
  if (ty === null) return null;
  try {
    return Bend.tele_open(C.FL.book, ty);
  } catch {
    return null;
  }
}

// Why the @unsafe def k may not be emitted: a non-Data variable it may use
// more than once on one path; null when there is none.
export function dup_check(k: Name): string | null {
  const h = fun_of(k).h;
  if (h === null) return null;
  let next = 0;
  const bnds: DupBnd[] = [];
  const names: Name[] = [];
  const alias = new Map<number, number>();
  // "<ctor>|<field binders>" -> the binder the arm that bound those fields matched
  const arms = new Map<string, number>();
  const id = (i: number) => alias.get(i) ?? i;
  const one = (i: number): DupUses => new Map([[id(i), 1]]);
  const none = (): DupUses => new Map();
  const bind = (x: Name, q: Bend.Quant, A: HTerm | null, ctx: Bend.Ctx, s?: Bend.Span): [HTerm, Bend.Ctx, number] => {
    const i = next++;
    names[i] = x;
    bnds.push({ id: i, k: x, q, A, ctx, file: s?.file });
    return [Bend.Var(x, i), A === null ? ctx : Bend.ctx_bind(ctx, i, q, x, A), i];
  };
  // a new binder fills the first arm still binding fields, innermost first
  const fill = (pend: DupArm[], i: number): DupArm[] => {
    const j = pend.findIndex((a) => a.fields.length < a.n);
    if (j < 0) return pend;
    const a = { ...pend[j], fields: [...pend[j].fields, i] };
    if (a.fields.length === a.n) arms.set(a.k + "|" + a.fields.join(","), a.scrut);
    return pend.map((b, m) => (m === j ? a : b));
  };
  // the binder whose rebuilt value t is (every node spanning the mention s), or null
  const rebuilt = (t: HTerm, s: Bend.Span): number | null => {
    const x = term_strip(t);
    if (x.$ === "Var") return dup_same(x.s, s) && names[x.i] !== undefined ? id(x.i) : null;
    if (x.$ !== "Ctr" || !dup_same(x.s, s)) return null;
    const ids = x.x.map((y) => rebuilt(y, s));
    if (ids.some((i) => i === null)) return null;
    return arms.get(x.k + "|" + ids.join(",")) ?? null;
  };
  const walk = (t0: HTerm, ty: HTerm | null, ctx: Bend.Ctx, pos: DupPos | null, pend: DupArm[]): DupUses => {
    let t = term_force(t0);
    while (t.$ === "Ann" || t.$ === "Rwt") {
      if (t.$ === "Ann") ty = t.T;
      t = term_force(t.$ === "Ann" ? t.x : t.f);
    }
    // a term other than a lambda or a match, put where a binder is taken, is applied to it
    const at = (u: DupUses) => (pos === null ? u : dup_add(u, one(pos.id)));
    switch (t.$) {
      case "Var":
        return at(t.i >= 0 && names[t.i] !== undefined ? one(t.i) : none());
      case "Lam": {
        const all = dup_tele(ty);
        const [x, c, i] = bind(t.k, all?.q ?? t.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
        if (pos !== null) alias.set(i, id(pos.id));
        return walk(t.f(x), all ? all.B(x) : null, c, null, pos === null ? fill(pend, i) : pend);
      }
      case "Mat": {
        let s: number;
        let c = ctx;
        let p = pend;
        let u = none();
        if (pos !== null) {
          s = id(pos.id);
          if (!pos.used) u = one(s);
        } else {
          const all = dup_tele(ty);
          [, c, s] = bind(all?.k ?? "_", all?.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
          p = fill(pend, s);
          u = one(s);
        }
        const n = C.FL.book.ctrs[t.k]?.n ?? 0;
        if (n === 0) arms.set(t.k + "|", s);
        const hu = walk(t.h, null, c, null, [{ k: t.k, scrut: s, n, fields: [] }, ...p]);
        const mu = walk(t.m, null, c, { id: s, used: true }, p);
        return dup_add(u, dup_join(hu, mu));
      }
      case "Efq":
        return pos !== null && !pos.used ? one(pos.id) : none();
      case "Let": {
        let u = none();
        let c = ctx;
        const xs = t.k.map((x, j) => {
          u = dup_add(u, walk(t.v[j], null, ctx, null, pend));
          const [v, c2] = bind(x, t.q[j], ty_ann(t.v[j]), c, t.s);
          c = c2;
          return v;
        });
        return at(dup_add(u, walk(t.f(xs), ty, c, null, pend)));
      }
      case "App": {
        const m = term_spine(t);
        const args = m.all.filter((_, j) => m.live[j]);
        if (m.t.$ === "Ref" && m.t.k === "Bool.pick" && args.length === 3) {
          const [c, a, b] = args.map((x) => walk(x, null, ctx, null, pend));
          return at(dup_add(c, dup_join(a, b)));
        }
        return at(args.reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), walk(m.h, null, ctx, null, pend)));
      }
      case "Ctr": {
        const r = t.s === undefined ? null : rebuilt(t, t.s);
        if (r !== null) return at(one(r));
        return at(ctr_flds(t).reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), none()));
      }
      default:
        return at(none());
    }
  };
  const uses = walk(h, tld_of(k).T, Bend.ctx_nil(), null, []);
  for (const b of bnds) {
    if (b.q.$ === "None" || (uses.get(b.id) ?? 0) < 2 || dup_data(b.A, b.ctx, next, k)) continue;
    const ns = Array.from({ length: next }, (_, i) => names[i] ?? "_");
    const T = b.A === null ? "unknown type" : Bend.term_show(Bend.term_lower(b.A, next), -1, ns, b.file);
    return `@unsafe def ${Bend.name_key(k)} uses ${b.k} (${T}) more than once: duplicating a non-Data value is not supported`;
  }
  return null;
}

// The def's body through the IR: Bend terms, the value phase, the machine phase. names: the def's scope after its parameters were named.
function bodyOf(k: Name, names: Scope, head: Def = headOf(k)): Node {
  try {
    // the value-phase body is over the def's own parameters and is made once: it does not depend on the round
    const own = headOf(k);
    let values = own.values;
    if (!values) {
      const lowered = bodyValues(k, own);
      const notes: PassNote[] = [];
      values = own.values = valuePasses(C.UNIT, own, lowered, notes);
      if (notes.length > 0) C.PASS_NOTES.set(k, notes);
      if (process.env.BEND_EMIT_IR_DUMP && values !== lowered) appendFileSync(process.env.BEND_EMIT_IR_DUMP, `(lowered ${JSON.stringify(Bend.name_key(k))} ${nodeShow(lowered)})\n`);
    }
    const machine = bodyMachine(k, head, values, own.params.map((p) => p.v), names);
    // BEND_EMIT_IR_DUMP=<file>: each body in both phases, appended each time it is lowered; before that, once, the
    // value-phase body as it was before the passes, where they changed it
    if (process.env.BEND_EMIT_IR_DUMP) appendFileSync(process.env.BEND_EMIT_IR_DUMP, `(body ${JSON.stringify(Bend.name_key(k))}\n  (:params${head.params.map((p) => ` (${varShow(p.v)} ${tyShow(p.v.ty)} ${p.mode})`).join("")})\n  (:values ${nodeShow(values)})\n  (:machine ${nodeShow(machine)}))\n`);
    return machine;
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return die(`${Bend.name_key(k)}: the lowering does not take ${e.message}`);
  }
}

/** With BEND_EMIT_IR_CHECK set: the node's form is what its text reads as, or the emit stops. */
export function formCheck(k: Name, node: Node, text: string): void {
  const read = sx_parse(text);
  if (read.length !== 1 || !formSame(formOf(node), formRead(read[0]!))) die(`${Bend.name_key(k)}: the form of a node is not what its text reads as: ${text}`);
}

export function cl_def(k: Name): string {
  if (intr_of(k)) return "";
  const sc = scope_new(k);
  const { live, ret } = fun_of(k);
  const loop = loop_of(k);
  const fname = name_id("$", k);
  const lzk = C.LAZY.get(k) ?? [];
  const paramTypes = live.map(([, , A], i) => (lzk[i] && !thunkFree(k, i) ? "t" : clTypeOf(A, false)));
  const retType = clTypeOf(ret, false);
  const ftypeDecl = `(declaim (ftype (function (${paramTypes.join(" ")}) (values ${retType} &optional)) ${fname}))\n`;
  headParts(k);
  const modes = (d: Name): Mode[] => {
    const lz = C.LAZY.get(d) ?? [];
    return fun_of(d).live.map((_, i) => (!lz[i] ? "strict" : thunkFree(d, i) ? "value" : "lazy"));
  };

  const stub = C.DUP_STUBS.get(k);
  if (stub !== undefined) {
    const params = live.map(([, x]) => name_local(sc, x));
    DEFPARAMS.set(k, params);
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))\n  ` : "";
    return `${ftypeDecl}(defun ${fname} (${params.join(" ")})\n  ${ig}(error ${clQuoteString("bend: " + stub)}))\n`;
  }

  if (loop.length === 0) {
    const params = live.map(([, x]) => name_local(sc, x));
    headParams(k, params, modes(k));
    DEFPARAMS.set(k, params);
    const node = bodyOf(k, sc);
    const body = show(node);
    C.ANALYSIS.set(k, { params, body: node });
    headOf(k).body = node;
    if (process.env.BEND_EMIT_IR_CHECK) formCheck(k, node, body);
    const { cost: addedCost, callees } = inlineCallsIn(body);
    const expCost = body.length + addedCost;
    // Never inline functions with forward/self callers (prevents style warnings
    // and non-tail mutual inline cycles), single-call lookup-table nodes in huge
    // units, or functions whose expanded body grows past INLINE_EXP_MAX.
    const ruled = !C.NO_INLINE.has(k);
    const doInline = ruled && !C.SINGLE_CALL.has(k) && body.length <= INLINE_MAX && expCost <= INLINE_EXP_MAX;
    if (doInline) C.INLINE_COST.set(fname, expCost);
    if (ruled && C.SINGLE_CALL.has(k)) C.TWIN_INLINE.add(fname);
    C.EXP_COST.set(fname, expCost);
    const inlineDecl = doInline ? `(declaim (inline ${fname}))\n` : "";
    const suppressInline = expCost > INLINE_CALLER_MAX && callees.length > 0;
    const huge = body.length > HUGE_BODY_LEN || expCost > INLINE_CALLER_MAX;

    const optDecl = huge ? hugeDecl() : "";
    const noInlineDecl = suppressInline ? `(declare (notinline ${callees.join(" ")}))\n  ` : "";
    const used = identSet(body);
    const unused = params.filter((p) => !used.has(p));
    const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))\n  ` : "";
    return `${ftypeDecl}${inlineDecl}(defun ${fname} (${params.join(" ")})\n  ${optDecl}${noInlineDecl}${ig}${body})\n`;
  }

  const myArity = fun_of(k).live.length;
  const maxArity = Math.max(...loop.map((d) => fun_of(d).live.length));
  const entryParams = [...Array(myArity).keys()].map((i) => `$${i}`);
  const extraBinds = [...Array(Math.max(0, maxArity - myArity)).keys()].map(
    (j) => `($${myArity + j} nil)`,
  );
  const pc = loop.length > 1;

  // Each def of a loop holds the whole loop, so an arm's parameters are variables of this def's copy of it.
  const armParams: Param[][] = [];
  const bodies: Node[] = [];
  const arms = loop.map((d, i) => {
    const fx: Scope = { def: d, fresh: new Map(), binds: [] };
    const ps = fun_of(d).live.map(([, x]) => name_local(fx, x));
    headParams(d, ps, modes(d));
    DEFPARAMS.set(d, ps);
    const mine: Def = { ...headOf(d), params: headOf(d).params.map((p) => ({ ...p, v: fresh(C.UNIT, p.v.hint, p.v.ty) })) };
    armParams.push(mine.params);
    const node = bodyOf(d, fx, mine);
    const letForm = showArm(ps, node, loop.length);
    C.ANALYSIS.set(d, { params: ps, body: node });
    bodies.push(node);
    if (process.env.BEND_EMIT_IR_CHECK) {
      // the arm's text also binds the parameters to the loop's slots, so the answers are compared
      const read = sx_parse(letForm);
      for (const p of ps) if (read.some((t) => sx_strict(t, p)) !== sx_strict(formOf(node), p)) die(`${Bend.name_key(d)}: the form of the body and its text differ on whether ${p} is always evaluated`);
    }
    return pc ? `      (${i}\n       ${letForm})` : `    ${letForm}`;
  });

  // the def's body: the loop entered at its own arm with its own parameters
  const head = headOf(k);
  head.body = { $: "Loop", arms: loop.map((_, i) => ({ params: armParams[i]!, body: bodies[i]! })), entry: loop.indexOf(k), inits: head.params.map((p) => (p.mode === "lazy" ? { $: "Pass", v: p.v, ty: p.v.ty } : ref(p.v))), ty: head.ret };

  const letVars = [`($pc ${loop.indexOf(k)})`, ...extraBinds].join(" ");
  const loopBody = pc
    ? `(let (${letVars})\n    (cl:prog ()\n     :loop\n      (cl:ecase $pc\n${arms.join("\n")})))`
    : `(cl:prog ()\n   :loop\n${arms[0]})`;

  const { cost: addedCost, callees } = inlineCallsIn(loopBody);
  const loopExpCost = loopBody.length + addedCost;
  C.EXP_COST.set(fname, loopExpCost);
  const suppressInline = loopExpCost > INLINE_CALLER_MAX && callees.length > 0;
  // A loop is where the time goes, and SBCL with compilation-speed above speed skips copy
  // propagation, local inlining and full constraint propagation, so a loop keeps the file's
  // policy up to INLINE_CALLER_MAX; HUGE_BODY_LEN is for generated tables, which run once.
  const huge = loopExpCost > INLINE_CALLER_MAX;
  const optDecl = huge ? hugeDecl() : "";
  const noInlineDecl = suppressInline ? `(declare (notinline ${callees.join(" ")}))\n  ` : "";

  return `${pc ? "" : ftypeDecl}(defun ${fname} (${entryParams.join(" ")})\n  ${optDecl}${noInlineDecl}${loopBody})\n`;
}

// ANSI Common Lisp external symbols (package-locked in SBCL)
export const CL_LOCKED_SYMBOLS = new Set([
  "abort", "abs", "acons", "acos", "acosh", "add-method", "adjoin", "adjust-array",
  "adjustable-array-p", "allocate-instance", "alpha-char-p", "alphanumericp", "and",
  "append", "apply", "apropos", "apropos-list", "aref", "arithmetic-error",
  "arithmetic-error-operands", "arithmetic-error-operation", "array", "array-dimension",
  "array-dimension-limit", "array-dimensions", "array-displacement", "array-element-type",
  "array-has-fill-pointer-p", "array-in-bounds-p", "array-rank", "array-rank-limit",
  "array-row-major-index", "array-total-size", "array-total-size-limit", "arrayp",

  "ash", "asin", "asinh", "assert", "assoc", "assoc-if", "assoc-if-not", "atan", "atanh",
  "atom", "base-char", "base-string", "bignum", "bit", "bit-and", "bit-andc1", "bit-andc2",
  "bit-eqv", "bit-ior", "bit-nand", "bit-nor", "bit-not", "bit-orc1", "bit-orc2",
  "bit-vector", "bit-vector-p", "bit-xor", "block", "boole", "boole-1", "boole-2",
  "boole-and", "boole-andc1", "boole-andc2", "boole-b", "boole-c1", "boole-c2",
  "boole-clr", "boole-eqv", "boole-ior", "boole-nand", "boole-nor", "boole-orc1",
  "boole-orc2", "boole-set", "boole-xor", "boolean", "both-case-p", "boundp", "break",
  "broadcast-stream", "broadcast-stream-streams", "built-in-class", "butlast", "byte",
  "byte-position", "byte-size", "caaaar", "caaadr", "caaar", "caadar", "caaddr", "caadr",
  "caar", "cadaar", "cadadr", "cadar", "caddar", "cadddr", "caddr", "cadr",
  "call-arguments-limit", "call-method", "call-next-method", "car", "case", "catch",
  "ccase", "cdaaar", "cdaadr", "cdaar", "cdadar", "cdaddr", "cdadr", "cdar", "cddaar",
  "cddadr", "cddar", "cdddar", "cddddr", "cdddr", "cddr", "cdr", "ceiling", "cell-error",
  "cell-error-name", "cerror", "change-class", "char", "char-code", "char-code-limit",
  "char-downcase", "char-equal", "char-greaterp", "char-int", "char-lessp", "char-name",
  "char-not-equal", "char-not-greaterp", "char-not-lessp", "char-upcase", "char/=",
  "char<", "char<=", "char=", "char>", "char>=", "character", "characterp", "check-type",
  "cis", "class", "class-name", "class-of", "clear-input", "clear-output", "close",
  "clrhash", "code-char", "coerce", "compilation-speed", "compile", "compile-file",
  "compile-file-pathname", "compiled-function", "compiled-function-p", "compiler-macro",
  "compiler-macro-function", "complement", "complex", "complexp", "compute-applicable-methods",
  "compute-restarts", "concatenate", "concatenated-stream", "concatenated-stream-streams",
  "cond", "condition", "conjugate", "cons", "consp", "constantly", "constantp", "continue",
  "control-error", "copy-alist", "copy-list", "copy-pprint-dispatch", "copy-readtable",
  "copy-seq", "copy-structure", "copy-symbol", "copy-tree", "cos", "cosh", "count",
  "count-if", "count-if-not", "ctypecase", "debug", "decf", "declaim", "declaration",
  "declare", "decode-float", "decode-universal-time", "defclass", "defconstant",
  "defgeneric", "define-compiler-macro", "define-condition", "define-method-combination",
  "define-modify-macro", "define-setf-expander", "define-symbol-macro", "defmacro",
  "defmethod", "defpackage", "defparameter", "defsetf", "defstruct", "deftype", "defun",
  "defvar", "delete", "delete-duplicates", "delete-file", "delete-if", "delete-if-not",
  "delete-package", "denominator", "deposit-field", "describe", "describe-object",
  "destructuring-bind", "digit-char", "digit-char-p", "directory", "directory-namestring",
  "disassemble", "division-by-zero", "do", "do*", "do-all-symbols", "do-external-symbols",
  "do-symbols", "documentation", "dolist", "dotimes", "double-float", "double-float-epsilon",
  "double-float-negative-epsilon", "dpb", "dribble", "dynamic-extent", "ecase",
  "echo-stream", "echo-stream-input-stream", "echo-stream-output-stream", "ed", "eighth",
  "elt", "encode-universal-time", "end-of-file", "endp", "enough-namestring",
  "ensure-directories-exist", "ensure-generic-function", "eq", "eql", "equal", "equalp",
  "error", "etypecase", "eval", "eval-when", "evenp", "every", "exp", "export", "expt",
  "extended-char", "fboundp", "fceiling", "fdefinition", "ffloor", "fifth", "file-author",
  "file-error", "file-error-pathname", "file-length", "file-namestring", "file-position",
  "file-stream", "file-string-length", "file-write-date", "fill", "fill-pointer", "find",
  "find-all-symbols", "find-class", "find-if", "find-if-not", "find-method", "find-package",
  "find-restart", "find-symbol", "finish-output", "first", "fixnum", "flet", "float",
  "float-digits", "float-precision", "float-radix", "float-sign", "floating-point-inexact",
  "floating-point-invalid-operation", "floating-point-overflow", "floating-point-underflow",
  "floatp", "floor", "fmakunbound", "force-output", "format", "formatter", "fourth",
  "fresh-line", "fround", "ftruncate", "ftype", "funcall", "function", "function-keywords",
  "function-lambda-expression", "functionp", "gcd", "generic-function", "gensym",
  "gentemp", "get", "get-decoded-time", "get-dispatch-macro-character", "get-internal-real-time",
  "get-internal-run-time", "get-macro-character", "get-output-stream-string", "get-properties",
  "get-setf-expansion", "get-universal-time", "getf", "gethash", "go", "graphic-char-p",
  "handler-bind", "handler-case", "hash-table", "hash-table-count", "hash-table-p",
  "hash-table-rehash-size", "hash-table-rehash-threshold", "hash-table-size",
  "hash-table-test", "host-namestring", "identity", "if", "ignorable", "ignore",
  "ignore-errors", "imagpart", "import", "in-package", "incf", "initialize-instance",
  "inline", "input-stream-p", "inspect", "integer", "integer-decode-float", "integer-length",
  "integerp", "interactive-stream-p", "intern", "internal-time-units-per-second",
  "intersection", "invalid-method-error", "invoke-debugger", "invoke-restart",
  "invoke-restart-interactively", "isqrt", "keyword", "keywordp", "labels", "lambda",
  "lambda-list-keywords", "lambda-parameters-limit", "last", "lcm", "ldb", "ldb-test",
  "ldiff", "least-negative-double-float", "least-negative-long-float",
  "least-negative-normalized-double-float", "least-negative-normalized-long-float",
  "least-negative-normalized-short-float", "least-negative-normalized-single-float",
  "least-negative-short-float", "least-negative-single-float", "least-positive-double-float",
  "least-positive-long-float", "least-positive-normalized-double-float",
  "least-positive-normalized-long-float", "least-positive-normalized-short-float",
  "least-positive-normalized-single-float", "least-positive-short-float",
  "least-positive-single-float", "length", "let", "let*", "lisp-implementation-type",
  "lisp-implementation-version", "list", "list*", "list-all-packages", "list-length",
  "listen", "listp", "load", "load-logical-pathname-translations", "load-time-value",
  "locally", "log", "logand", "logandc1", "logandc2", "logbitp", "logcount", "logeqv",
  "logical-pathname", "logical-pathname-translations", "logior", "lognand", "lognor",
  "lognot", "logorc1", "logorc2", "logtest", "logxor", "long-float", "long-float-epsilon",
  "long-float-negative-epsilon", "long-site-name", "loop", "loop-finish", "lower-case-p",
  "machine-instance", "machine-type", "machine-version", "macro-function", "macroexpand",
  "macroexpand-1", "macrolet", "make-array", "make-broadcast-stream", "make-concatenated-stream",
  "make-condition", "make-dispatch-macro-character", "make-echo-stream", "make-hash-table",
  "make-instance", "make-instances-obsolete", "make-list", "make-load-form",
  "make-load-form-saving-slots", "make-method", "make-package", "make-pathname",
  "make-random-state", "make-sequence", "make-string", "make-string-input-stream",
  "make-string-output-stream", "make-symbol", "make-synonym-stream", "make-two-way-stream",
  "makunbound", "map", "map-into", "mapc", "mapcan", "mapcar", "mapcon", "maphash",
  "mapl", "maplist", "mask-field", "max", "member", "member-if", "member-if-not", "merge",
  "merge-pathnames", "method", "method-combination", "method-combination-error",
  "method-qualifiers", "min", "minusp", "mismatch", "mod", "most-negative-double-float",
  "most-negative-fixnum", "most-negative-long-float", "most-negative-short-float",
  "most-negative-single-float", "most-positive-double-float", "most-positive-fixnum",
  "most-positive-long-float", "most-positive-short-float", "most-positive-single-float",
  "muffle-warning", "multiple-value-bind", "multiple-value-call", "multiple-value-list",
  "multiple-value-prog1", "multiple-value-setq", "multiple-values-limit", "name-char",
  "namestring", "nbutlast", "nconc", "next-method-p", "nil", "nintersection", "ninth",
  "no-applicable-method", "no-next-method", "not", "notany", "notevery", "notinline",
  "nreconc", "nreverse", "nset-difference", "nset-exclusive-or", "nstring-capitalize",
  "nstring-downcase", "nstring-upcase", "nsublis", "nsubst", "nsubst-if", "nsubst-if-not",
  "nsubstitute", "nsubstitute-if", "nsubstitute-if-not", "nth", "nth-value", "nthcdr",
  "null", "number", "numberp", "numerator", "nunion", "oddp", "open", "open-stream-p",
  "optimize", "or", "otherwise", "output-stream-p", "package", "package-error",
  "package-error-package", "package-name", "package-nicknames", "package-shadowing-symbols",
  "package-use-list", "package-used-by-list", "packagep", "pairlis", "parse-error",
  "parse-integer", "parse-namestring", "pathname", "pathname-device", "pathname-directory",
  "pathname-host", "pathname-match-p", "pathname-name", "pathname-type", "pathname-version",
  "pathnamep", "peek-char", "phase", "pi", "plusp", "pop", "position", "position-if",
  "position-if-not", "pprint", "pprint-dispatch", "pprint-exit-if-list-exhausted",
  "pprint-fill", "pprint-indent", "pprint-linear", "pprint-logical-block", "pprint-newline",
  "pprint-pop", "pprint-tab", "pprint-tabular", "prin1", "prin1-to-string", "princ",
  "princ-to-string", "print", "print-not-readable", "print-not-readable-object",
  "print-object", "print-unreadable-object", "probe-file", "proclaim", "prog", "prog*",
  "prog1", "prog2", "progn", "program-error", "progv", "provide", "psetf", "psetq",
  "push", "pushnew", "quote", "random", "random-state", "random-state-p", "rassoc",
  "rassoc-if", "rassoc-if-not", "ratio", "rational", "rationalize", "rationalp", "read",
  "read-byte", "read-char", "read-char-no-hang", "read-delimited-list", "read-from-string",
  "read-line", "read-preserving-whitespace", "read-sequence", "reader-error", "readtable",
  "readtable-case", "readtablep", "real", "realp", "realpart", "reduce", "reinitialize-instance",
  "rem", "remf", "remhash", "remove", "remove-duplicates", "remove-if", "remove-if-not",
  "remove-method", "remprop", "rename-file", "rename-package", "replace", "require",
  "rest", "restart", "restart-bind", "restart-case", "restart-name", "return",
  "return-from", "revappend", "reverse", "room", "rotatef", "round", "row-major-aref",
  "rplaca", "rplacd", "safety", "satisfies", "sbit", "scale-float", "schar", "search",
  "second", "sequence", "serious-condition", "set", "set-difference",
  "set-dispatch-macro-character", "set-exclusive-or", "set-macro-character",
  "set-pprint-dispatch", "set-syntax-from-char", "setf", "setq", "seventh", "shadow",
  "shadowing-import", "shared-initialize", "shiftf", "short-float", "short-float-epsilon",
  "short-float-negative-epsilon", "short-site-name", "signal", "signed-byte", "signum",
  "simple-array", "simple-base-string", "simple-bit-vector", "simple-bit-vector-p",
  "simple-condition", "simple-condition-format-arguments", "simple-condition-format-control",
  "simple-error", "simple-string", "simple-string-p", "simple-type-error", "simple-vector",
  "simple-vector-p", "simple-warning", "sin", "single-float", "single-float-epsilon",
  "single-float-negative-epsilon", "sinh", "sixth", "sleep", "slot-boundp", "slot-exists-p",
  "slot-makunbound", "slot-missing", "slot-unbound", "slot-value", "software-type",
  "software-version", "some", "sort", "space", "special", "special-operator-p", "speed",
  "sqrt", "stable-sort", "standard", "standard-char", "standard-char-p", "standard-class",
  "standard-generic-function", "standard-method", "standard-object", "step",
  "storage-condition", "store-value", "stream", "stream-element-type", "stream-error",
  "stream-error-stream", "stream-external-format", "streamp", "string", "string-capitalize",
  "string-downcase", "string-equal", "string-greaterp", "string-left-trim", "string-lessp",
  "string-not-equal", "string-not-greaterp", "string-not-lessp", "string-right-trim",
  "string-stream", "string-trim", "string-upcase", "string/=", "string<", "string<=",
  "string=", "string>", "string>=", "stringp", "structure", "structure-class",
  "structure-object", "style-warning", "sublis", "subseq", "subsetp", "subst", "subst-if",
  "subst-if-not", "substitute", "substitute-if", "substitute-if-not", "subtypep", "svref",
  "sxhash", "symbol", "symbol-function", "symbol-macrolet", "symbol-name", "symbol-package",
  "symbol-plist", "symbol-value", "symbolp", "synonym-stream", "synonym-stream-symbol",
  "t", "tagbody", "tailp", "tan", "tanh", "tenth", "terpri", "the", "third", "throw",
  "time", "trace", "translate-logical-pathname", "translate-pathname", "tree-equal",
  "truename", "truncate", "two-way-stream", "two-way-stream-input-stream",
  "two-way-stream-output-stream", "type", "type-error", "type-error-datum",
  "type-error-expected-type", "type-of", "typecase", "typep", "unbound-slot",
  "unbound-slot-instance", "unbound-variable", "undefined-function", "unexport", "unintern",
  "union", "unless", "unread-char", "unsigned-byte", "untrace", "unuse-package",
  "unwind-protect", "update-instance-for-different-class",
  "update-instance-for-redefined-class", "upgraded-array-element-type",
  "upgraded-complex-part-type", "upper-case-p", "use-package", "use-value",
  "user-homedir-pathname", "values", "values-list", "variable", "vector", "vector-pop",
  "vector-push", "vector-push-extend", "vectorp", "warn", "warning", "when",
  "wild-pathname-p", "with-accessors", "with-compilation-unit", "with-condition-restarts",
  "with-hash-table-iterator", "with-input-from-string", "with-open-file", "with-open-stream",
  "with-output-to-string", "with-package-iterator", "with-simple-restart", "with-slots",
  "with-standard-io-syntax", "write", "write-byte", "write-char", "write-line",
  "write-sequence", "write-string", "write-to-string", "y-or-n-p", "yes-or-no-p", "zerop",
]);

export function host_in(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "Nat"
    ? `(nat-in ${x})`
    : k === "F32"
      ? `(f32-round ${x})`
      : k === "String"
        ? `(str-in ${x})`
        : x;
}

export function host_out(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "String" ? `(bstr->string ${x})` : x;
}


// An F32 operation: one of the primitives on F32 (CL_OPERATIONS f32_*).
function f32Prim(k: Name): boolean {
  return Boolean(intr_of(k)) && op_name(k).startsWith("f32_");
}

// The defs among ks that can reach F32 work, through the calls and function
// values in their bodies: a def that does an F32 operation, that calls one of
// another package whose interface says it can (or does not say), or that
// calls one of these. Found by the least fixpoint over the call graph.
export function f32Work(ks: Name[]): Set<Name> {
  const own = new Set(ks);
  const work = new Set<Name>();
  const callers = new Map<Name, Name[]>();
  for (const k of ks) {
    let direct = false;
    term_any(fun_of(k).h!, (s) => {
      if (s.$ !== "Ref") return false;
      if (f32Prim(s.k)) direct = true;
      else if (intr_of(s.k)) return false;
      else if (own.has(s.k)) {
        const cs = callers.get(s.k) ?? [];
        cs.push(k);
        callers.set(s.k, cs);
      } else if (isExtern(s.k, "def")) {
        if (ifaceOf(s.k, "def")?.fns[s.k.slice(s.k.indexOf(":") + 1)]?.f32 !== false) direct = true;
      }
      return false;
    });
    if (direct) work.add(k);
  }
  const todo = [...work];
  while (todo.length > 0) {
    for (const c of callers.get(todo.pop()!) ?? []) {
      if (!work.has(c)) {
        work.add(c);
        todo.push(c);
      }
    }
  }
  return work;
}

// body, run with the float traps masked when the public function k can reach
// F32 work or takes an F32 from the host (f32-round of a double past the
// largest F32 overflows).
export function f32Entry(k: Name, body: string): string {
  const takes = fun_of(k).live.some(([, , A]) => ty_adt(A)?.k === "F32");
  return C.F32_WORK.has(k) || takes ? `(ieee-floats\n    ${body})` : body;
}

