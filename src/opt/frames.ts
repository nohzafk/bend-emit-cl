import { C } from "../context.ts";
import { report } from "../report.ts";
import { cursorCl } from "./cursor.ts";
import { FWD_PROG } from "./forward-string.ts";
import { PAIR_BINDERS, readBackWhy, sx_bound } from "./pairs.ts";
import { sx_parse } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
import { occIdent, replaceCalls, splitSexpArgs } from "./string-peel.ts";
// ---- Heap Frames: the text side ----
// The pass that makes a def that calls itself a loop is src/pass/loops.ts, on the IR, and
// src/codegen/print-frames.ts writes its loops. Here is what they and the text passes after them
// share: reading and laying out Lisp forms, the forms whose arguments are all evaluated
// (sx_call_head), and the pair result: a hole of a def declared to return a pair that reads $r only
// through tuple-fst and tuple-snd, never under a lambda or a thunk (it would run after the next frame
// has set them), and ends in a pair being made, seen through an inlined function that takes $r (as
// Bytes.concat.total's `concat.total.con` does), is written over two variables, $ra and $rb. The
// rest of the file is the String Peel Pass's walk over loops.

export function sx_flat(x: Sx): string {
  return typeof x === "string" ? x : `(${x.map(sx_flat).join(" ")})`;
}

export function sx_show(x: Sx, ind: number): string {
  if (typeof x === "string") return x;
  const flat = sx_flat(x);
  if (ind + flat.length <= 112 || x.length === 0) return flat;
  const head = x[0];
  let s = `(${typeof head === "string" ? head : sx_show(head, ind + 1)}`;
  let start = 1;
  if (typeof head === "string" && x.length > 1 && ["let*", "let", "cl:prog", "cl:lambda", "lambda", "cl:return", "cl:push"].includes(head)) {
    s += ` ${sx_show(x[1], ind + head.length + 2)}`;
    start = 2;
  }
  const pad = " ".repeat(ind + 2);
  for (let i = start; i < x.length; i++) s += `\n${pad}${sx_show(x[i], ind + 2)}`;
  return `${s})`;
}

export function sx_has(x: Sx, test: (atom: string) => boolean): boolean {
  return typeof x === "string" ? test(x) : x.some((y) => sx_has(y, test));
}

// x reads, sets or binds a variable whose name test accepts. A function's name
// at the head of a call is not a variable: the two never meet in Lisp.
function sx_has_var(x: Sx, test: (atom: string) => boolean): boolean {
  if (typeof x === "string") return test(x);
  if (x.length === 0) return false;
  const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
  if (h === "cond") return x.slice(1).some((c) => (typeof c === "string" ? test(c) : c.some((y) => sx_has_var(y, test))));
  if (["let", "let*", "multiple-value-bind", "lambda"].includes(h) && x.length >= 2 && sx_bound(x[1]).some(test)) return true;
  return x.some((y, i) => !(i === 0 && typeof y === "string") && sx_has_var(y, test));
}

// The heads whose arguments are all evaluated, each once, whenever the form is.
export function sx_call_head(h: Sx): boolean {
  if (typeof h !== "string") return false;
  if (h === "make-bthunk") return false;
  return h.startsWith("$") || h.startsWith("make-") || ["cons", "bforce", "+", "-", "*", "1+", "1-"].includes(h);
}

// The path to a call of f in e that is evaluated whenever e is: the last one, or null.
function sx_self_path(e: Sx, f: string): number[] | null {
  if (typeof e === "string" || e.length === 0) return null;
  if (e[0] === f) return [];
  if (e[0] === "the" && e.length === 3) {
    const p = sx_self_path(e[2], f);
    return p && [2, ...p];
  }
  if (!sx_call_head(e[0])) return null;
  for (let i = e.length - 1; i >= 1; i--) {
    const p = sx_self_path(e[i], f);
    if (p) return [i, ...p];
  }
  return null;
}

export function sx_count_calls(x: Sx, f: string): number {
  if (typeof x === "string") return 0;
  return (x[0] === f ? 1 : 0) + x.reduce((n: number, y) => n + sx_count_calls(y, f), 0);
}

// e with the node at path replaced; the node that was there.
function sx_swap(e: Sx, path: number[], by: Sx): [Sx, Sx] {
  if (path.length === 0) return [by, e];
  const list = e as Sx[];
  const [inner, was] = sx_swap(list[path[0]], path.slice(1), by);
  return [list.map((y, i) => (i === path[0] ? inner : y)), was];
}

// (the t e) with the declaration moved onto each value e can end in, when e
// branches or binds; else null.
function sx_the_in(t: Sx, e: Sx): Sx | null {
  if (typeof e === "string" || typeof e[0] !== "string") return null;
  const h = e[0].replace(/^cl:/, "");
  const on = (y: Sx): Sx => sx_the_in(t, y) ?? ["the", t, y];
  if ((h === "let" || h === "let*" || h === "progn") && e.length >= 3) return [...e.slice(0, -1), on(e.at(-1)!)];
  if (h === "if" && e.length === 4) return [e[0], e[1], on(e[2]), on(e[3])];
  if (h === "cond" && e.slice(1).every((c) => typeof c !== "string" && c.length >= 2))
    return [e[0], ...e.slice(1).map((c) => [...(c as Sx[]).slice(0, -1), on((c as Sx[]).at(-1)!)])];
  return null;
}

// A body that is not a loop yet, with each value it can end in wrapped in (cl:return ...).
export function sx_tails(x: Sx): Sx {
  if (typeof x !== "string" && typeof x[0] === "string") {
    const h = x[0].replace(/^cl:/, "");
    if (h === "the" && x.length === 3) {
      const d = sx_the_in(x[1], x[2]);
      if (d !== null) return sx_tails(d);
    }
    if ((h === "let" || h === "let*" || h === "progn") && x.length >= 3) return [...x.slice(0, -1), sx_tails(x.at(-1)!)];
    if (h === "if" && x.length === 4) return [x[0], x[1], sx_tails(x[2]), sx_tails(x[3])];
    if (h === "cond" && x.slice(1).every((c) => typeof c !== "string" && c.length >= 2))
      return [x[0], ...x.slice(1).map((c) => [...(c as Sx[]).slice(0, -1), sx_tails((c as Sx[]).at(-1)!)])];
  }
  return ["cl:return", x];
}

// The names x reads and does not bind itself, besides those in bound, in the
// order first read. A head is a function's name, not a variable's.
function sx_free(x: Sx, bound: Set<string>, out: string[]): void {
  if (typeof x === "string") {
    if (!bound.has(x) && !out.includes(x)) out.push(x);
    return;
  }
  if (x.length === 0) return;
  if (typeof x[0] !== "string") {
    for (const y of x) sx_free(y, bound, out);
    return;
  }
  const h = x[0].replace(/^cl:/, "");
  if (h === "quote" || h === "function" || h === "declare") return;
  if (h === "the" && x.length === 3) return sx_free(x[2], bound, out);
  if (h === "cond") {
    for (const c of x.slice(1)) sx_free(typeof c === "string" ? c : ["progn", ...c], bound, out);
    return;
  }
  if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
    const inner = new Set(bound);
    for (const b of x[1]) {
      if (typeof b !== "string") for (const y of b.slice(1)) sx_free(y, h === "let*" ? inner : bound, out);
      const n = typeof b === "string" ? b : b[0];
      if (typeof n === "string") inner.add(n);
    }
    for (const y of x.slice(2)) sx_free(y, inner, out);
    return;
  }
  if (h === "multiple-value-bind" && x.length >= 3) {
    sx_free(x[2], bound, out);
    const inner = new Set([...bound, ...sx_bound(x[1])]);
    for (const y of x.slice(3)) sx_free(y, inner, out);
    return;
  }
  if (h === "lambda" && x.length >= 2) {
    const inner = new Set([...bound, ...sx_bound(x[1])]);
    for (const y of x.slice(2)) sx_free(y, inner, out);
    return;
  }
  for (const y of x.slice(1)) sx_free(y, bound, out);
}

// x binds n somewhere: let, let*, multiple-value-bind, lambda.
function sx_binds(x: Sx, n: string): boolean {
  if (typeof x === "string" || x.length === 0) return false;
  const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
  if (["let", "let*", "multiple-value-bind", "lambda"].includes(h) && x.length >= 2 && sx_bound(x[1]).includes(n)) return true;
  return x.some((y) => sx_binds(y, n));
}

// An inlined function of this file: its parameters, declarations and body.
export type FrameInline = { params: string[]; decls: Sx[]; body: Sx };

// e with each call of an inlined function that takes $r as one of its
// arguments replaced by that function's body, with $r in that parameter's place
// and the other arguments bound to theirs (a let: each is evaluated where the
// call evaluated it), as deep as such calls go, at most 4 levels; null when e
// has no such call.
export function sx_expand_r(e: Sx, inl: (f: string) => FrameInline | null, depth = 0): Sx | null {
  if (typeof e === "string" || depth >= 4) return null;
  if (typeof e[0] === "string") {
    const f = inl(e[0]);
    const args = e.slice(1);
    const at = args.indexOf("$r");
    if (f && f.params.length === args.length && at >= 0 && args.every((a, i) => i === at || !sx_has(a, (s) => s === "$r"))) {
      const p = f.params[at];
      if (!sx_binds(f.body, p) && !sx_has(f.body, (s) => s === "$r")) {
        const rename = (x: Sx): Sx => (typeof x === "string" ? (x === p ? "$r" : x) : x.map(rename));
        const binds = f.params.flatMap((q, i): Sx[] => (i === at ? [] : [[q, args[i]]]));
        // the declarations of the other parameters
        const decls = f.decls
          .map((d): Sx[] => [
            "declare",
            ...(d as Sx[]).slice(1).flatMap((s): Sx[] => {
              if (typeof s === "string") return [s];
              const lead = s[0] === "type" ? 2 : 1;
              const kept = s.filter((y, i) => i < lead || y !== p);
              return kept.length > lead ? [kept] : [];
            }),
          ])
          .filter((d) => d.length > 1);
        const body = rename(f.body);
        const out: Sx = binds.length ? ["let", binds, ...decls, body] : body;
        return sx_expand_r(out, inl, depth + 1) ?? out;
      }
    }
  }
  let changed = false;
  const out = e.map((y) => {
    const z = sx_expand_r(y, inl, depth);
    if (z === null) return y;
    changed = true;
    return z;
  });
  return changed ? out : null;
}

// e with each value it can end in handed to $ra and $rb by (cl:psetq $ra a $rb b):
// (make-tuple a b) gives a and b; $r leaves them as they are; any other value
// is read apart when any is true, else e gives null. A $r read whole anywhere
// else is sx_r_apart's to find.
export function sx_pair_into(e: Sx, any: boolean): Sx | null {
  if (e === "$r") return ["cl:progn"];
  if (typeof e !== "string" && typeof e[0] === "string") {
    const h = e[0].replace(/^cl:/, "");
    if (h === "make-tuple" && e.length === 3) return ["cl:psetq", "$ra", e[1], "$rb", e[2]];
    if (h === "the" && e.length === 3) return sx_pair_into(e[2], any);
    const last = (y: Sx[]): Sx[] | null => {
      const t = sx_pair_into(y.at(-1)!, any);
      return t === null ? null : [...y.slice(0, -1), t];
    };
    if ((h === "let" || h === "let*" || h === "progn" || h === "multiple-value-bind") && e.length >= 3) return last(e);
    if (h === "if" && e.length === 4) {
      const a = sx_pair_into(e[2], any);
      const b = sx_pair_into(e[3], any);
      return a && b && [e[0], e[1], a, b];
    }
    if (h === "cond" && e.slice(1).every((c) => typeof c !== "string" && c.length >= 2)) {
      const cs = e.slice(1).map((c) => last(c as Sx[]));
      return cs.every((c) => c !== null) ? [e[0], ...(cs as Sx[])] : null;
    }
  }
  if (!any) return null;
  return ["let", [["$rp", e]], ["cl:psetq", "$ra", ["tuple-fst", "$rp"], "$rb", ["tuple-snd", "$rp"]]];
}

// The forms whose body can run later than the form itself: a closure made there
// would read $ra and $rb after the frame's psetq has given them the next pair.
const SX_DEFERS = new Set(["lambda", "make-bthunk", "function", "quote", "flet", "labels"]);

// e with (tuple-fst $r) and (tuple-snd $r) read as $ra and $rb; null if e reads
// $r any other way, or reads it in a form that can run later (SX_DEFERS).
export function sx_r_apart(e: Sx): Sx | null {
  if (e === "$r") return null;
  if (typeof e === "string") return e;
  if (typeof e[0] === "string" && SX_DEFERS.has(e[0].replace(/^cl:/, ""))) return sx_has(e, (s) => s === "$r") ? null : e;
  if (e.length === 2 && (e[0] === "tuple-fst" || e[0] === "tuple-snd")) {
    let v = e[1];
    while (typeof v !== "string" && v.length === 2 && (v[0] === "bforce" || v[0] === "bpass" || v[0] === "beager")) v = v[1];
    if (v === "$r") return e[0] === "tuple-fst" ? "$ra" : "$rb";
  }
  const out: Sx[] = [];
  for (const y of e) {
    const z = sx_r_apart(y);
    if (z === null) return null;
    out.push(z);
  }
  return out;
}

// For the report. A candidate: a defun of a def's text that calls itself where the call is
// not a jump (a loop's rounds are jumps already).
/** The inlined functions of the def texts, each read when first asked for: a hole that calls one is read through it. */
export function frameInlines(defTexts: string[]): (f: string) => FrameInline | null {
  const inlText = new Map<string, string>();
  for (const def of defTexts) {
    const at = def.search(/^\(defun /m);
    if (at < 0) continue;
    for (const m of def.slice(0, at).matchAll(/^\(declaim \(inline (\S+)\)\)$/gm)) inlText.set(m[1]!, def.slice(at));
  }
  const inlRead = new Map<string, FrameInline | null>();
  return (f) => {
    if (inlRead.has(f)) return inlRead.get(f)!;
    let out: FrameInline | null = null;
    const text = inlText.get(f);
    const forms = text === undefined ? [] : sx_parse(text);
    const form = forms[0];
    if (forms.length === 1 && typeof form !== "string" && form![0] === "defun" && form![1] === f && typeof form![2] !== "string") {
      const params = form![2] as Sx[];
      let rest = form!.slice(3);
      const decls: Sx[] = [];
      while (rest.length > 1 && typeof rest[0] !== "string" && rest[0]![0] === "declare") {
        decls.push(rest[0]!);
        rest = rest.slice(1);
      }
      if (rest.length === 1 && params.every((p) => typeof p === "string" && !p.startsWith("&"))) out = { params: params as string[], decls, body: rest[0]! };
    }
    inlRead.set(f, out);
    return out;
  };
}

// Rewrite only reads of p in expression positions. A string or a quote is
// data, and any other use of p (including shadowing it) rules out the twin.
function peelReader(body: Sx[], p: string): Sx[] | null {
  let head = false;
  let safe = true;
  const readsP = (a: string) => a.toLowerCase() === p;
  const opaque = (x: Sx): Sx => {
    if (sx_has(x, readsP)) safe = false;
    return x;
  };
  const idx = ["the", "fixnum", `${p}_i`];
  const walk = (x: Sx): Sx => {
    if (typeof x === "string" || x.length === 0) return opaque(x);
    const [op, ...args] = x;
    if (typeof op !== "string") return opaque(x);
    const h = op.toLowerCase().replace(/^(?:cl|common-lisp)::?/, "");
    if (h === "quote") return x;
    if (h === "prog") safe = false;
    if (h === "function" || h === "declare" || h === "case" || h === "typecase" || PAIR_BINDERS.has(h)) return opaque(x);
    if (x.length === 2 && x[1] === p) {
      if (op === "bstr-empty-p") return [">=", idx, ["the", "fixnum", `${p}_len`]];
      if (op === "bstr-head") {
        head = true;
        return ["char-code", ["schar", ["the", "bend-str", p], idx]];
      }
    }
    if (h === "cond") return [op, ...args.map((cl) => typeof cl === "string" ? opaque(cl) : cl.map(walk))];
    if (h === "let" || h === "let*") {
      const binds = args[0];
      if (!Array.isArray(binds)) return opaque(x);
      return [op, binds.map((b) => Array.isArray(b) && b.length === 2 && typeof b[0] === "string" ?
        [opaque(b[0]), walk(b[1])] : opaque(b)), ...args.slice(1).map(walk)];
    }
    // These start with a type, a binding list, or a block name, not an expression.
    if (["the", "lambda", "multiple-value-bind", "block", "return-from"].includes(h) && args.length > 0)
      return [op, opaque(args[0]), ...args.slice(1).map(walk)];
    return [opaque(op), ...args.map(walk)];
  };
  const peeled = body.map(walk);
  return safe && head ? peeled : null;
}

export function peelCl(defTexts: string[]): string[] {
  // Pass 1: Identify head-only readers `(defun $f (p0 p1 ...) body)`
  const readers = new Map<string, number>();
  const readerPos = new Map<string, number>();
  const outPass1: string[] = [];

  for (const def of defTexts) {
    outPass1.push(def);
    if (!def.includes("bstr-head")) continue;
    const forms = sx_parse(def, true);
    if (!forms) continue;
    const f = forms.at(-1);
    if (!Array.isArray(f) || f[0] !== "defun" || !forms.slice(0, -1).every((x) => Array.isArray(x) && x[0] === "declaim")) continue;
    const [, fname, params, ...body] = f;
    if (typeof fname !== "string" || !/^\$[a-z0-9_]+$/.test(fname) || !Array.isArray(params) ||
        !params.every((p): p is string => typeof p === "string" && /^[a-z_$][a-z0-9_$-]*$/.test(p))) continue;

    for (let k = 0; k < params.length; k++) {
      const p = params[k];
      const peeledBody = peelReader(body, p);
      if (!peeledBody) continue;

      readers.set(fname, k);
      readerPos.set(fname, outPass1.length);
      const peeledParams = [...params, `${p}_i`, `${p}_len`].join(" ");
      outPass1.push(
        `(declaim (inline ${fname}$peel))\n(defun ${fname}$peel (${peeledParams})\n` +
        peeledBody.map((x) => `  ${sx_show(x, 2)}`).join("\n") + ")\n",
      );
      break;
    }
  }

  // Pass 2: Rewrite tail-call walkers `(defun $g ($0 $1 ...) (cl:prog () :loop ...))`
  const outPass2 = outPass1.map((def, myPos) => {
    // a loop as emitted, or as fwdCl makes one, with its buffer in the prog's variables
    if (!def.includes("(cl:prog ()\n   :loop\n") && !def.includes(FWD_PROG)) return def;
    const m = def.match(/^((?:\(declaim [^\n]+\)\n)*)\(defun (\$[a-z0-9_]+) \(([^)]*)\)\n((?:  \(declare [^\n]+\)\n)*)  \(cl:prog (\(\)|\(\(\$fb ""\) \(\$fp 0\)\)\n   \(declare [^\n]+\))\n   :loop\n([\s\S]*)\)\)\n$/);
    if (!m) return def;
    const [, declPrefix, fname, paramStr, decls, progHead, loopBody] = m;
    // Pass 2 scans raw text. Ignore plain strings for this check only: they
    // cannot look like calls or generated identifiers. Leave any body with
    // ambiguous literal or reader syntax untouched for the structural pass.
    const scanText = loopBody.replace(/"[^"\\()$_]*"/g, "");
    if (/["'`,;|\\]|#(?!x[+-]?[\da-f]+(?=[\s()]|$))|\(\s*(?:[\w-]+::?)?quote(?=[\s()]|$)/i.test(scanText)) return def;
    const params = paramStr.trim().split(/\s+/).filter(Boolean);
    const activeReaders = [...readers].filter(([rf]) => (readerPos.get(rf) ?? Infinity) < myPos);

    for (const v of params) {
      const aliasMatch = loopBody.match(
        new RegExp(`\\((_[a-z0-9_]+) ${v.replace("$", "\\$")}\\)`),
      );
      if (!aliasMatch) continue;
      const P = aliasMatch[1];
      const tailMatch = loopBody.match(
        new RegExp(`\\((_[a-z0-9_]+) \\(bstr-tail ${P}\\)\\)`),
      );
      if (!tailMatch) continue;
      const T = tailMatch[1];

      const emptyForm = `(bstr-empty-p ${P})`;
      const headForm = `(bstr-head ${P})`;
      const tailForm = `(bstr-tail ${P})`;

      // Verify P is only used in alias binding + empty/head/tail, or returned as it is
      const retForm = `(cl:return ${P})`;
      const afterP = loopBody
        .replace(aliasMatch[0], "")
        .split(emptyForm)
        .join("")
        .split(headForm)
        .join("")
        .split(tailForm)
        .join("")
        .split(retForm)
        .join("");
      if (occIdent(afterP, P) !== 0) continue;

      // Verify $v is only used in alias binding and psetq `$v T`
      const vEsc = v.replace("$", "\\$");
      const psetqAssignRe = new RegExp(`${vEsc} ${T}(?=[ )])`, "g");
      const afterV = loopBody.replace(aliasMatch[0], "").replace(psetqAssignRe, "");
      if (occIdent(afterV, v) !== 0) continue;

      // Verify T is only used in psetq `$v T` and reader calls `($r ... T ...)`
      let testT = loopBody.replace(tailMatch[0], "").replace(psetqAssignRe, "");
      for (const [rf, rpos] of activeReaders) {
        testT = replaceCalls(testT, rf, (whole, argStr) => {
          const args = splitSexpArgs(argStr);
          return args[rpos] === T ? "" : whole;
        });
      }
      if (occIdent(testT, T) !== 0) continue;

      // Commit walker peel transformation!
      const vi = `${v}_i`;
      const vlen = `${v}_len`;
      const Pi = `${P}_i`;
      const Ti = `${T}_i`;

      let rewritten = loopBody;
      rewritten = rewritten.replace(aliasMatch[0], `(${Pi} ${vi})`);
      rewritten = rewritten.replace(tailMatch[0], `(${Ti} (the fixnum (1+ ${Pi})))`);
      rewritten = rewritten
        .split(tailForm)
        .join(`(bstr-slice-tail ${v} ${Pi} ${vlen})`)
        .split(emptyForm)
        .join(`(>= ${Pi} ${vlen})`)
        .split(headForm)
        .join(`(char-code (schar ${v} ${Pi}))`)
        .split(retForm)
        .join(`(cl:return (if (>= ${Pi} ${vlen}) "" (make-bstr-slice ${v} ${Pi} ${vlen})))`);

      for (const [rf, rpos] of activeReaders) {
        rewritten = replaceCalls(rewritten, rf, (whole, argStr) => {
          const args = splitSexpArgs(argStr);
          if (args[rpos] !== T) return whole;
          args[rpos] = v;
          return `(${rf}$peel ${args.join(" ")} ${Ti} ${vlen})`;
        });
      }

      rewritten = rewritten.replace(psetqAssignRe, `${vi} ${Ti}`);

      return (
        declPrefix +
        [
          `(defun ${fname} (${params.join(" ")})`,
          ...(decls ? [decls.trimEnd()] : []),
          // a slice is read in place, from its own position to its end: copying
          // it here would cost the rest of the text on every call
          `  (multiple-value-bind (${v} ${vi} ${vlen}) (bstr-span ${v})`,
          `    (declare (ignorable ${v}) (type bend-str ${v}) (type fixnum ${vi} ${vlen}))`,
          `    (cl:prog ${progHead.replace(/\n   /g, "\n     ")}`,
          `     :loop`,
          `${rewritten})))`,
          ``,
        ].join("\n")
      );
    }
    return def;
  });
  // Pass 3: the loops pass 2 left, whose string also goes to calls
  return cursorCl(outPass1, outPass2, readers);
}

