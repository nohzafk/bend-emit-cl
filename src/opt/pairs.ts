import { C } from "../context.ts";
import { pairPartsOf, recordKinds } from "../lower/heads.ts";
import { PAIR_FLAT, TUPLE, prodNoun } from "../codegen/naming.ts";
import { report, reportDefSyms, reportLocal, reportParam, reportRef } from "../report.ts";
import type { PairParts, ProdKind } from "../codegen/naming.ts";
import { sx_flat, sx_has, sx_show } from "./frames.ts";
import { pairInline } from "./reuse.ts";
import type { PairTwin } from "./reuse.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- Pair Values Pass ----
// A Bend pair is a `tuple` struct: one allocation each time a function returns
// one, though most callers take it apart at once. Array.get returns its array
// with the element, so every read of an array allocated one. This pass keeps
// such a pair in two values instead:
//
//   - A function declared to return a tuple gets a twin, `<f>$mv`, that returns
//     the two components as multiple values. Its tails become: (make-tuple a b)
//     -> (values a b); a call to another such function -> that function's twin;
//     array-get, array-swap, their typed -as forms, nat-divmod -> their code,
//     ending in values; anything else -> the pair, read apart. A caller that
//     binds the pair in a let* and reads it only through tuple-fst and
//     tuple-snd binds the twin's two values with multiple-value-bind. A twin
//     declares each component it takes or returns with the type of that
//     component in the pair's Bend type.
//   - A function whose pair parameter is only read apart gets a twin, `<f>$s<i>`,
//     that takes the two components in that parameter's place. "Read apart": the
//     parameter, and every name bound to it (a loop's per-iteration alias, a
//     (bforce p) of a lazy one), is read through tuple-fst and tuple-snd, handed
//     back to the parameter by the loop's psetq, or returned whole. A call whose
//     argument there is a pair being made (make-tuple, or a call that returns a
//     pair) calls the split twin; arguments before the one taken apart that are
//     not a variable or a constant are bound first, so they run in the order they
//     did.
//   - A loop whose lazy pair parameter is set by its psetq to a pair being made
//     goes on, from that iteration, in the twin that takes it apart: the psetq
//     and go become a return of a call to the twin. The first iteration may hold
//     a thunk there, so it stays in the loop that forces it as it did; the twin
//     only ever receives a pair already made, where bforce was the identity.
//
//   - A component that is itself a pair (A & B & C is (A, (B, C))) is taken
//     apart too, to any depth, by the same rules at that depth. A parameter's
//     component: where the body taken apart above it reads it only apart, the
//     parameter's Bend type has a pair there, and every value the psetq gives
//     the parameter has a pair there by what it is (a pair made there, or a call
//     whose Bend return type has one; a mutual loop's arms share the slot). A
//     call takes an argument apart as deep as the twin allows and every end of
//     the argument makes it (prodSh). A $mv twin returns as deep as its caller
//     wants and some tail makes, within its Bend return type (retSh); a tail
//     made less deep is read apart there. A let* binding read only apart binds
//     the leaves its rest reads only apart. A shape (PairSh) says how deep: the
//     leaves of v are v$f, v$s$f, v$s$s, ...; a twin's name gives, past one
//     level, the paths of the deepest components taken apart (`$s1s`,
//     `$mvss`, `$s0fxs`), so one-level twins keep their names. The ftype gives
//     each leaf the type of that component of the pair's Bend type.
//
// Twins combine (`<f>$s1_3$mv`) and are made only for the calls that use them,
// at most PAIR_VARIANTS per function; the original function stays for every
// other caller: the public wrappers, #'f, a pair kept or passed on whole.
// Nothing is evaluated sooner than it was: an argument taken apart is a call or
// make-tuple that ran at that point anyway, and a component read apart is a
// field of a pair made before it, never a thunk.
//
// A record is taken apart as a pair is: a value of an `is Data` type with one
// constructor, emitted as a struct (recordKind). Its maker and its readers stand
// where make-tuple, tuple-fst and tuple-snd do above; it has one leaf per field,
// named by the slot (v$hi, v$lo); and a twin's name gives a field on a path as
// r and its index (`$mvr0`). A Data record is never written into, so its fields
// in values are the record, and its fields are values made before it, never
// thunks: a constructor's argument forces a lazy parameter. An `is Type` record
// stays whole, for the Cell Reuse Pass to fill in place. Each product's kind
// (ProdKind) comes from the Bend type of the parameter or the result
// (pairPartsOf); a parameter with none is taken for a pair.
//
// Code takes a pair apart where it gets it and hands a record on, so a record
// parameter may also stand whole where its twin makes no record the caller did
// not make (wholeOk): as an argument that a def of this file takes apart, where
// the call hands on the leaves, and as a field of a product made where that
// product is taken apart, which is such an argument or an end of the body. A
// parameter passed on is then taken apart when the parameter it is passed to
// is: every parameter starts as taken apart, and one whose use fails leaves,
// until none does. A value twin returns a record field of its result as that
// field's leaves, and a let* of a record being made may put it whole into the
// product its body ends in (readsApartEnd). A pair used whole stays a tuple.

// The most twins one function gets.
const PAIR_VARIANTS = 8;

// A shape: how far a product (a pair or a record) is taken apart. null: one value,
// a leaf; else the product's kind and the shape of each component. The leaves of
// a pair v whose second component is taken apart too are v$f, v$s$f and v$s$s; a
// record's leaves have its slots' names, v$hi and v$lo.
type PairSh = null | { k: ProdKind; s: PairSh[] };
export function sh_flat(k: ProdKind): { k: ProdKind; s: PairSh[] } {
  return { k, s: k.acc.map(() => null) };
}
function sh_eq(a: PairSh, b: PairSh): boolean {
  return a === b || (a !== null && b !== null && a.k === b.k && a.s.every((x, i) => sh_eq(x, b.s[i])));
}
function sh_meet(a: PairSh, b: PairSh): PairSh {
  return a === null || b === null || a.k !== b.k ? null : { k: a.k, s: a.s.map((x, i) => sh_meet(x, b.s[i])) };
}
function sh_join(a: PairSh, b: PairSh): PairSh {
  return a === null ? b : b === null || a.k !== b.k ? a : { k: a.k, s: a.s.map((x, i) => sh_join(x, b.s[i])) };
}
// sh, deeper than one level only where ps, a product type's components, has a product of that kind
function sh_bound(sh: PairSh, ps: PairParts): PairSh {
  if (sh === null) return null;
  return {
    k: sh.k,
    s: sh.s.map((x, i) => {
      const sub = ps?.k === sh.k ? ps.parts[i].sub : null;
      return x && sub?.k === x.k ? sh_bound(x, sub) : null;
    }),
  };
}
// A twin's name piece for a shape: "" for one level; else the paths (a pair's
// components are f and s, a record's r0, r1, ...) of the deepest components taken
// apart, joined by x: a pair whose second component is taken apart -> "s".
function sh_code(sh: PairSh): string {
  const out: string[] = [];
  const walk = (s: PairSh, path: string): void => {
    if (s === null) return;
    if (path && s.s.every((x) => x === null)) out.push(path);
    s.s.forEach((x, i) => walk(x, path + s.k.code[i]));
  };
  walk(sh, "");
  return out.join("x");
}
// A shape as one atom, for a marker; sh_dec gives back the shape of an atom sh_enc made.
const SH_ENC = new Map<string, PairSh>();
function sh_enc(sh: PairSh): string {
  if (sh === null) return "l";
  const out = `p${sh.k.type}(${sh.s.map(sh_enc).join("")})`;
  SH_ENC.set(out, sh);
  return out;
}
function sh_dec(s: string): PairSh {
  const t = s.trim();
  return t === "l" ? null : SH_ENC.get(t)!;
}
function sh_leaves(sh: PairSh, name: string): string[] {
  return sh === null ? [name] : sh.s.flatMap((x, i) => sh_leaves(x, `${name}$${sh.k.leaf[i]}`));
}
// Leaves at hand, as a tree: a form for one value, or a product of trees.
type PairLeaves = { leaf: Sx } | { k: ProdKind; parts: PairLeaves[] };
function sh_names(name: string, sh: PairSh): PairLeaves {
  return sh === null ? { leaf: name } : { k: sh.k, parts: sh.s.map((x, i) => sh_names(`${name}$${sh.k.leaf[i]}`, x)) };
}
function sh_rebuild(t: PairLeaves): Sx {
  return "leaf" in t ? t.leaf : [t.k.make, ...t.parts.map(sh_rebuild)];
}
// The leaves of shape want read from the value of e, a variable.
function sh_reads(e: Sx, want: PairSh): Sx[] {
  return want === null ? [e] : want.s.flatMap((x, i) => sh_reads([want.k.acc[i], e], x));
}
// The leaves of shape want from the leaves t: a leaf read apart, or a product made
// of leaves where want keeps it whole.
function sh_adapt(t: PairLeaves, want: PairSh): Sx[] {
  if (want === null) return [sh_rebuild(t)];
  if ("leaf" in t) return sh_reads(t.leaf, want);
  return t.parts.flatMap((x, i) => sh_adapt(x, want.s[i]));
}
// (PAIR_TAKEN v shape leaf...): a whole use of v, taken apart into its leaves.
// The head is no symbol the reader makes, so it never reaches the output.
const PAIR_TAKEN = " taken";
function pairMarker(v: string, sh: PairSh): Sx {
  return [PAIR_TAKEN, v, ` ${sh_enc(sh)}`, ...sh_leaves(sh, v)];
}

export type PairFn = {
  name: string;
  params: string[];
  decls: Sx[];
  body: Sx;
  types: Sx[] | null;
  ret: Sx | null;
  inline: boolean;
  split: Set<number>;
  lazy: Set<number>;
  loop: boolean;
  // a string parameter the loop keeps as a cursor (bstr-span on entry), with the
  // variable its psetq sets in the parameter's place: the index
  spans: Map<string, string>;
  pairRet: boolean;
  // the kind of each parameter, were it a product, and of the result
  kinds: ProdKind[];
  retK: ProdKind;
  at: number;
  // per split parameter, the shape its twins take it apart to at most
  shapes: PairSh[];
};

// The runtime's functions that return a pair, as code that ends in values.
const PAIR_RUNTIME: Record<string, (a: Sx[]) => Sx> = {
  "array-get": ([a, i]) => [
    "let",
    [["$ga", a], ["$gi", i]],
    ["values", "$ga", ["aref", "$ga", ["logand", "$gi", ["1-", ["length", "$ga"]]]]],
  ],
  "array-swap": ([a, i, v]) => [
    "let*",
    [["$ga", a], ["$gi", i], ["$gv", v], ["$gx", ["logand", "$gi", ["1-", ["length", "$ga"]]]], ["$go", ["aref", "$ga", "$gx"]]],
    ["setf", ["aref", "$ga", "$gx"], "$gv"],
    ["values", "$ga", "$go"],
  ],
  "array-get-as": ([ty, a, i]) => [
    "let",
    [["$ga", a], ["$gi", i]],
    ["values", "$ga", ["the", ty, ["aref", "$ga", ["logand", "$gi", ["1-", ["length", "$ga"]]]]]],
  ],
  "array-swap-as": ([ty, a, i, v]) => [
    "let*",
    [["$ga", a], ["$gi", i], ["$gv", v], ["$gx", ["logand", "$gi", ["1-", ["length", "$ga"]]]], ["$go", ["the", ty, ["aref", "$ga", "$gx"]]]],
    ["setf", ["aref", "$ga", "$gx"], "$gv"],
    ["values", "$ga", "$go"],
  ],
  "nat-divmod": ([a, b]) => [
    "let",
    [["$ga", a], ["$gb", b]],
    ["declare", ["type", "integer", "$ga", "$gb"]],
    ["if", ["=", "$gb", "0"], ["values", "0", "$ga"], ["truncate", "$ga", "$gb"]],
  ],
};
const PAIR_RUNTIME_ARITY: Record<string, number> = { "array-get": 2, "array-swap": 3, "nat-divmod": 2, "array-get-as": 3, "array-swap-as": 4 };

// Forms that hold a block of their own, or code run later: a cl:return in one
// does not return from the loop around it.
const PAIR_NEST = new Set(["cl:prog", "prog", "cl:lambda", "lambda", "block", "cl:block", "dolist", "dotimes", "loop", "cl:loop", "make-bthunk", "quote", "function"]);

// Which component of v, a product of kind k, x reads: its index, or -1.
function sx_read_of(x: Sx, v: string, k: ProdKind): number {
  return typeof x !== "string" && x.length === 2 && x[1] === v && typeof x[0] === "string" ? k.acc.indexOf(x[0]) : -1;
}

// x with every (beager y) replaced by y: beager is the identity.
function sx_drop_eager(x: Sx): Sx {
  if (typeof x === "string") return x;
  if (x.length === 2 && x[0] === "beager") return sx_drop_eager(x[1]);
  if (x[0] === "quote") return x;
  return x.map(sx_drop_eager);
}

// The variable a (bforce v) or (bpass v) passes on, or x itself.
function sx_unwrap(x: Sx): Sx {
  return typeof x !== "string" && x.length === 2 && (x[0] === "bforce" || x[0] === "bpass") && typeof x[1] === "string" ? x[1] : x;
}

// Forms that bind names the analyses here do not follow: one that meets such a
// form holding a name it tracks gives up rather than read the name in the wrong scope.
export const PAIR_BINDERS = new Set([
  "flet", "labels", "macrolet", "symbol-macrolet", "dolist", "dotimes", "do", "do*", "loop", "cl:loop",
  "destructuring-bind", "prog*", "handler-case", "handler-bind", "with-output-to-string",
]);

// The names a binding list or lambda list binds.
export function sx_bound(list: Sx): string[] {
  if (typeof list === "string") return [];
  return list.flatMap((b) => (typeof b === "string" ? [b] : typeof b[0] === "string" ? [b[0]] : []));
}

// How parameter p is used: null unless it is only read apart (see the pass's
// comment); "lazy" when it is read through bforce. strictPair: an expression that
// evaluates to a pair, never a thunk.
//
// Names are followed lexically: an alias of p, or a name bound to a pair, is
// known only inside the form that binds it, and a binding of the same name
// inside it hides it; sibling arms do not see each other's. Every value the
// loop's psetq gives p, in every arm, is p unchanged (an alias) or a pair already
// made, or p is not split: arms of a mutual loop share p's slot, and another
// arm's function may hold something else there.
type PairEnv = { aliases: Set<string>; pairVars: Set<string> };
type PairPassOn = { ends: boolean; whole: (x: Sx[], j: number, here: boolean) => boolean; apart: (x: Sx[], j: number, here: boolean) => boolean };
//
// deep, when given, must hold too of every value the psetq gives p that is not p
// unchanged. A marker of a name taken apart above (PAIR_TAKEN) stands where that
// name's whole use was allowed, so it is allowed here. passOn, when given, says
// where p may stand whole (see wholeOk in pairCl): whole, as argument j of the
// form x; apart, that argument j of x is a product made there and taken apart
// there. here: x itself is such an argument, or, with ends, a value the
// function returns.
function pairParamUse(
  body: Sx,
  decls: Sx[],
  p: string,
  k: ProdKind,
  pairRet: boolean,
  strictPair: (e: Sx) => boolean,
  deep?: (v: Sx) => boolean,
  why?: { why?: string },
  passOn?: PairPassOn,
): "strict" | "lazy" | null {
  let lazy = false;
  // for the report: the heads of the forms around the one walked, and the first check
  // that failed, in words; reportRef marks a Lisp name the report gives its Bend name
  const where: string[] = [];
  const no = (w: string): false => {
    if (why) why.why ??= w;
    return false;
  };
  const whole = (): false => no(`it is used whole, ${pairUseAt(where.at(-1))}`);
  const declOk = (d: Sx[], env: PairEnv): boolean =>
    d.slice(1).every((s) => typeof s === "string" || !sx_has(s, (a) => env.aliases.has(a)) || s[0] === "ignorable" || s[0] === "ignore") ||
    no("the Lisp declares its type in the body");
  const top: PairEnv = { aliases: new Set([p]), pairVars: new Set() };
  if (!decls.every((d) => declOk(d as Sx[], top))) return null;
  const copy = (env: PairEnv): PairEnv => ({ aliases: new Set(env.aliases), pairVars: new Set(env.pairVars) });
  const hide = (env: PairEnv, names: string[]): PairEnv => {
    if (!names.some((n) => env.aliases.has(n) || env.pairVars.has(n))) return env;
    const out = copy(env);
    for (const n of names) {
      out.aliases.delete(n);
      out.pairVars.delete(n);
    }
    return out;
  };
  // tail: x is a value the function returns; ret: a cl:return here returns from the
  // function; at: x is an argument taken apart where it is made (passOn.apart)
  const walk = (x: Sx, tail: boolean, ret: boolean, env: PairEnv, at = false): boolean => {
    const isAlias = (y: Sx): boolean => typeof y === "string" && env.aliases.has(y);
    if (typeof x === "string") return !env.aliases.has(x) || (tail && pairRet) || whole();
    if (x.length === 0) return true;
    const h = x[0];
    if (h === PAIR_TAKEN) return true;
    if (x.length === 2 && typeof h === "string" && k.acc.includes(h) && isAlias(x[1])) return true;
    if (x.length === 2 && (h === "bforce" || h === "bpass") && isAlias(x[1])) {
      if (h === "bforce") lazy = true;
      return (tail && pairRet) || whole();
    }
    const all = (ys: Sx[], r: boolean, e: PairEnv = env): boolean => ys.every((y) => walk(y, false, r, e));
    const body = (ys: Sx[], e: PairEnv): boolean =>
      ys.slice(0, -1).every((y) => walk(y, false, ret, e)) && (ys.length === 0 || walk(ys.at(-1)!, tail, ret, e, at));
    if (typeof h !== "string") return all(x, ret);
    if (h === "quote" || h === "function") return true;
    if (h === "declare") return declOk(x, env);
    if (PAIR_BINDERS.has(h)) return !sx_has(x, (a) => env.aliases.has(a)) || no(`it is used inside a ${h} form, which the pass does not follow`);
    if (h === "cl:return" && x.length === 2) return walk(x[1], ret, ret, env);
    if (h === "cl:prog" && x.length >= 2 && typeof x[1] !== "string")
      return x[1].every((b) => typeof b === "string" || all(b.slice(1), false)) && all(x.slice(2), tail, hide(env, sx_bound(x[1])));
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2 && typeof x[1] !== "string")
      return all(x.slice(2), false, hide(env, sx_bound(x[1])));
    if (h === "prog" && x.length >= 2 && typeof x[1] !== "string")
      return x[1].every((b) => typeof b === "string" || all(b.slice(1), false)) && all(x.slice(2), false, hide(env, sx_bound(x[1])));
    if (PAIR_NEST.has(h)) {
      where.push(h);
      const ok = all(x.slice(1), false);
      where.pop();
      return ok;
    }
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
      // inner: the scope of the body. A let* binding's value is read in the scope
      // so far, a let binding's in the scope outside.
      const inner = copy(env);
      for (const b of x[1]) {
        const at = h === "let*" ? copy(inner) : env;
        const name = typeof b === "string" ? b : b[0];
        if (typeof name !== "string") return no("a let binds a name the pass does not read");
        inner.aliases.delete(name);
        inner.pairVars.delete(name);
        if (typeof b === "string") continue;
        const u = sx_unwrap(b[1] ?? "nil");
        if (b.length === 2 && typeof u === "string" && at.aliases.has(u)) {
          inner.aliases.add(name);
          if ((b[1] as Sx[])[0] === "bforce") lazy = true;
          continue;
        }
        if (b.length === 2 && strictPair(b[1])) inner.pairVars.add(name);
        if (!all(b.slice(1), ret, at)) return false;
      }
      return body(x.slice(2), inner);
    }
    if (h === "progn" || h === "cl:progn") return body(x.slice(1), env);
    if (h === "if" && x.length >= 3) return walk(x[1], false, ret, env) && x.slice(2).every((y) => walk(y, tail, ret, env, at));
    if (h === "cond")
      return x
        .slice(1)
        .every((c) => typeof c === "string" || (c.length === 1 ? walk(c[0], false, ret, env) : walk(c[0], false, ret, env) && body(c.slice(1), env)));
    if (h === "multiple-value-bind" && x.length >= 3) return walk(x[2], false, ret, env) && body(x.slice(3), hide(env, sx_bound(x[1])));
    if (h === "the" && x.length === 3) return walk(x[2], tail, ret, env, at);
    if (h === "cl:psetq") {
      for (let i = 1; i < x.length; i += 2) {
        const v = x[i + 1] ?? "nil";
        if (x[i] === p) {
          const u = sx_unwrap(v);
          if (isAlias(u)) continue;
          if (!strictPair(v) && !(typeof u === "string" && env.pairVars.has(u))) return no(`the loop sets it to ${pairValue(u)}, which is not known to be a ${prodNoun(k)} made there`);
          if (deep && !deep(v)) return no("the loop sets it to a value with no pair in that component");
        }
        if (!walk(v, false, ret, env)) return false;
      }
      return true;
    }
    where.push(h);
    const here = at || (tail && passOn?.ends === true);
    const ok = x.slice(1).every((y, j) => {
      const u = sx_unwrap(y);
      if (passOn && isAlias(u) && passOn.whole(x, j, here)) {
        if (u !== y && (y as Sx[])[0] === "bforce") lazy = true;
        return true;
      }
      return walk(y, false, ret, env, passOn?.apart(x, j, here) ?? false);
    });
    where.pop();
    return ok;
  };
  if (!walk(body, true, false, top)) return null;
  return lazy ? "lazy" : "strict";
}

// For the report: where a pair is used whole, by the head of the form around it, in words.
export function pairUseAt(h: string | undefined): string {
  if (h === undefined) return "not only through its two components";
  if (h.startsWith("$")) return `passed to ${reportRef(h)}`;
  if (h === "make-tuple") return "put into a pair";
  if (h === "lambda" || h === "cl:lambda" || h === "function") return "inside a closure";
  if (h === "make-bthunk") return "inside a thunk";
  if (h === "funcall") return "passed to a closure";
  if (h.startsWith("make-")) return "stored in a record";
  return `in the Lisp form ${h}`;
}
// For the report: a value, a variable or the head of a form, in words.
function pairValue(u: Sx): string {
  if (typeof u === "string") return /^[-0-9]/.test(u) || u === "nil" ? `the constant ${u}` : reportLocal(u);
  const h = typeof u[0] === "string" ? u[0] : "";
  if (h.startsWith("$")) return `the result of ${reportRef(h)}`;
  if (h === "make-bthunk") return "a thunk";
  return `the value of the Lisp form ${h}`;
}

// The values a body can end in: the forms it hands back, through let, if, cond
// and the returns of its loop.
function sx_pair_tails(x: Sx, out: Sx[]): void {
  if (typeof x !== "string" && typeof x[0] === "string") {
    const h = x[0];
    if ((h === "let" || h === "let*" || h === "progn" || h === "cl:progn") && x.length >= 3) return sx_pair_tails(x.at(-1)!, out);
    if (h === "multiple-value-bind" && x.length >= 4) return sx_pair_tails(x.at(-1)!, out);
    if (h === "if" && x.length === 4) {
      sx_pair_tails(x[2], out);
      return sx_pair_tails(x[3], out);
    }
    if (h === "cond" && x.slice(1).every((c) => typeof c !== "string" && c.length >= 2)) {
      for (const c of x.slice(1)) sx_pair_tails((c as Sx[]).at(-1)!, out);
      return;
    }
    if (h === "cl:prog") {
      const rets = (y: Sx): void => {
        if (typeof y === "string") return;
        if (y[0] === "cl:return" && y.length === 2) out.push(y[1]);
        else if (!PAIR_NEST.has(y[0] as string)) y.forEach(rets);
      };
      x.slice(2).forEach(rets);
      return;
    }
  }
  out.push(x);
}

// For the report: why a pass that reads a def's Lisp back did not read it.
export const readBackWhy = {
  several: (def: string): string =>
    `its Lisp text also holds ${[...def.matchAll(/^\(defun (\S+)/gm)].slice(1).map((m) => m[1]).join(", ")}, and the pass reads only a def emitted alone`,
  unreadable: "a symbol in its Lisp holds | or \\, which the pass cannot read back",
  notDeclaim: "its Lisp has a form beside the defun that is not a declaration",
  name: "its defun has a name or a parameter list the pass does not read",
  lambdaList: "its defun has a lambda-list keyword (&optional, &rest, ...)",
  body: "its body is more than one form",
};

export function pairCl(defTexts: string[]): string[] {
  C.PAIRS_REPORT = [];
  C.PAIR_TWIN_KINDS = new Map();
  // For the report. A candidate: a def whose Bend type has a pair parameter or a pair
  // result. Its lines, with the index of its text, are sorted by that index at the end.
  const recs: { at: number; fn: string; text: string }[] = [];
  const pairShape = (name: string): { params: number[]; ret: boolean } | null => {
    const pp = pairPartsOf(name);
    if (!pp) return null;
    const params = pp.params.flatMap((x, i) => (x ? [i] : []));
    return params.length > 0 || pp.ret ? { params, ret: pp.ret !== null } : null;
  };
  const skip = (def: string, at: number, why: string): void => {
    if (!C.REPORTING) return;
    for (const m of def.matchAll(/^\(defun (\S+)/gm)) if (pairShape(m[1])) recs.push({ at, fn: m[1], text: `declined: ${why}` });
  };
  const flush = (): void => {
    recs.sort((a, b) => a.at - b.at);
    for (const r of recs) report("pairs", r.fn, r.text);
  };
  // The functions this file defines, read back.
  const fns = new Map<string, PairFn>();
  const prefix: string[] = defTexts.map(() => "");
  defTexts.forEach((def, at) => {
    const d = def.search(/^\(defun /m);
    if (d < 0) return;
    if (def.indexOf("\n(defun ", d + 1) >= 0) return skip(def, at, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, at, readBackWhy.unreadable);
    const head = sx_parse(def.slice(0, d));
    const forms = sx_parse(def.slice(d));
    if (forms.length !== 1 || !head.every((f) => typeof f !== "string" && f[0] === "declaim")) return skip(def, at, readBackWhy.notDeclaim);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return skip(def, at, readBackWhy.name);
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return skip(def, at, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, at, readBackWhy.body);
    let types: Sx[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length) {
          types = ft[1];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    const pp = pairPartsOf(name);
    const retK = pp?.ret?.k ?? TUPLE;
    const pairRet = ret !== null && (ret === retK.type || (typeof ret !== "string" && ret[0] === "values" && ret[1] === retK.type));
    const kinds = params.map((_, i) => pp?.params[i]?.k ?? TUPLE);
    // (beager x) only told the strictness pass that x is no thunk; that is
    // settled, and here x itself shows whether it makes a pair.
    const body = sx_drop_eager(rest[0]);
    // a loop of peelCl's: the cursor of a string parameter bound around the prog
    const spans = new Map<string, string>();
    let inner: Sx = body;
    for (;;) {
      if (typeof inner === "string" || inner[0] !== "multiple-value-bind" || inner.length < 4) break;
      const [, vars, span] = inner;
      const p = typeof vars === "string" ? null : vars[0];
      if (typeof vars === "string" || vars.length !== 3 || typeof p !== "string" || !params.includes(p) || sx_flat(span) !== `(bstr-span ${p})` || vars[1] !== `${p}_i`) break;
      spans.set(p, vars[1]);
      inner = inner.at(-1)!;
    }
    const loop = typeof inner !== "string" && inner[0] === "cl:prog" && typeof inner[1] !== "string" && inner[1].length === 0;
    prefix[at] = def.slice(0, d);
    fns.set(name, { name, params: params as string[], decls, body, types, ret, inline, split: new Set(), lazy: new Set(), loop, spans, pairRet, kinds, retK, at, shapes: [] });
  });

  // the kind e makes: a call of a kind's maker
  const makers = new Map<string, ProdKind>([[TUPLE.make, TUPLE]]);
  for (const k of recordKinds()) makers.set(k.make, k);
  const makeK = (e: Sx): ProdKind | null => {
    const k = typeof e !== "string" && typeof e[0] === "string" ? makers.get(e[0]) : undefined;
    return k && (e as Sx[]).length === k.acc.length + 1 ? k : null;
  };
  const isMake = (e: Sx): boolean => makeK(e) !== null;
  const isRuntime = (e: Sx): boolean => typeof e !== "string" && typeof e[0] === "string" && PAIR_RUNTIME_ARITY[e[0]] === e.length - 1;
  const localCall = (e: Sx): PairFn | null => {
    if (typeof e === "string" || typeof e[0] !== "string") return null;
    const f = fns.get(e[0]);
    return f && f.params.length === e.length - 1 ? f : null;
  };
  // The forms e ends in, through let, let*, progn, multiple-value-bind, if,
  // cond and the: an argument computed before the call (beager) is often a let*.
  const ends = (e: Sx): Sx[] => {
    if (typeof e === "string" || typeof e[0] !== "string") return [e];
    const h = e[0];
    if ((h === "let" || h === "let*") && e.length >= 3 && typeof e[1] !== "string") return ends(e.at(-1)!);
    if ((h === "progn" || h === "cl:progn") && e.length >= 2) return ends(e.at(-1)!);
    if (h === "multiple-value-bind" && e.length >= 4) return ends(e.at(-1)!);
    if (h === "if" && e.length === 4) return [...ends(e[2]), ...ends(e[3])];
    if (h === "cond" && e.length >= 2 && e.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return e.slice(1).flatMap((cl) => ends((cl as Sx[]).at(-1)!));
    if (h === "the" && e.length === 3) return ends(e[2]);
    return [e];
  };
  // evaluates to a product of kind k, never to a thunk
  const strictOf =
    (k: ProdKind) =>
    (e: Sx): boolean =>
      ends(e).every((t) => {
        const g = localCall(t);
        return makeK(t) === k || (k === TUPLE && isRuntime(t)) || (g !== null && g.pairRet && g.retK === k);
      });
  // the one kind of product e evaluates to, never to a thunk
  const strictKind = (e: Sx): ProdKind | null => {
    const t = ends(e)[0];
    const g = localCall(t);
    const k = makeK(t) ?? (isRuntime(t) ? TUPLE : g?.pairRet ? g.retK : null);
    return k && strictOf(k)(e) ? k : null;
  };
  // for the report: why each parameter not split is not
  const useWhy = new Map<string, (string | undefined)[]>();
  // Where a record parameter may stand whole and its twin still makes no more
  // records than the caller did: as an argument a def of this file takes apart
  // (the call hands on the leaves), and as a field of a product made where it is
  // taken apart: as such an argument, or, with ends, at an end of the body (made
  // there once, where the caller made its own). A pair is taken apart where it
  // is used, so a pair used whole stays a pair.
  const passKind = (k: ProdKind): boolean => k !== TUPLE;
  // argument j of x takes a product of kind k apart, or is a field of a product taken apart (here)
  const takes = (x: Sx[], j: number, here: boolean, k: ProdKind | null): boolean => {
    const g = localCall(x);
    return g ? k !== null && g.split.has(j) && g.kinds[j] === k : here && isMake(x);
  };
  const wholeOk = (k: ProdKind, ends: boolean): PairPassOn | undefined =>
    passKind(k)
      ? { ends, whole: (x, j, here) => takes(x, j, here, k), apart: (x, j, here) => isMake(x[j + 1]) && takes(x, j, here, makeK(x[j + 1])) }
      : undefined;
  // A parameter passed on is taken apart when the parameter it is passed to is:
  // every parameter starts as taken apart, and one whose use fails leaves, until
  // none does.
  for (const f of fns.values()) f.params.forEach((_, i) => f.split.add(i));
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns.values()) {
      for (const i of [...f.split]) {
        const k = f.kinds[i];
        const why: { why?: string } = {};
        const use = pairParamUse(f.body, f.decls, f.params[i], k, f.pairRet && f.retK === k, strictOf(k), undefined, why, wholeOk(k, true));
        if (use === "lazy" && f.loop) f.lazy.add(i);
        if (use) continue;
        f.split.delete(i);
        f.lazy.delete(i);
        useWhy.set(f.name, Object.assign(useWhy.get(f.name) ?? [], { [i]: why.why }));
        changed = true;
      }
    }
  }

  // A body with the names in vars taken apart one level: (tuple-fst v) -> v$f, a
  // whole use of v -> (PAIR_TAKEN v ...), and a name bound to one of them, (a v) or
  // (a (bforce v)) -> (a$f v$f) (a$s v$s), joins vars inside the form that binds
  // it, with v's shape. Any other binding of a name in vars hides it there.
  // pairParamUse follows names the same way, so the names taken apart here are
  // those it found read apart. A marker is left as it is: its name was taken
  // apart at an outer level, and it names every leaf it stands for.
  const takeApart = (x: Sx, vars: Map<string, PairSh>): Sx => {
    if (typeof x === "string") return vars.has(x) ? pairMarker(x, vars.get(x)!) : x;
    if (x.length === 0) return x;
    const h = x[0];
    const v = x[1];
    if (h === PAIR_TAKEN) return x;
    if (x.length === 2 && typeof v === "string" && vars.has(v)) {
      const vk = vars.get(v)!.k;
      const i = typeof h === "string" ? vk.acc.indexOf(h) : -1;
      if (i >= 0) return `${v}$${vk.leaf[i]}`;
      if (h === "bforce" || h === "bpass") return pairMarker(v, vars.get(v)!);
    }
    const each = (ys: Sx[], vs: Map<string, PairSh>): Sx[] => ys.map((y) => takeApart(y, vs));
    const hide = (names: string[]): Map<string, PairSh> => {
      if (!names.some((n) => vars.has(n))) return vars;
      const out = new Map(vars);
      for (const n of names) out.delete(n);
      return out;
    };
    if (typeof h !== "string") return each(x, vars);
    if (h === "quote" || h === "function") return x;
    if (h === "cond") return [h, ...x.slice(1).map((cl) => (typeof cl === "string" ? cl : each(cl, vars)))];
    if (h === "cl:psetq") return [h, ...x.slice(1).map((y, i) => (i % 2 === 0 ? y : takeApart(y, vars)))];
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
      // inner: the scope of the body; a let* binding's value is read in the scope so far
      const inner = new Map(vars);
      const made = new Map<string, string>();
      const binds = x[1].flatMap((b): Sx[] => {
        const at = h === "let*" ? inner : vars;
        const name = typeof b === "string" ? b : b[0];
        if (typeof b !== "string" && b.length === 2 && typeof name === "string") {
          const u = sx_unwrap(b[1]);
          if (typeof u === "string" && at.has(u)) {
            const leaf = at.get(u)!.k.leaf;
            inner.set(name, at.get(u)!);
            for (const l of leaf) made.set(`${name}$${l}`, name);
            return leaf.map((l): Sx => [`${name}$${l}`, `${u}$${l}`]);
          }
        }
        const out = typeof b === "string" ? b : [b[0], ...each(b.slice(1), at)];
        if (typeof name === "string") inner.delete(name);
        return [out];
      });
      const body = each(x.slice(2), inner);
      // a component nothing reads is not bound: a binding of a variable to a variable runs nothing
      const kept = binds.filter((b, i) => {
        const whole = typeof b === "string" ? undefined : made.get(b[0] as string);
        if (whole === undefined) return true;
        const later = [...binds.slice(i + 1), ...body];
        return later.some((y) => sx_has(y, (a) => a === b[0] || a === whole));
      });
      return [h, kept, ...body];
    }
    if (h === "multiple-value-bind" && x.length >= 3) return [h, x[1], takeApart(x[2], vars), ...each(x.slice(3), hide(sx_bound(x[1])))];
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2) return [h, x[1], ...each(x.slice(2), hide(sx_bound(x[1])))];
    if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string")
      return [
        h,
        x[1].map((b) => (typeof b === "string" ? b : [b[0], ...each(b.slice(1), vars)])),
        ...each(x.slice(2), hide(sx_bound(x[1]))),
      ];
    if (h === "declare")
      return [
        "declare",
        ...x.slice(1).map((s) =>
          typeof s !== "string" && (s[0] === "ignorable" || s[0] === "ignore")
            ? ["ignorable", ...s.slice(1).flatMap((p) => (typeof p === "string" && vars.has(p) ? vars.get(p)!.k.leaf.map((l) => `${p}$${l}`) : [p]))]
            : s,
        ),
      ];
    return [h, ...each(x.slice(1), vars)];
  };
  // x with the names in vars taken apart to their shapes, one level at a time:
  // v, then v$f and v$s where the shape takes them apart too.
  const takeApartDeep = (x: Sx, vars: Map<string, PairSh>): Sx => {
    let cur = new Map([...vars].filter(([, sh]) => sh !== null));
    while (cur.size > 0) {
      x = takeApart(x, cur);
      const next = new Map<string, PairSh>();
      for (const [v, sh] of cur) {
        sh!.s.forEach((x, i) => {
          if (x) next.set(`${v}$${sh!.k.leaf[i]}`, x);
        });
      }
      cur = next;
    }
    return x;
  };

  // The functions whose $mv twin saves something: some tail makes a pair, reads
  // an array, or calls another such function.
  const good = new Set<string>();
  const isGoodCall = (e: Sx): boolean => good.has(localCall(e)?.name ?? "");
  const tails = new Map<string, Sx[]>();
  for (const f of fns.values()) {
    if (!f.pairRet) continue;
    const out: Sx[] = [];
    sx_pair_tails(f.body, out);
    tails.set(f.name, out);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [k, ts] of tails) {
      if (!good.has(k) && ts.some((t) => isMake(t) || isRuntime(t) || isGoodCall(t))) {
        good.add(k);
        changed = true;
      }
    }
  }
  const producer = (e: Sx): boolean => ends(e).every((t) => isMake(t) || isRuntime(t) || isGoodCall(t));

  // How deep a value is made apart. retSh: what the $mv twin of a good function
  // can return as values: the shapes of its tails joined (a tail made deeper
  // gives its leaves; another is read apart there, which makes nothing), kept to
  // the components its Bend return type says are pairs. prodSh: the shape every
  // end of a producer makes, met (undefined for an expression that is no
  // producer); a component of a make-tuple that is a producer itself is made
  // apart too.
  const retSh = new Map<string, PairSh>([...good].map((k) => [k, sh_flat(fns.get(k)!.retK)]));
  const tailSh = (t: Sx, c?: Ctx): PairSh | undefined => {
    const k = makeK(t);
    if (k) return { k, s: (t as Sx[]).slice(1).map((e) => compSh(e, c)) };
    // a record at hand in leaves, in the scope c
    const tk = c ? taken(t, c) : null;
    if (tk?.[1] && passKind(tk[1].k)) return tk[1];
    if (isRuntime(t)) return PAIR_FLAT;
    if (isGoodCall(t)) return retSh.get(localCall(t)!.name)!;
    return undefined;
  };
  const compSh = (e: Sx, c?: Ctx): PairSh => prodSh(e, c) ?? null;
  const prodSh = (e: Sx, c?: Ctx): PairSh | undefined => {
    let out: PairSh | undefined;
    for (const t of ends(e)) {
      const s = tailSh(t, c);
      if (s === undefined) return undefined;
      out = out === undefined ? s : sh_meet(out, s);
    }
    return out;
  };
  // The records in a product type, each taken apart to its fields: a twin returns
  // a record field of its result as that field's leaves, which it has at hand or
  // reads there, and a read makes nothing.
  const recSh = (ps: PairParts, self: boolean): PairSh =>
    ps === null || (self && !passKind(ps.k)) ? null : { k: ps.k, s: ps.parts.map((x) => recSh(x.sub, true)) };
  for (let changed = true, round = 0; changed && round < 100; round++) {
    changed = false;
    for (const [k, ts] of tails) {
      if (!good.has(k)) continue;
      let s: PairSh = sh_flat(fns.get(k)!.retK);
      for (const t of ts) {
        const x = tailSh(t);
        if (x) s = sh_join(s, x);
      }
      s = sh_join(s, recSh(pairPartsOf(k)?.ret ?? null, false));
      s = sh_bound(s, pairPartsOf(k)?.ret ?? null);
      if (!sh_eq(s, retSh.get(k)!)) {
        retSh.set(k, s);
        changed = true;
      }
    }
  }

  // v evaluates to a value with a product at each component on path (the
  // components' indexes), never a thunk there: a pair made there, or a call whose
  // Bend return type has a pair there. A mutual loop's arms share a slot, so
  // only what each value is, not the type of the function at hand, says so.
  const pairAt = (v: Sx, path: number[]): boolean =>
    ends(v).every((t) => {
      if (path.length === 0) return isMake(t) || isRuntime(t) || Boolean(localCall(t)?.pairRet);
      if (isMake(t)) return pairAt((t as Sx[])[path[0] + 1], path.slice(1));
      const g = localCall(t);
      if (!g?.pairRet) return false;
      let ps = pairPartsOf(g.name)?.ret ?? null;
      for (const i of path) {
        if (!ps) return false;
        ps = ps.parts[i]?.sub ?? null;
      }
      return ps !== null;
    });

  // The shape of a split parameter: one level, and a component deeper where it is
  // read apart in the body taken apart above it, its Bend type is a pair, and
  // every value the loop's psetq gives the parameter has a pair there, by the
  // same rules pairParamUse applies to the parameter itself.
  for (const f of fns.values()) {
    for (const i of f.split) {
      const k0 = f.kinds[i];
      const p = f.params[i];
      const rec = (body: Sx, decls: Sx[], name: string, path: number[], k: ProdKind, ps: PairParts): PairSh => {
        const one = new Map<string, PairSh>([[name, sh_flat(k)]]);
        const b1 = takeApart(body, one);
        const d1 = decls.map((d) => takeApart(d, one));
        const out: PairSh[] = k.acc.map(() => null);
        k.acc.forEach((_, j) => {
          const sub = ps?.k === k ? ps.parts[j].sub : null;
          if (!sub) return;
          const cn = `${name}$${k.leaf[j]}`;
          const cp = [...path, j];
          if (!sx_has(b1, (a) => a === cn)) return;
          if (pairParamUse(f.body, f.decls, p, k0, f.pairRet && f.retK === k0, strictOf(k0), (v) => pairAt(v, cp), undefined, wholeOk(k0, true)) === null) return;
          if (pairParamUse(b1, d1, cn, sub.k, f.pairRet && f.retK === sub.k, strictOf(sub.k), undefined, undefined, wholeOk(sub.k, true)) !== "strict") return;
          out[j] = rec(b1, d1, cn, cp, sub.k, sub);
        });
        return { k, s: out };
      };
      f.shapes[i] = rec(f.body, f.decls, p, [], k0, pairPartsOf(f.name)?.params[i] ?? null);
    }
  }

  // The shape the forms in x read v apart to, at most ps: one level, as
  // readsApart found, and each component deeper where the rest reads it only
  // apart (pairParamUse's rule, with no whole use allowed).
  const letShape = (x: Sx, v: string, k: ProdKind, ps: PairSh): { k: ProdKind; s: PairSh[] } => {
    if (ps === null) return sh_flat(k);
    const rec = (form: Sx, name: string, ps: { k: ProdKind; s: PairSh[] }): { k: ProdKind; s: PairSh[] } => {
      const out: PairSh[] = ps.s.map(() => null);
      ps.s.forEach((sub, j) => {
        if (!sub) return;
        const cn = `${name}$${ps.k.leaf[j]}`;
        if (!sx_has(form, (a) => a === cn)) return;
        if (pairParamUse(form, [], cn, sub.k, false, strictOf(sub.k), undefined, undefined, wholeOk(sub.k, false)) !== "strict") return;
        out[j] = rec(takeApart(form, new Map([[cn, sh_flat(sub.k)]])), cn, sub);
      });
      return { k: ps.k, s: out };
    };
    return rec(x, v, ps);
  };

  // f, S, mv: the function and variant being written: S the shape of each split
  // parameter, mv the shape returned as values (null: one value). vars: the names
  // taken apart here by letForm, with their shapes; each is now its leaves
  // (<v>$f, <v>$s$f, ...). params: the split parameters' names and shapes.
  // pairVars: names bound to a product that is never a thunk, with its kind. ret: a cl:return here
  // returns from the body of a $mv twin, as values of shape rsh. vars and
  // pairVars hold the names of the scope at hand: a form that binds names gets a
  // copy, so a binding is seen only inside its own form.
  type Ctx = {
    f: PairFn | null;
    S: Map<number, PairSh>;
    mv: PairSh;
    vars: Map<string, PairSh>;
    params: Map<string, PairSh>;
    pairVars: Map<string, ProdKind>;
    ret: boolean;
    rsh: PairSh;
    n: { i: number };
  };
  const variants = new Set<string>();
  const queue: [PairFn, Map<number, PairSh>, PairSh, string][] = [];
  const perFn = new Map<string, number>();
  // for the report: the split parameters ("mv": the result) of a twin refused by the cap
  const capped = new Map<string, Set<number | "mv">>();
  const variant = (f: PairFn, S: Map<number, PairSh>, mv: PairSh): string | null => {
    if (S.size === 0 && !mv) return f.name;
    const keys = [...S.keys()].sort((a, b) => a - b);
    const name = f.name + (keys.length ? `$s${keys.map((i) => `${i}${sh_code(S.get(i)!)}`).join("_")}` : "") + (mv ? `$mv${sh_code(mv)}` : "");
    if (variants.has(name)) return name;
    const n = perFn.get(f.name) ?? 0;
    if (n >= PAIR_VARIANTS) {
      const c = capped.get(f.name) ?? new Set();
      for (const i of keys) c.add(i);
      if (mv) c.add("mv");
      capped.set(f.name, c);
      return null;
    }
    perFn.set(f.name, n + 1);
    variants.add(name);
    queue.push([f, new Map(keys.map((i) => [i, S.get(i)!])), mv, name]);
    return name;
  };
  const trivial = (x: Sx): boolean =>
    typeof x === "string" || (x[0] === "bpass" && x.length === 2 && typeof x[1] === "string") || x[0] === "quote";
  // A whole use of a name taken apart, and its shape: a marker takeApart left,
  // or a name letForm took apart.
  const taken = (x: Sx, c: Ctx): [string, PairSh] | null => {
    if (typeof x !== "string" && x[0] === PAIR_TAKEN) return [x[1] as string, sh_dec(x[2] as string)];
    const u = sx_unwrap(x);
    return typeof u === "string" && c.vars.has(u) ? [u, c.vars.get(u)!] : null;
  };
  // c with the names a form binds hidden in its body
  const hideIn = (c: Ctx, names: string[]): Ctx => {
    if (!names.some((v) => c.vars.has(v) || c.pairVars.has(v))) return c;
    const out = { ...c, vars: new Map(c.vars), pairVars: new Map(c.pairVars) };
    for (const v of names) {
      out.vars.delete(v);
      out.pairVars.delete(v);
    }
    return out;
  };

  const fallback = (e: Sx, c: Ctx, sh: PairSh): Sx => {
    const v = R(e, c);
    if (typeof v === "string") return ["values", ...sh_reads(v, sh)];
    return ["let", [["$pr", v]], ["values", ...sh_reads("$pr", sh)]];
  };

  // form returns the leaves of shape have as values; the same with the leaves of want.
  const adaptMv = (form: Sx, have: PairSh, want: PairSh, c: Ctx): Sx => {
    if (sh_eq(have, want)) return form;
    const ts = sh_leaves(have, "").map(() => `$t${++c.n.i}`);
    let j = 0;
    const tree = (s: PairSh): PairLeaves => (s === null ? { leaf: ts[j++] } : { k: s.k, parts: s.s.map(tree) });
    return ["multiple-value-bind", ts, form, ["values", ...sh_adapt(tree(have), want)]];
  };

  // The values a, which is a pair, gives in shape sh, in the order they run: a
  // whole value (one), forms that read leaves already at hand (forms), or an
  // expression whose values are leaves (mv). reads: a variable is read apart in
  // place; top: a's own (bforce v) is the variable v, which holds a pair.
  type Item = { k: "one"; e: Sx } | { k: "forms"; forms: Sx[] } | { k: "mv"; e: Sx; sh: PairSh };
  const plan = (a: Sx, sh: PairSh, c: Ctx, reads: boolean, top: boolean): Item[] => {
    if (sh === null) return [{ k: "one", e: a }];
    const tk = taken(a, c);
    if (tk) return [{ k: "forms", forms: sh_adapt(sh_names(tk[0], tk[1]), sh) }];
    if (makeK(a) === sh.k) return (a as Sx[]).slice(1).flatMap((y, i) => plan(y, sh.s[i], c, true, false));
    const u = top ? sx_unwrap(a) : a;
    if (reads && typeof u === "string") return [{ k: "forms", forms: sh_reads(u, sh) }];
    return [{ k: "mv", e: a, sh }];
  };
  // (head v...) with the values items give, which still run in the order they
  // did: a value before the last mv item that is not a variable or a constant is
  // bound first.
  const spread = (head: string, items: Item[], c: Ctx): Sx => {
    const last = Math.max(-1, ...items.map((it, k) => (it.k === "mv" ? k : -1)));
    const wraps: ((inner: Sx) => Sx)[] = [];
    const out: Sx[] = [];
    const hold = (v: Sx, k: number): Sx => {
      if (k >= last || trivial(v)) return v;
      const t = `$t${++c.n.i}`;
      wraps.push((inner) => ["let", [[t, v]], inner]);
      return t;
    };
    items.forEach((it, k) => {
      if (it.k === "one") return out.push(hold(R(it.e, c), k));
      if (it.k === "forms") return out.push(...it.forms);
      const ts = sh_leaves(it.sh, "").map(() => `$t${++c.n.i}`);
      const m = M(it.e, c, it.sh);
      wraps.push((inner) => ["multiple-value-bind", ts, m, inner]);
      out.push(...ts);
    });
    return wraps.reduceRight((inner, w) => w(inner), [head, ...out] as Sx);
  };

  // A call of variant `name` of f, whose parameters in S take apart the pairs args
  // gives there; the arguments still run in the order they did.
  const callWith = (f: PairFn, name: string, args: Sx[], S: Map<number, PairSh>, c: Ctx): Sx =>
    spread(name, args.flatMap((a, j): Item[] => (S.has(j) ? plan(a, S.get(j)!, c, true, true) : [{ k: "one", e: a }])), c);

  // A call of a function of this file: to a split twin where an argument it takes
  // apart is a pair being made, as deep as it is made; to the $mv twin where the
  // caller wants values, as deep as both want and the twin can give.
  const call = (x: Sx[], mv: PairSh, c: Ctx): Sx => {
    const f = localCall(x)!;
    const args = x.slice(1);
    let S = new Map<number, PairSh>();
    for (const i of [...f.split].sort((a, b) => a - b)) {
      const ps = prodSh(args[i], c);
      const m = ps === undefined ? null : sh_meet(f.shapes[i], ps);
      if (m) S.set(i, m);
    }
    const want = mv && sh_meet(mv, retSh.get(f.name) ?? sh_flat(mv.k));
    let name = variant(f, S, want);
    if (name === null) {
      S = new Map();
      name = variant(f, S, want);
      if (name === null) return mv ? fallback(x, { ...c, ret: false }, mv) : [f.name, ...args.map((a) => R(a, c))];
    }
    const out = callWith(f, name, args, S, c);
    return mv ? adaptMv(out, want, mv, c) : out;
  };

  // Every occurrence of v, a product of kind k, in x is read apart: through k's readers, or
  // handed whole to a loop parameter that is or will be taken apart, or, a record,
  // to a parameter of a def of this file that is taken apart, alone or as a field
  // of a record made there. Any other
  // occurrence, a binding of v among them, answers no: so v is never bound again
  // inside x, and x reads only the v it is asked about.
  const readsApart = (x: Sx, v: string, k: ProdKind, c: Ctx): boolean => {
    if (typeof x === "string") return x !== v;
    if (sx_read_of(x, v, k) >= 0) return true;
    const g = passKind(k) ? localCall(x) : null;
    if (g) {
      // v as a field of a record made as an argument that is taken apart
      const inMake = (y: Sx): boolean => (y as Sx[]).slice(1).every((z) => sx_unwrap(z) === v || (isMake(z) ? inMake(z) : readsApart(z, v, k, c)));
      return x.slice(1).every((y, j) =>
        sx_unwrap(y) === v ? g.split.has(j) && g.kinds[j] === k : isMake(y) && g.split.has(j) && g.kinds[j] === makeK(y) ? inMake(y) : readsApart(y, v, k, c),
      );
    }
    if (x[0] === "cl:psetq" && c.f) {
      for (let i = 1; i < x.length; i += 2) {
        const val = x[i + 1] ?? "nil";
        const t = c.f.params.indexOf(x[i] as string);
        if (sx_unwrap(val) === v && t >= 0 && (c.S.has(t) || c.f.lazy.has(t))) continue;
        if (!readsApart(val, v, k, c)) return false;
      }
      return true;
    }
    return x.every((y) => readsApart(y, v, k, c));
  };

  // The same of x, an end of a let's body that is wanted as the leaves of sh: v, a
  // record, may also stand as a field of a product x makes, where sh takes that
  // field apart: its leaves are then values of the result.
  const readsApartEnd = (x: Sx, v: string, k: ProdKind, c: Ctx, sh: PairSh): boolean => {
    if (sh === null || !passKind(k) || typeof x === "string" || typeof x[0] !== "string") return readsApart(x, v, k, c);
    const h = x[0];
    if (makeK(x) === sh.k) return x.slice(1).every((z, i) => (sx_unwrap(z) === v ? sh.s[i]?.k === k : readsApartEnd(z, v, k, c, sh.s[i])));
    if ((h === "let" || h === "let*" || h === "progn" || h === "cl:progn") && x.length >= 3)
      return x.slice(1, -1).every((y) => readsApart(y, v, k, c)) && readsApartEnd(x.at(-1)!, v, k, c, sh);
    if (h === "if" && x.length === 4) return readsApart(x[1], v, k, c) && readsApartEnd(x[2], v, k, c, sh) && readsApartEnd(x[3], v, k, c, sh);
    if (h === "the" && x.length === 3) return readsApartEnd(x[2], v, k, c, sh);
    return readsApart(x, v, k, c);
  };

  const bind = (b: Sx, c: Ctx): Sx => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => R(y, c))]);

  // A let or let*: a binding to a pair being made that the rest only reads apart
  // becomes multiple-value-bind, of the leaves of the shape letShape finds. tail
  // rewrites the last body form, in the scope it is given; want: the shape tail
  // wants that form's leaves in, where it wants values.
  const letForm = (x: Sx[], c: Ctx, tail: (e: Sx, c: Ctx) => Sx, want: PairSh = null): Sx => {
    const h = x[0] as string;
    const binds = x[1] as Sx[];
    const body = x.slice(2);
    // after[j]: the scope once bindings 0..j-1 are made; a let* binding's value
    // is read in after[j], a let binding's in c, the body in after[binds.length]
    const after: Ctx[] = [c];
    for (const b of binds) {
      const name = typeof b === "string" ? b : b[0];
      let next = after.at(-1)!;
      if (typeof name === "string") {
        next = hideIn(next, [name]);
        const bk = typeof b !== "string" && b.length === 2 ? strictKind(b[1]) : null;
        if (bk) {
          next = next === after.at(-1)! ? { ...next, pairVars: new Map(next.pairVars) } : next;
          next.pairVars.set(name, bk);
        }
      }
      after.push(next);
    }
    const at = (j: number): Ctx => (h === "let*" ? after[j] : c);
    const inner = after[binds.length];
    const plain = (): Sx => [
      h,
      binds.map((b, j) => bind(b, at(j))),
      ...body.slice(0, -1).map((y) => R(y, inner)),
      ...body.slice(-1).map((y) => tail(y, inner)),
    ];
    const declared = body.some((y) => typeof y !== "string" && y[0] === "declare");
    if (declared || body.length === 0 || (h === "let" && binds.length !== 1)) return plain();
    const i = binds.findIndex((b, j) => {
      if (typeof b === "string" || b.length !== 2 || typeof b[0] !== "string" || !producer(b[1])) return false;
      const v = b[0];
      const k = prodSh(b[1])?.k;
      return (
        k !== undefined &&
        binds.slice(j + 1).every((y) => readsApart(y, v, k, c)) &&
        body.slice(0, -1).every((y) => readsApart(y, v, k, c)) &&
        readsApartEnd(body.at(-1)!, v, k, c, want)
      );
    });
    if (i < 0) return plain();
    const [v, e] = binds[i] as [string, Sx];
    const made = prodSh(e, at(i))!;
    const k = made!.k;
    const take = (y: Sx): Sx => {
      const r = sx_read_of(y, v, k);
      return r >= 0 ? `${v}$${k.leaf[r]}` : typeof y === "string" ? y : y.map(take);
    };
    const pre = binds.slice(0, i).map((b, j) => bind(b, at(j)));
    let restBinds = binds.slice(i + 1).map(take);
    let restBody = body.map(take);
    const wrap: Sx[] = restBinds.length ? [h, restBinds, ...restBody] : ["progn", ...restBody];
    const sh = letShape(wrap, v, k, made);
    if (sh.s.some((x) => x !== null)) {
      const comps = new Map<string, PairSh>();
      sh.s.forEach((x, j) => {
        if (x) comps.set(`${v}$${k.leaf[j]}`, x);
      });
      const w = takeApartDeep(wrap, comps) as Sx[];
      if (restBinds.length) {
        restBinds = w[1] as Sx[];
        restBody = w.slice(2);
      } else restBody = w.slice(1);
    }
    const m = M(e, at(i), sh);
    const cv: Ctx = { ...after[i + 1], vars: new Map(after[i + 1].vars).set(v, sh) };
    const rest: Sx[] = restBinds.length
      ? [letForm([h, restBinds, ...restBody], cv, tail, want)]
      : [...restBody.slice(0, -1).map((y) => R(y, cv)), tail(restBody.at(-1)!, cv)];
    const lv = sh_leaves(sh, v);
    const mvb: Sx = ["multiple-value-bind", lv, m, ["declare", ["ignorable", ...lv]], ...rest];
    return pre.length ? [h, pre, mvb] : mvb;
  };

  // The loop's psetq and go, when it sets a lazy pair parameter not taken apart
  // here to a pair being made: a return of a call to the twin that takes it apart.
  const jump = (x: Sx[], c: Ctx): Sx | null => {
    const f = c.f;
    if (!f || !f.loop || f.lazy.size === 0 || x.length !== 3) return null;
    const [, set, go] = x;
    if (typeof set === "string" || set[0] !== "cl:psetq" || typeof go === "string" || go[0] !== "cl:go" || go[1] !== ":loop") return null;
    if (set.length !== 1 + 2 * f.params.length || !f.params.every((p, i) => set[1 + 2 * i] === p || set[1 + 2 * i] === f.spans.get(p))) return null;
    // a string kept as a cursor goes to the twin as the slice from its index, which
    // the twin's bstr-span takes apart again: one slice for the jump
    const vals = f.params.map((p, i): Sx => {
      const v = set[2 + 2 * i];
      if (set[1 + 2 * i] === p) return v;
      const at = typeof v === "string" ? v : "$cur-i";
      const s: Sx = ["if", [">=", at, `${p}_len`], '""', ["make-bstr-slice", p, at, `${p}_len`]];
      return typeof v === "string" ? s : ["let", [[at, v]], s];
    });
    const safe = (v: Sx, k: ProdKind): boolean => {
      const u = sx_unwrap(v);
      return strictOf(k)(v) || taken(v, c)?.[1]?.k === k || (typeof u === "string" && c.pairVars.get(u) === k);
    };
    const S = new Map(c.S);
    for (const i of f.lazy) if (!S.has(i) && safe(vals[i], f.kinds[i])) S.set(i, f.shapes[i]);
    if (S.size === c.S.size) return null;
    const name = variant(f, S, c.mv);
    if (name === null) return null;
    const sorted = new Map([...S.keys()].sort((a, b) => a - b).map((i) => [i, S.get(i)!]));
    return ["cl:return", callWith(f, name, vals, sorted, { ...c, ret: false })];
  };

  // x in a place that wants one value.
  const R = (x: Sx, c: Ctx): Sx => {
    if (typeof x === "string") return c.vars.has(x) ? sh_rebuild(sh_names(x, c.vars.get(x)!)) : x;
    if (x.length === 0) return x;
    const h = x[0];
    const tk = taken(x, c);
    if (tk) return sh_rebuild(sh_names(tk[0], tk[1]));
    if (typeof h !== "string") return x.map((y) => R(y, c));
    if (h === "quote" || h === "function" || h === "declare") return x;
    if (h === "cl:return" && c.ret && x.length === 2) return ["cl:return", M(x[1], c, c.rsh)];
    if (PAIR_NEST.has(h) && c.ret) return R(x, { ...c, ret: false });
    if (PAIR_BINDERS.has(h)) return [h, ...x.slice(1).map((y) => R(y, { ...c, pairVars: new Map() }))];
    if (h === "cl:progn") {
      const j = jump(x, c);
      if (j) return j;
    }
    if (h === "cl:psetq" && x.some((t, i) => i % 2 === 1 && typeof t === "string" && c.params.has(t))) {
      const out: Sx[] = [];
      let multi = false;
      for (let i = 1; i < x.length; i += 2) {
        const t = x[i] as string;
        const v = x[i + 1] ?? "nil";
        if (!c.params.has(t)) {
          out.push(t, R(v, c));
          continue;
        }
        const psh = c.params.get(t)!;
        const targets = sh_leaves(psh, t);
        let j = 0;
        for (const it of plan(v, psh, c, false, true)) {
          if (it.k === "one") out.push(targets[j++], R(it.e, c));
          else if (it.k === "forms") for (const fm of it.forms) out.push(targets[j++], fm);
          else {
            multi = true;
            const n = sh_leaves(it.sh, "").length;
            out.push(["values", ...targets.slice(j, j + n)], M(it.e, c, it.sh));
            j += n;
          }
        }
      }
      return [multi ? "cl:psetf" : "cl:psetq", ...out];
    }
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") return letForm(x, c, (y, ci) => R(y, ci));
    if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string") {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1].map((b) => bind(b, c)), ...x.slice(2).map((y) => R(y, ci))];
    }
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], ...x.slice(2).map((y) => R(y, ci))];
    }
    if (h === "multiple-value-bind" && x.length >= 3) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], R(x[2], c), ...x.slice(3).map((y) => R(y, ci))];
    }
    if (h === "cond") return [h, ...x.slice(1).map((cl) => (typeof cl === "string" ? cl : cl.map((y) => R(y, c))))];
    if (localCall(x)) return call(x, null, c);
    return [h, ...x.slice(1).map((y) => R(y, c))];
  };

  // x, which evaluates to a pair, in a place that wants the leaves of shape sh as values.
  const M = (x: Sx, c: Ctx, sh: PairSh): Sx => {
    const tk = taken(x, c);
    if (tk) return ["values", ...sh_adapt(sh_names(tk[0], tk[1]), sh)];
    if (typeof x === "string" || typeof x[0] !== "string") return fallback(x, c, sh);
    const h = x[0];
    if (sh !== null && makeK(x) === sh.k) return spread("values", x.slice(1).flatMap((y, i) => plan(y, sh.s[i], c, true, false)), c);
    if (isRuntime(x)) return adaptMv(PAIR_RUNTIME[h](x.slice(1).map((a) => R(a, c))), PAIR_FLAT, sh, c);
    if ((h === "let" || h === "let*") && x.length >= 3 && typeof x[1] !== "string") return letForm(x, c, (y, ci) => M(y, ci, sh), sh);
    if ((h === "progn" || h === "cl:progn") && x.length >= 2) return [h, ...x.slice(1, -1).map((y) => R(y, c)), M(x.at(-1)!, c, sh)];
    if (h === "multiple-value-bind" && x.length >= 4) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], R(x[2], c), ...x.slice(3, -1).map((y) => R(y, ci)), M(x.at(-1)!, ci, sh)];
    }
    if (h === "if" && x.length === 4) return ["if", R(x[1], c), M(x[2], c, sh), M(x[3], c, sh)];
    if (h === "cond" && x.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return ["cond", ...x.slice(1).map((cl) => [...(cl as Sx[]).slice(0, -1).map((y) => R(y, c)), M((cl as Sx[]).at(-1)!, c, sh)])];
    if (h === "the" && x.length === 3) return M(x[2], c, sh);
    if (h === "cl:prog" && x.length >= 2 && typeof x[1] !== "string") {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1].map((b) => bind(b, c)), ...x.slice(2).map((y) => R(y, { ...ci, ret: true, rsh: sh }))];
    }
    if (isGoodCall(x)) return call(x, sh, c);
    return fallback(x, c, sh);
  };

  const show = (name: string, params: string[], decls: Sx[], body: Sx): string =>
    `(defun ${name} (${params.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(body, 2)})\n`;
  const ctx = (f: PairFn, S: Map<number, PairSh>, mv: PairSh): Ctx => ({
    f,
    S,
    mv,
    vars: new Map(),
    params: new Map([...S].map(([i, sh]) => [f.params[i], sh])),
    pairVars: new Map(),
    ret: false,
    rsh: null,
    n: { i: 0 },
  });

  const out = defTexts.slice();
  const bodies = new Map<string, Sx>();
  for (const f of fns.values()) {
    const body = R(f.body, ctx(f, new Map(), null));
    bodies.set(f.name, body);
    if (sx_flat(body) !== sx_flat(f.body)) out[f.at] = prefix[f.at] + show(f.name, f.params, f.decls, body);
  }
  const twins: PairTwin[] = [];
  // for the report: each twin made, what it takes apart, and the leaves it declares t
  const made: { f: PairFn; S: number[]; mv: boolean; name: string; leafT: string[] }[] = [];
  while (queue.length > 0) {
    const [f, S, mv, name] = queue.shift()!;
    const leafT: string[] = [];
    made.push({ f, S: [...S.keys()], mv: mv !== null, name, leafT });
    const holds = (sh: PairSh, rec: boolean): boolean => sh !== null && ((sh.k !== TUPLE) === rec || sh.s.some((x) => holds(x, rec)));
    const kindsOf = (shs: PairSh[]): { rec: boolean; pair: boolean } => ({ rec: shs.some((x) => holds(x, true)), pair: shs.some((x) => holds(x, false)) });
    if (S.size) C.PAIR_TWIN_KINDS.set(mv ? name.slice(0, name.lastIndexOf("$mv")) : name, kindsOf([...S.values()]));
    if (mv) C.PAIR_TWIN_KINDS.set(name, kindsOf([mv]));
    const vars = new Map([...S].map(([i, sh]) => [f.params[i], sh]));
    const body0 = takeApartDeep(f.body, vars);
    const decls = f.decls.map((d) => takeApartDeep(d, vars));
    const c = ctx(f, S, mv);
    const body = mv ? M(body0, c, mv) : R(body0, c);
    if (sx_has(body, (a) => a === PAIR_TAKEN)) throw new Error(`pairCl: ${name} kept a marker`);
    const params = f.params.flatMap((p, i) => (S.has(i) ? sh_leaves(S.get(i)!, p) : [p]));
    if (S.size) decls.push(["declare", ["ignorable", ...[...S].flatMap(([i, sh]) => sh_leaves(sh, f.params[i]))]]);
    const lines: string[] = [];
    if (f.types && f.ret) {
      // a pair's components are values made before the pair, never thunks: they
      // have the types of A and B in A & B, even where the pair parameter is lazy
      const parts = pairPartsOf(f.name);
      const leafTypes = (ps: PairParts, sh: PairSh, at: string): string[] =>
        sh!.s.flatMap((s, j) => {
          const part = ps?.k === sh!.k ? ps.parts[j] : undefined;
          if (s === null) return [part?.t ?? "t"];
          // a leaf declared t because the Bend type has no product there, for the report
          if (!part?.sub) leafT.push(at + sh!.k.code[j]);
          return leafTypes(part?.sub ?? null, s, at + sh!.k.code[j]);
        });
      const types = f.types.flatMap((t, i) => (S.has(i) ? leafTypes(parts?.params[i] ?? null, S.get(i)!, "") : [t]));
      const ret = mv ? `(values ${leafTypes(parts?.ret ?? null, mv, "").join(" ")} &optional)` : sx_flat(f.ret);
      lines.push(`(declaim (ftype (function (${types.map(sx_flat).join(" ")}) ${ret}) ${name}))\n`);
    }
    twins.push({ name, f, head: lines.join(""), def: show(name, params, decls, body), body });
    C.PAIRS_REPORT.push(name);
  }
  if (C.REPORTING) {
    const syms = reportDefSyms();
    for (const f of fns.values()) {
      const pname = (i: number): string => reportParam(syms, f.name, i, f.params[i]);
      const sh = pairShape(f.name);
      if (!sh) continue;
      const rec = (text: string): number => recs.push({ at: f.at, fn: f.name, text });
      const mine = made.filter((t) => t.f === f);
      for (const t of mine) {
        const what = [
          ...(t.S.length ? [`takes ${t.S.map(pname).join(" and ")} apart`] : []),
          ...(t.mv ? ["returns the result as values"] : []),
        ];
        const leaf = t.leafT.length ? `, declaring t below the ${t.leafT.join(", ")} component, where the Bend type has no pair` : "";
        rec(`applied, twin ${t.name} ${what.join(" and ")}${leaf}`);
      }
      const cap = `${PAIR_VARIANTS} twins already made for this def`;
      for (const i of sh.params) {
        if (mine.some((t) => t.S.includes(i))) continue;
        const p = `parameter ${pname(i)}`;
        if (!f.split.has(i)) rec(`declined: ${p}: ${useWhy.get(f.name)?.[i] ?? "it is not only read apart"}`);
        else if (capped.get(f.name)?.has(i)) rec(`declined: ${p}: ${cap}`);
        else rec(`declined: ${p}: no call passes it a ${prodNoun(f.kinds[i])} made at the call`);
      }
      if (sh.ret && !mine.some((t) => t.mv)) {
        if (!f.pairRet) rec(`declined: the result: its Lisp type is ${f.ret === null ? "not declared" : sx_flat(f.ret)}, not a ${prodNoun(f.retK)}`);
        else if (!good.has(f.name))
          rec(
            f.retK === TUPLE
              ? "declined: the result: no end of the body makes a pair (a pair made there, an array read or swap, a Nat division, or a call of a def that makes one)"
              : "declined: the result: no end of the body makes a record (a record made there, or a call of a def that makes one)",
          );
        else if (capped.get(f.name)?.has("mv")) rec(`declined: the result: ${cap}`);
        else rec("declined: the result: no call takes it apart where it is made");
      }
    }
    flush();
  }
  const inline = pairInline(twins, fns, bodies);
  const extra = new Map<number, string[]>();
  for (const t of twins) {
    const decl = inline.has(t.name) ? `(declaim (inline ${t.name}))\n` : "";
    extra.set(t.f.at, [...(extra.get(t.f.at) ?? []), t.head + decl + t.def]);
  }
  return out.flatMap((t, i) => [t, ...(extra.get(i) ?? [])]);
}

