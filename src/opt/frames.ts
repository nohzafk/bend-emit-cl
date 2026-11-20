import { readBackWhy, sx_bound } from "./pairs.ts";
import { sx_parse } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- Heap Frames: the text side ----
// The pass that makes a def that calls itself a loop is src/pass/loops.ts, on the IR, and
// src/codegen/print-frames.ts writes its loops. These helpers lay out Lisp forms and recognize
// forms whose arguments all evaluate (sx_call_head). A hole of a def declared to return a pair that reads $r only
// through tuple-fst and tuple-snd, never under a lambda or a thunk (it would run after the next frame
// has set them), and ends in a pair being made, seen through an inlined function that takes $r (as
// Bytes.concat.total's `concat.total.con` does), is written over two variables, $ra and $rb.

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

// The heads whose arguments are all evaluated, each once, whenever the form is.
export function sx_call_head(h: Sx): boolean {
  if (typeof h !== "string") return false;
  if (h === "make-bthunk") return false;
  return h.startsWith("$") || h.startsWith("make-") || ["cons", "bforce", "+", "-", "*", "1+", "1-"].includes(h);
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
