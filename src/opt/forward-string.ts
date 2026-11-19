import { C } from "../context.ts";
import { forceTypesOf } from "../lower/heads.ts";
import { report, reportLocal } from "../report.ts";
import { sx_count_calls, sx_flat, sx_has, sx_show, sx_tails } from "./frames.ts";
import { readBackWhy } from "./pairs.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- Forward String Pass ----
// A function that returns a String made of characters and strings in front of
// a call to itself on the rest, `SCon{c, f(t)}` or `"&amp;" ++ f(t)`, is
// emitted as that: `(bstr-con c (bstr-store (f t)))`, one frame of the Lisp
// control stack and one rope node for each piece, so markdown's `clean` over a
// 300 KB document is 300,000 frames deep. This pass makes such a function a
// loop that writes the pieces forward into a buffer local to the call
// (bfwd-con, bfwd-append), sets its parameters to the call's arguments and
// jumps back; a return of a string with no call of the function joins the
// buffer in front of it (bfwd-done). Covered, at each value the function can
// end in: pieces in front of a direct call; pieces in front of a variable that
// a let* bound to such a form earlier on the same path (`+r = esc(t)` read in
// several arms), the binding becoming nothing, or temporaries for the parts it
// evaluated there, so each is evaluated where and as often as it was. A
// function whose call is read anywhere else, or that leaves a bound call
// unread on some path, stays as it is.


export const FWD_RUNTIME_SYMBOLS = ["bfwd-grow", "bfwd-con", "bfwd-append", "bfwd-done"];

export const CL_FWD_RUNTIME = `
;; A function that puts characters and strings in front of a call to itself
;; (see the Forward String Pass in the emitter) writes them in order into a
;; buffer, fb below fp, and joins the buffer in front of the string the last
;; round returns. The buffer starts empty, so a call that writes nothing
;; allocates nothing and returns that string as it is; joined, the string goes
;; through bstr-store, as bsb-done does.
(declaim (inline bfwd-grow bfwd-con))
(defun bfwd-grow (fb fp n)
  (declare (type bend-str fb) (type fixnum fp n))
  (if (<= (the fixnum (+ fp n)) (length fb))
      fb
      (let ((nb (make-string (max 16 (* 2 (length fb)) (the fixnum (+ fp n))) :element-type 'character)))
        (declare (type bend-str nb))
        (cl:replace nb fb :end2 fp)
        nb)))

(defun bfwd-con (fb fp c)
  (declare (type bend-str fb) (type fixnum fp c))
  (let ((fb (bfwd-grow fb fp 1)))
    (declare (type bend-str fb))
    (setf (schar fb fp) (bchar c))
    (values fb (the fixnum (1+ fp)))))

(defun bfwd-append (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (multiple-value-bind (str start end) (bstr-span s)
    (declare (type bend-str str) (type fixnum start end))
    (let* ((n (- end start))
           (fb (bfwd-grow fb fp n)))
      (declare (type fixnum n) (type bend-str fb))
      (cl:replace fb str :start1 fp :start2 start :end2 end)
      (values fb (the fixnum (+ fp n))))))

(defun bfwd-done (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (if (= fp 0) s (bstr-append (subseq fb 0 fp) (bstr-store s))))
`.trim();

export const FWD_PROG = `(cl:prog ((\$fb "") (\$fp 0))\n`;

// For the report. A candidate: a defun with a character or a string in front of a call of
// itself, (bstr-con c (f ..)) or (bstr-append s (f ..)), or of a name a let bound to a form
// that calls it.
function fwdCands(def: string): string[] {
  if (!C.REPORTING || (!def.includes("(bstr-con ") && !def.includes("(bstr-append "))) return [];
  const unthe = (e: Sx): Sx => (typeof e !== "string" && e[0] === "the" && e.length === 3 ? unthe(e[2]) : e);
  const out: string[] = [];
  for (const f of sx_parse(def)) {
    if (typeof f === "string" || f[0] !== "defun" || typeof f[1] !== "string" || !f[1].startsWith("$")) continue;
    const name = f[1];
    const callVars = new Set<string>();
    const binds = (x: Sx): void => {
      if (typeof x === "string") return;
      if ((x[0] === "let" || x[0] === "let*") && Array.isArray(x[1]))
        for (const b of x[1]) if (Array.isArray(b) && b.length === 2 && typeof b[0] === "string" && sx_count_calls(b[1], name) > 0) callVars.add(b[0]);
      x.forEach(binds);
    };
    binds(f);
    const rest = (e0: Sx): boolean => {
      let e = unthe(e0);
      if (typeof e !== "string" && e[0] === "bstr-store" && e.length === 2) e = unthe(e[1]);
      if (typeof e === "string") return callVars.has(e);
      return e[0] === name || ((e[0] === "bstr-con" || e[0] === "bstr-append") && e.length === 3 && rest(e[2]));
    };
    const find = (x: Sx): boolean => typeof x !== "string" && (((x[0] === "bstr-con" || x[0] === "bstr-append") && x.length === 3 && rest(x[2])) || x.some(find));
    if (find(f)) out.push(name);
  }
  return out;
}

export function fwdCl(defTexts: string[]): string[] {
  C.FWD_USED = false;
  return defTexts.map((def) => {
    let why: string | null = null;
    const out = fwdDef(def, (w) => {
      why ??= w;
    });
    if (out !== null) {
      C.FWD_USED = true;
      const fn = out.match(/^\(defun (\S+)/m)![1];
      report("fwd", fn, "applied, the pieces in front of its call of itself are written forward into a buffer, in a loop");
      return out;
    }
    if (why !== null) for (const fn of fwdCands(def)) report("fwd", fn, `declined: ${why}`);
    return def;
  });
}

// def as a loop that writes forward; null when it is not one, with the check that stopped it
// handed to no (for the report).
/** Whether Forward String rewrites `def`. Heap Frames leaves such a def to it: a buffer is cheaper than frames on the heap. */
export function fwdTakes(def: string): boolean {
  return fwdDef(def) !== null;
}

function fwdDef(def: string, no: (why: string) => void = () => {}): string | null {
  if (!def.includes("(bstr-con ") && !def.includes("(bstr-append ")) return null;
  const at = def.search(/^\(defun /m);
  if (at < 0) return null;
  if (def.indexOf("\n(defun ", at + 1) >= 0) return no(readBackWhy.several(def)), null;
  if (sx_unreadable(def)) return no(readBackWhy.unreadable), null;
  if (/fwd\$|\$fb|\$fp/.test(def)) return no("its Lisp already holds a name the pass gives its own variables ($fb, $fp, fwd$...)"), null;
  const forms = sx_parse(def.slice(at));
  if (forms.length !== 1) return no(readBackWhy.body), null;
  const form = forms[0] as Sx[];
  const [, name, params] = form;
  if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return no(readBackWhy.name), null;
  if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return no(readBackWhy.lambdaList), null;
  if (sx_count_calls(form, name) === 0) return no("it does not call itself"), null;
  let rest = form.slice(3);
  const decls: Sx[] = [];
  while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
    decls.push(rest[0]);
    rest = rest.slice(1);
  }
  if (rest.length !== 1) return no(readBackWhy.body), null;
  const body = rest[0];
  const control = new Set(["cl:prog", "cl:return", "cl:go", "cl:block", "cl:return-from", "cl:loop", "cl:dolist", "cl:dotimes", "cl:tagbody", "$pc"]);
  let args: string[];
  let inner: Sx;
  let topDecls = decls;
  if (typeof body !== "string" && body[0] === "cl:prog" && body.length === 4 && body[2] === ":loop" && Array.isArray(body[1]) && body[1].length === 0) {
    // a loop already: its jumps stay, its returns are looked at
    inner = body[3];
    if (sx_has(inner, (a) => control.has(a) && a !== "cl:return" && a !== "cl:go"))
      return no("its loop holds a form the pass does not follow: another loop, a block, or a jump other than to its start"), null;
    args = params as string[];
  } else {
    // not a loop yet: the parameters become $0.., read through a binding made anew each round,
    // so a closure made in one round keeps that round's values
    if (sx_has(body, (a) => control.has(a) || /^\$\d+$/.test(a)))
      return no("its body holds a loop, a jump, or a name ($0, $1, ...) the pass gives the loop's parameters"), null;
    args = (params as string[]).map((_, i) => `$${i}`);
    const renamed = new Map((params as string[]).map((p, i) => [p, `$${i}`]));
    const rename = (x: Sx): Sx => (typeof x === "string" ? (renamed.get(x) ?? x) : x.map(rename));
    const ign: Sx[] = [];
    topDecls = [];
    for (const d of decls) {
      const specs = (d as Sx[]).slice(1);
      const isIgn = (s: Sx) => typeof s !== "string" && (s[0] === "ignorable" || s[0] === "ignore");
      ign.push(...specs.filter(isIgn));
      const other = specs.filter((s) => !isIgn(s));
      if (other.length) topDecls.push(rename(["declare", ...other]));
    }
    inner = ["let*", (params as string[]).map((p, i) => [p, args[i]]), ...(ign.length ? [["declare", ...ign]] : []), sx_tails(body)];
  }

  // How often each name is bound or assigned: one that is bound once holds one
  // value wherever it is in scope, so it can be read later in its place.
  const binders = new Map<string, number>();
  const bound = (v: Sx, n = 1) => {
    if (typeof v === "string") binders.set(v, (binders.get(v) ?? 0) + n);
  };
  const scan = (x: Sx): void => {
    if (typeof x === "string") return;
    const h = x[0];
    if ((h === "let" || h === "let*" || h === "cl:prog" || h === "prog") && Array.isArray(x[1])) for (const b of x[1]) bound(Array.isArray(b) ? b[0] : b);
    if ((h === "lambda" || h === "cl:lambda" || h === "multiple-value-bind") && Array.isArray(x[1])) x[1].forEach((v) => bound(v));
    if (h === "cl:psetq" || h === "cl:setq" || h === "setq" || h === "psetq" || h === "cl:psetf" || h === "setf") x.forEach((v, i) => i % 2 === 1 && bound(v, 2));
    if (h === "multiple-value-setq" && Array.isArray(x[1])) x[1].forEach((v) => bound(v, 2));
    x.forEach(scan);
  };
  scan(inner);
  const safe = (e: Sx): boolean =>
    typeof e === "string"
      ? (binders.get(e) ?? 0) <= 1
      : e.length === 2 && e[0] === "bpass" && typeof e[1] === "string" && (binders.get(e[1]) ?? 0) <= 1;

  type Piece = { char: boolean; e: Sx };
  type Hole = { pieces: Piece[]; args: Sx[] };
  type Env = { pending: string | null; hole: Hole | null };
  // a name for the report: the source's, or what the emitter bound itself
  const fwdName = (v: string): string => (C.FL.held.has(v) ? "a value it computes on the way" : reportLocal(v));
  const BAIL = new Error("fwd");
  let bailWhy = "";
  const bail = (why: string): never => {
    bailWhy = why;
    throw BAIL;
  };
  const unread = (v: string): string => `on some path a value it returns does not end in ${fwdName(v)}, the call of itself bound to it`;
  const holeVars = new Set<string>();
  const mentions = (x: Sx): boolean => sx_count_calls(x, name) > 0 || sx_has(x, (a) => holeVars.has(a));
  const unthe = (e: Sx): Sx => (typeof e !== "string" && e[0] === "the" && e.length === 3 ? unthe(e[2]) : e);
  // e as pieces in front of a direct call (args) or of the pending variable (args null)
  const step = (e0: Sx, env: Env): { pieces: Piece[]; args: Sx[] | null } | null => {
    const e = unthe(e0);
    if (typeof e === "string") return e === env.pending ? { pieces: [], args: null } : null;
    if (e[0] === name) return e.length - 1 === args.length && !e.slice(1).some(mentions) ? { pieces: [], args: e.slice(1) } : null;
    if ((e[0] === "bstr-con" || e[0] === "bstr-append") && e.length === 3 && !mentions(e[1])) {
      let r = unthe(e[2]);
      if (typeof r !== "string" && r[0] === "bstr-store" && r.length === 2) r = r[1];
      const s = step(r, env);
      return s && { pieces: [{ char: e[0] === "bstr-con", e: e[1] }, ...s.pieces], args: s.args };
    }
    return null;
  };
  let tmp = 0;
  let steps = 0;
  let bases = 0;
  const ret = (e: Sx, env: Env): Sx => {
    if (!mentions(e)) {
      if (env.pending !== null) bail(unread(env.pending));
      bases++;
      return ["cl:return", ["bfwd-done", "$fb", "$fp", e]];
    }
    const s = step(e, env);
    if (s === null) return bail("a value it returns uses its call of itself other than as the string after characters and strings in front of it");
    if (s.args !== null && env.pending !== null) return bail(`a value it returns calls itself again while ${fwdName(env.pending)} holds a call of itself`);
    steps++;
    const pieces = [...s.pieces, ...(s.args === null ? env.hole!.pieces : [])];
    const to = s.args ?? env.hole!.args;
    return [
      "cl:progn",
      ...pieces.map((p) => ["multiple-value-setq", ["$fb", "$fp"], [p.char ? "bfwd-con" : "bfwd-append", "$fb", "$fp", p.e]]),
      ["cl:psetq", ...args.flatMap((a, i) => [a, to[i]])],
      ["cl:go", ":loop"],
    ];
  };
  // a form whose value is not the function's: no call, no hole, no return in it
  const plain = (x: Sx): Sx =>
    mentions(x)
      ? bail("the result of its call of itself is read other than at the end of a value it returns")
      : sx_has(x, (a) => a === "cl:return")
        ? bail("a value it returns sits inside a form the pass does not follow")
        : x;
  const walk = (x: Sx, env: Env): Sx => {
    if (typeof x === "string") return env.pending !== null ? bail(unread(env.pending)) : plain(x);
    const h = x[0];
    if (h === "cl:return" && x.length === 2) return ret(x[1], env);
    if ((h === "let*" || h === "let") && x.length >= 3 && Array.isArray(x[1])) {
      let e = env;
      const binds: Sx[] = [];
      for (const b of x[1]) {
        if (!Array.isArray(b) || b.length !== 2 || typeof b[0] !== "string" || !mentions(b[1])) {
          binds.push(plain(b));
          continue;
        }
        const [v, init] = b as [string, Sx];
        if (h === "let") bail(`${fwdName(v)} is bound to a call of itself in a let whose bindings are made in parallel`);
        if ((binders.get(v) ?? 0) !== 1) bail(`${fwdName(v)}, bound to a call of itself, is bound or set more than once`);
        const s = step(init, e);
        if (s === null)
          bail(
            C.FL.held.has(v)
              ? "a value it computes on the way uses its call of itself other than as the string after characters and strings in front of it"
              : `${fwdName(v)} is bound to its call of itself with something other than characters and strings in front of it`,
          );
        if (s!.args !== null && e.pending !== null) bail(`${fwdName(v)} is bound to a call of itself while ${fwdName(e.pending)} holds another`);
        // what the binding evaluated, evaluated there still: into temporaries, unless a name or constant
        const out: Sx[][] = [];
        const fix = (y: Sx): Sx => {
          if (safe(y)) return y;
          const t = `fwd$${tmp++}`;
          out.push([t, y]);
          return t;
        };
        const own = s!.pieces.map((p) => ({ char: p.char, e: fix(p.e) }));
        const hargs = s!.args === null ? e.hole!.args : s!.args.map(fix);
        binds.push(...out);
        holeVars.add(v);
        e = { pending: v, hole: { pieces: [...own, ...(s!.args === null ? e.hole!.pieces : [])], args: hargs } };
      }
      const forms = x.slice(2);
      return [h, binds, ...forms.slice(0, -1).map(plain), walk(forms.at(-1)!, e)];
    }
    if (h === "if" && x.length === 4) return [h, plain(x[1]), walk(x[2], env), walk(x[3], env)];
    if (h === "cond") {
      return [
        h,
        ...x.slice(1).map((c) => {
          if (typeof c === "string" || c.length < 2) return env.pending !== null ? bail(unread(env.pending)) : plain(c);
          return [plain(c[0]), ...c.slice(1, -1).map(plain), walk(c.at(-1)!, env)];
        }),
      ];
    }
    if ((h === "progn" || h === "cl:progn") && x.length >= 2) return [h, ...x.slice(1, -1).map(plain), walk(x.at(-1)!, env)];
    return env.pending !== null ? bail(unread(env.pending)) : plain(x);
  };
  let out: Sx;
  try {
    out = walk(inner, { pending: null, hole: null });
  } catch (err) {
    if (err === BAIL) return no(bailWhy), null;
    throw err;
  }
  if (steps === 0) return no("no value it returns ends in its call of itself"), null;
  if (bases === 0) return no("every value it returns holds a call of itself: none ends the string"), null;
  // the shape of an emitted loop, with the buffer in the prog's variables, so
  // peelCl can still carry a string parameter as an index
  return (
    def.slice(0, at) +
    `(defun ${name} (${args.join(" ")})\n` +
    topDecls.map((d) => `  ${sx_flat(d)}\n`).join("") +
    `  (cl:prog (($fb "") ($fp 0))\n   (declare (type bend-str $fb) (type fixnum $fp))\n   :loop\n    ${sx_show(out, 4)}))\n`
  );
}

// A lazy parameter is read as (bforce p), whose result SBCL knows nothing of. This pass, the
// last, writes each such read as (the T (bforce p)), T the parameter's type. A function an
// earlier pass split off a defun (its name the defun's and a suffix after a second $) holds
// the same parameters under the same names.
export function forceTypesCl(defTexts: string[]): string[] {
  return defTexts.map((text) =>
    text
      .split(/(?=^\(defun )/m)
      .map((part) => {
        const name = /^\(defun (\S+) /.exec(part)?.[1];
        if (name === undefined) return part;
        const split = name.indexOf("$", 1);
        const types = forceTypesOf(name) ?? (split > 0 ? forceTypesOf(name.slice(0, split)) : undefined);
        if (types === undefined) return part;
        return part.replace(/\(bforce ([^()\s]+)\)/g, (whole, p: string) => {
          const ty = types.get(p);
          return ty === undefined || ty === null || ty === "t" ? whole : `(the ${ty} ${whole})`;
        });
      })
      .join(""),
  );
}

export function loopTypesCl(defTexts: string[]): string[] {
  const re = /\(declaim \(ftype \(function \(([^()]*)\) \(values [^\n]*\)\) (\S+)\)\)\n(?:\(declaim \(inline \S+\)\)\n)?\(defun (\S+) \(([^()]*)\)\n/g;
  return defTexts.map((text) => {
    if (!text.includes("(cl:go :loop)") || text.includes("($pc ")) return text;
    return text.replace(re, (whole, types: string, declared: string, name: string, params: string) => {
      const ts = types.split(/\s+/).filter(Boolean);
      const ps = params.split(/\s+/).filter(Boolean);
      if (declared !== name || ts.length !== ps.length) return whole;
      const decls = ps.flatMap((q, i) => (ts[i] === "t" ? [] : [`(type ${ts[i]} ${q})`]));
      return decls.length === 0 ? whole : `${whole}  (declare ${decls.join(" ")})\n`;
    });
  });
}

