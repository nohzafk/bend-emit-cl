import { C } from "../context.ts";
import { report } from "../report.ts";
import { cursorCl } from "./cursor.ts";
import { FWD_PROG } from "./forward-string.ts";
import { PAIR_BINDERS, readBackWhy, sx_bound } from "./pairs.ts";
import { sx_parse } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
import { occIdent, replaceCalls, splitSexpArgs } from "./string-peel.ts";
// ---- Heap Frames Pass ----
// A Bend function that walks a list calls itself for the rest and then does
// something with the answer: `keep(ok, v, f(rest))`, `h <> f(rest)`. Emitted as
// it stands, that is one frame of the Lisp control stack for each element, and
// a thread's stack is a few megabytes. This pass keeps those frames on the
// heap instead. Where a function returns E and E holds a call to itself that
// is always evaluated, E is that call in a hole, E[$r]. The function pushes
// the values of the variables the hole reads (and, when it has more than one
// such site, the site's number on top) on a list of its own, `$k`, sets its
// parameters to the call's arguments and jumps to its start. Where it returns
// anything else, the value goes to `$r` and the function goes on at `:unwind`,
// which takes the frames off `$k`, the newest first: it pops the site's number,
// binds the hole's variables to the values pushed for them, and sets `$r` to
// the hole. The function is then a loop: its depth no longer follows its
// input, and a frame is one cons for each value its hole reads (one when it
// reads none) and one for the site's number.
//
// A function declared to return a pair whose every hole reads `$r` only
// through tuple-fst and tuple-snd, never under a lambda or a thunk (it would
// run after the next frame has set them), and ends in a pair being made, seen through
// an inlined function that takes `$r` (as Bytes.concat.total's
// `concat.total.con` does), carries the pair in two variables, `$ra` and `$rb`,
// and makes one tuple at the end instead of one for each frame.
//
// A hole that reads a name that looks like a local the pass did not see bound
// keeps a closure: its frame holds `(cl:lambda ($r) E[$r])`, called there.
//
// It is sound because the code is pure: the other arguments of E are now
// evaluated after the inner call and not before it, which nothing can observe.
// A self-call that is not always evaluated (under a thunk, a lambda, cond, if,
// and, or) stays a call.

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
function sx_call_head(h: Sx): boolean {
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
type FrameInline = { params: string[]; decls: Sx[]; body: Sx };

// e with each call of an inlined function that takes $r as one of its
// arguments replaced by that function's body, with $r in that parameter's place
// and the other arguments bound to theirs (a let: each is evaluated where the
// call evaluated it), as deep as such calls go, at most 4 levels; null when e
// has no such call.
function sx_expand_r(e: Sx, inl: (f: string) => FrameInline | null, depth = 0): Sx | null {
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
function sx_pair_into(e: Sx, any: boolean): Sx | null {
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
function sx_r_apart(e: Sx): Sx | null {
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
function framesCands(def: string): string[] {
  if (!C.REPORTING) return [];
  return sx_parse(def).flatMap((f) =>
    typeof f !== "string" && f[0] === "defun" && typeof f[1] === "string" && f[1].startsWith("$") && sx_count_calls(f, f[1]) > 0 ? [f[1]] : [],
  );
}

export function unwindCl(defTexts: string[], leave: (def: string) => boolean = () => false): string[] {
  C.FRAMES_REPORT = [];
  const skip = (def: string, why: string): string => {
    for (const fn of framesCands(def)) report("frames", fn, `declined: ${why}`);
    return def;
  };
  const control = new Set(["cl:prog", "cl:return", "cl:go", "cl:block", "cl:return-from", "cl:loop", "cl:dolist", "cl:dotimes", "cl:tagbody"]);
  // the inlined functions, read when a hole calls one
  const inlText = new Map<string, string>();
  for (const def of defTexts) {
    const at = def.search(/^\(defun /m);
    if (at < 0) continue;
    for (const m of def.slice(0, at).matchAll(/^\(declaim \(inline (\S+)\)\)$/gm)) inlText.set(m[1], def.slice(at));
  }
  const inlRead = new Map<string, FrameInline | null>();
  const inl = (f: string): FrameInline | null => {
    if (inlRead.has(f)) return inlRead.get(f)!;
    let out: FrameInline | null = null;
    const text = inlText.get(f);
    const forms = text === undefined ? [] : sx_parse(text);
    const form = forms[0];
    if (forms.length === 1 && typeof form !== "string" && form[0] === "defun" && form[1] === f && typeof form[2] !== "string") {
      const params = form[2];
      let rest = form.slice(3);
      const decls: Sx[] = [];
      while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
        decls.push(rest[0]);
        rest = rest.slice(1);
      }
      if (rest.length === 1 && params.every((p) => typeof p === "string" && !p.startsWith("&"))) out = { params: params as string[], decls, body: rest[0] };
    }
    inlRead.set(f, out);
    return out;
  };
  return defTexts.map((def) => {
    if (leave(def)) return skip(def, "Forward String writes it as a loop over a buffer");
    const at = def.search(/^\(defun /m);
    if (at < 0) return def;
    if (def.indexOf("\n(defun ", at + 1) >= 0) return skip(def, readBackWhy.several(def));
    const forms = sx_parse(def.slice(at));
    if (forms.length !== 1) return skip(def, readBackWhy.body);
    const form = forms[0] as Sx[];
    const name = form[1];
    const params = form[2];
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return skip(def, readBackWhy.name);
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return skip(def, readBackWhy.lambdaList);
    if (sx_count_calls(form, name) === 0) return def;
    let rest = form.slice(3);
    let decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, readBackWhy.body);
    const body = rest[0];
    let inner: Sx;
    let args = params as string[];
    if (typeof body !== "string" && body[0] === "cl:prog" && body.length === 4 && body[2] === ":loop" && (body[1] as Sx[]).length === 0) {
      inner = body[3];
      if (sx_has(inner, (a) => control.has(a) && a !== "cl:return" && a !== "cl:go"))
        return skip(def, "its loop holds a form the pass does not follow: another loop, a block, or a jump other than to its start");
    } else {
      // not a loop yet: the parameters become $0.., read through a binding made anew each time round
      if (sx_has(body, (a) => control.has(a) || /^\$\d+$/.test(a)))
        return skip(def, "its body holds a loop, a jump, or a name ($0, $1, ...) the pass gives the loop's parameters");
      args = args.map((_, i) => `$${i}`);
      const renamed = new Map((params as string[]).map((p, i) => [p, `$${i}`]));
      const rename = (x: Sx): Sx => (typeof x === "string" ? (renamed.get(x) ?? x) : x.map(rename));
      decls = decls.map(rename);
      inner = ["let*", (params as string[]).map((p, i) => [p, `$${i}`]), sx_tails(body)];
    }
    // the pass's own names: an expression that reads one is left as it is. Its
    // variables are $-names and the emitter's are _-names; a $-name it emits
    // otherwise is a function's, which only a head can hold (sx_has_var).
    const own = (e: Sx): boolean => sx_has_var(e, (a) => /^\$\d+$/.test(a) || ["$r", "$k", "$ra", "$rb", "$rp", "$c"].includes(a));
    // a frame: what is pushed (the hole's variables, or a closure) and the hole
    type Frame = { vals: Sx[]; hole: Sx; closure: boolean };
    let frames: Frame[] = [];
    // the self-calls made a jump: those with a frame and those in tail position
    let heap = 0;
    let bad = false;
    // for the report: why a value the function returns, holding a call of itself, kept it a call
    let stays = new Set<string>();
    // more than one site: each frame has its site's number on top
    let many = false;
    // the function ends in e
    const end = (e: Sx): Sx => ["cl:progn", ["cl:setq", "$r", e], ["cl:go", ":unwind"]];
    const site = (x: Sx[], scope: Set<string>): Sx => {
      if (x.length !== 2) {
        bad = true;
        return x;
      }
      // (the t (f ..)) of f's own call declares what f's ftype already says
      const e = typeof x[1] !== "string" && x[1][0] === "the" && x[1].length === 3 && sx_self_path(x[1][2], name)?.length === 0 ? x[1][2] : x[1];
      const path = sx_self_path(e, name);
      if (path === null || own(e)) {
        if (C.REPORTING && sx_count_calls(e, name) > 0)
          stays.add(
            path === null
              ? "a call of itself in a value it returns is under a form the pass does not know to evaluate it: a lambda, a thunk, a test, or a call other than of a def, a constructor, cons or arithmetic"
              : "a value it returns around its call of itself reads a name the pass gives its own variables ($0, $r, $k, ...)",
          );
        return end(e);
      }
      const [hole, call] = sx_swap(e, path, "$r");
      if ((call as Sx[]).length - 1 !== args.length) {
        if (C.REPORTING) stays.add("a call of itself in a value it returns has another number of arguments than it has parameters");
        return end(e);
      }
      heap++;
      const set: Sx[] = ["cl:psetq", ...args.flatMap((a, i) => [a, (call as Sx[])[i + 1]])];
      const jump: Sx[] = [set, ["cl:go", ":loop"]];
      if (path.length === 0) return ["cl:progn", ...jump];
      const free: string[] = [];
      sx_free(hole, new Set(["$r"]), free);
      // a name that looks like a local the walk did not see bound: the closure finds it
      const closure = free.some((a) => !scope.has(a) && /^(_|\$[A-Za-z])/.test(a));
      const vals: Sx[] = closure ? [["cl:lambda", ["$r"], hole]] : free.filter((a) => scope.has(a));
      const tag = frames.length;
      frames.push({ vals, hole, closure });
      const pushes: Sx[] = (vals.length || many ? vals : ["nil"]).map((v) => ["cl:push", v, "$k"]);
      if (many) pushes.push(["cl:push", String(tag), "$k"]);
      return ["cl:progn", ...pushes, ...jump];
    };
    // scope: the names bound where x is
    const walk = (x: Sx, scope: Set<string>): Sx => {
      if (typeof x === "string") return x;
      if (x[0] === "cl:return") return site(x, scope);
      const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
      if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
        const inner = new Set(scope);
        const binds = x[1].map((b) => {
          const out = typeof b === "string" ? b : b.map((y, i) => (i === 0 ? y : walk(y, h === "let*" ? inner : scope)));
          const n = typeof b === "string" ? b : b[0];
          if (typeof n === "string") inner.add(n);
          return out;
        });
        return [x[0], binds, ...x.slice(2).map((y) => walk(y, inner))];
      }
      if ((h === "multiple-value-bind" || h === "lambda") && x.length >= 2) {
        const inner = new Set([...scope, ...sx_bound(x[1])]);
        return x.map((y, i) => (i < 2 ? y : walk(y, h === "multiple-value-bind" && i === 2 ? scope : inner)));
      }
      return x.map((y) => walk(y, scope));
    };
    let out = walk(inner, new Set(args));
    if (frames.length > 1) {
      frames = [];
      heap = 0;
      many = true;
      stays = new Set();
      out = walk(inner, new Set(args));
    }
    if (bad) return skip(def, "a value it returns is not one form");
    if (heap === 0) {
      const why = stays.size > 0 ? [...stays].join("; ") : "no value it returns holds a call of itself: each call's result is bound to a name or tested first";
      return skip(def, why);
    }
    const kept = frames.filter((f) => f.closure).length;
    let loop: Sx;
    let pair = false;
    if (frames.length === 0) {
      // no frame: $k stays nil, and bunwind hands back the value as it is
      const ends = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        const [h, s, g] = x;
        if (h === "cl:progn" && x.length === 3 && typeof s !== "string" && s[0] === "cl:setq" && s[1] === "$r" && typeof g !== "string" && g[1] === ":unwind")
          return ["cl:return", ["bunwind", "$k", s[2]]];
        return x.map(ends);
      };
      loop = ["cl:prog", [["$k", "nil"]], ":loop", ends(out)];
    } else {
      // a pair result, when every hole reads $r apart and ends in a pair being made
      const ftype = def.slice(0, at).match(/^\(declaim \(ftype \(function \(.*\) (\S+|\(values (\S+) &optional\))\) (\S+)\)\)$/m);
      const pairRet = ftype !== null && ftype[3] === name && (ftype[1] === "tuple" || ftype[2] === "tuple");
      const apart = (h: Sx): Sx | null => {
        const into = sx_pair_into(h, false);
        return into && sx_r_apart(into);
      };
      const holes: Sx[] = [];
      if (pairRet && kept === 0) {
        for (const f of frames) {
          const expanded = sx_expand_r(f.hole, inl);
          const h = apart(f.hole) ?? (expanded && apart(expanded));
          if (h === null) break;
          holes.push(h);
        }
      }
      pair = pairRet && kept === 0 && holes.length === frames.length;
      // a value the function ends in, handed to $ra and $rb
      const ret = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        const [h, s, g] = x;
        if (h === "cl:progn" && x.length === 3 && typeof s !== "string" && s[0] === "cl:setq" && s[1] === "$r" && typeof g !== "string" && g[1] === ":unwind")
          return ["cl:progn", sx_pair_into(s[2], true)!, g];
        return x.map(ret);
      };
      if (pair) out = ret(out);
      const step = (f: Frame, i: number): Sx => {
        const fill: Sx = pair ? holes[i] : ["cl:setq", "$r", f.closure ? ["cl:funcall", ["cl:the", "cl:function", "$c"], "$r"] : f.hole];
        const names = f.closure ? ["$c"] : (f.vals as string[]);
        if (names.length === 0) return many ? fill : ["cl:progn", ["cl:pop", "$k"], fill];
        return ["let*", [...names].reverse().map((v) => [v, ["cl:pop", "$k"]]), fill];
      };
      const unwind: Sx = many
        ? ["cl:case", ["cl:pop", "$k"], ...frames.map((f, i) => [i === frames.length - 1 ? "cl:t" : String(i), step(f, i)])]
        : step(frames[0], 0);
      const vars: Sx[] = pair ? [["$k", "nil"], ["$ra", "nil"], ["$rb", "nil"]] : [["$k", "nil"], ["$r", "nil"]];
      const result: Sx = pair ? ["make-tuple", "$ra", "$rb"] : "$r";
      loop = ["cl:prog", vars, ":loop", out, ":unwind", ["cl:when", ["cl:null", "$k"], ["cl:return", result]], unwind, ["cl:go", ":unwind"]];
    }
    const text = `(defun ${name} (${args.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(loop, 2)})\n`;
    C.FRAMES_REPORT.push([name, heap, sx_count_calls(out, name), kept, pair]);
    report(
      "frames",
      name,
      `applied, calls of itself: ${heap} on the heap (${kept} as closures), ${sx_count_calls(out, name)} on the stack${pair ? ", the pair result carried as two values" : ""}`,
    );
    return def.slice(0, at) + text;
  });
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

