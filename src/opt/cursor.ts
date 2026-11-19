import { C } from "../context.ts";
import { report, reportDefSyms, reportParam, reportRef } from "../emit-cl.ts";
import type { Name } from "../emit-cl.ts";
import { sx_flat, sx_has, sx_show } from "./frames.ts";
import { PAIR_BINDERS, readBackWhy, sx_bound } from "./pairs.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- String Cursor Pass (pass 3 of peelCl) ----
// Pass 2 peels a loop whose string is only read at its head and stepped by one. A loop
// whose string also goes to other calls keeps it here as a cursor instead: the string's
// characters (base), the position of its head (index) and the end of its characters,
// the values bstr-span gives. Every use of a string s that is a cursor:
//   - (bstr-empty-p s), (bstr-head s), (bstr-length s): read at the index;
//   - (bstr-tail s), bound to t: t's index is s's plus one;
//   - an argument of a call where the callee takes a cursor (below): the callee's
//     variant that does, `<g>$cur<j>` for the positions j that take one, gets
//     (base index end) there; a reader of pass 1 that takes a cursor gets its $peel variant;
//   - the loop's own string set by its psetq to a cursor of the same string: the
//     index is set;
//   - any other use (stored in a record, put in a list or a rope, captured in a
//     closure or a thunk, passed to a callee that takes no cursor, returned): the
//     slice of base from the index to the end, made there, where the code before
//     the pass held that same slice (the same characters, held through the same base;
//     bstr-store copies it out as it did). A closure's or a thunk's slice is made
//     where the closure is made, and the closure holds it, not the base.
// A callee takes a cursor at parameter j when every use of that parameter, and of the
// names bound to its tails, is one of the first four, or a value it returns: every
// value it can return is then a suffix of that parameter ("" is its suffix at the end),
// and its variant returns the index of that suffix, which a caller binds as the index
// of a name (str.drop: the index after the characters it drops).
// Whether a callee takes a cursor is a greatest fixed point over the defs: a callee
// that passes the string on, to a callee that does not, does not. A call of the def
// itself takes no cursor. A variant is made only for the calls that use it, at most
// CUR_VARIANTS per def; past that a call passes the slice as before. A variant whose
// body cannot be made in cursor form is refused: no call names it, and the fixed point
// is run again without it.
// A loop is peeled when its string parameter's type is bend-string-val (never a
// thunk), it walks it (a bstr-tail or a call that returns a suffix of it), and every
// value its psetq gives it is a cursor of that same string: it then binds the cursor
// with bstr-span on entry, as pass 2 does. A closure never reads the loop's own index
// variable, which the psetq changes: only names bound inside a round.
// The pass reads the defs back as s-expressions; a def whose text holds more than one
// defun, or that it cannot read back, is left as it is.

export const CUR_VARIANTS = 8;

type CurDef = {
  at: number;
  name: string;
  head: string;
  params: string[];
  types: string[] | null;
  ret: Sx | null;
  inline: boolean;
  decls: Sx[];
  body: Sx;
  loop: boolean;
};
// a name that is a cursor: its string's base and end, its index, the parameter it
// comes from (org); conv: the name itself is no longer bound (a let gave its index a
// name instead); mut: the index is the loop's own variable, which its psetq sets
type Cur = { base: string; len: string; idx: Sx; org: string; conv: boolean; mut: boolean };
type CurCtx = { env: Map<string, Cur>; tail: boolean; ret: boolean; lam: boolean; where: string };
type CurRun = {
  def: CurDef;
  K: number[];
  entry: boolean;
  final: boolean;
  suffix: string | null;
  loopK: Set<string>;
  fails: string[];
  mats: string[];
  results: (string | null)[];
  walks: number;
  via: Set<string>;
  broken: boolean;
};

export function cursorCl(raw: string[], pass2: string[], readers: Map<string, number>): string[] {
  const defs = new Map<string, CurDef>();
  const unread = new Map<number, string>();
  raw.forEach((text, at) => {
    const d = text.search(/^\(defun /m);
    if (d < 0) return;
    if (text.indexOf("\n(defun ", d + 1) >= 0) return unread.set(at, readBackWhy.several(text));
    if (sx_unreadable(text)) return unread.set(at, readBackWhy.unreadable);
    const head = sx_parse(text.slice(0, d));
    const forms = sx_parse(text.slice(d));
    if (forms.length !== 1 || !head.every((f) => typeof f !== "string" && f[0] === "declaim")) return unread.set(at, readBackWhy.notDeclaim);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string" || !params.every((p) => typeof p === "string" && !p.startsWith("&")))
      return unread.set(at, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return unread.set(at, readBackWhy.body);
    let types: string[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length && ft[1].every((t) => typeof t === "string")) {
          types = ft[1] as string[];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    const body = rest[0];
    const loop = typeof body !== "string" && body[0] === "cl:prog" && body.includes(":loop") && typeof body[1] !== "string";
    defs.set(name, { at, name, head: text.slice(0, d), params: params as string[], types, ret, inline, decls, body, loop });
  });

  const key = (g: string, j: number): string => `${g}#${j}`;
  const STR = "bend-string-val";
  // whether parameter j of g takes a cursor, and whether g then returns a suffix of it
  const ok = new Map<string, boolean>();
  const suf = new Map<string, boolean>();
  for (const d of defs.values()) d.params.forEach((_, j) => {
    const k = key(d.name, j);
    if (d.types?.[j] === STR) suf.set(k, true);
    // A pass-1 reader may lack an ftype. Check its use of the cursor anyway;
    // only a declared string parameter can get a $cur variant.
    if (suf.has(k) || readers.get(d.name) === j) ok.set(k, true);
  });

  // the variants made, by def
  let made = new Map<string, Map<string, number[]>>();
  // the variants whose body could not be made in cursor form: no call takes one, and
  // a caller passes the string to the def itself instead
  const refused = new Set<string>();
  let queue: [CurDef, number[], string][] = [];
  const variantOk = (g: CurDef, name: string, P: number[]): boolean => {
    const m = made.get(g.name) ?? new Map<string, number[]>();
    if (m.has(name)) return true;
    if (m.size >= CUR_VARIANTS) return false;
    m.set(name, P);
    made.set(g.name, m);
    queue.push([g, P, name]);
    return true;
  };
  // the variants a loop asked for, given back when the loop is declined: a variant
  // nothing calls would only take a place under the cap
  const unask = (mark: number): void => {
    for (const [g, , name] of queue.splice(mark)) made.get(g.name)!.delete(name);
  };

  const WRAP = new Set(["bpass", "bforce", "beager"]);
  const SETS = new Set(["setq", "cl:setq", "setf", "cl:setf", "psetf", "cl:psetf", "cl:psetq", "psetq"]);
  const isLambda = (x: Sx): boolean => typeof x !== "string" && (x[0] === "lambda" || x[0] === "cl:lambda") && x.length >= 2;
  const STRUCT = new Set(["let", "let*", "progn", "cl:progn", "if", "cond", "multiple-value-bind"]);
  const describe = (h: string): string => {
    if (defs.has(h)) return `passed to ${reportRef(h)}, which takes no cursor there`;
    if (h === "make-bthunk") return "delayed in a thunk";
    if (h === "cons" || h === "list") return "put in a list";
    if (h === "bstr-con" || h === "bstr-append") return `put in a string by ${h}`;
    if (h.startsWith("make-")) return `stored in a record (${h})`;
    if (h === "funcall") return "passed to a closure";
    return `used by ${h}`;
  };
  const slice = (cur: Cur, idx: Sx): Sx => {
    const at = typeof idx === "string" ? idx : "$cur-i";
    const form: Sx = ["if", [">=", at, cur.len], '""', ["make-bstr-slice", cur.base, at, cur.len]];
    return typeof idx === "string" ? form : ["let", [[at, idx]], form];
  };

  // a parameter of a def by its Bend name, for the report
  const syms = C.REPORTING ? reportDefSyms() : new Map<string, Name>();
  const pname = (d: CurDef, k: number): string => reportParam(syms, d.name, k, d.params[k]);

  const runDef = (def: CurDef, K: number[], entry: boolean, final: boolean, suffix: string | null): { run: CurRun; body: Sx } => {
    const run: CurRun = { def, K, entry, final, suffix, loopK: new Set(), fails: [], mats: [], results: [], walks: 0, via: new Set(), broken: false };
    const env = new Map<string, Cur>();
    for (const k of K) {
      const p = def.params[k];
      env.set(p, { base: p, len: `${p}_len`, idx: `${p}_i`, org: p, conv: false, mut: def.loop });
      if (def.loop) run.loopK.add(p);
    }

    const hide = (c: CurCtx, names: string[]): CurCtx => {
      if (!names.some((n) => c.env.has(n))) return c;
      const e = new Map(c.env);
      for (const n of names) e.delete(n);
      return { ...c, env: e };
    };
    const at = (c: CurCtx, where?: string): CurCtx => ({ ...c, tail: false, where: where ?? c.where });

    // the callee's positions that take a cursor at this call, and its variant
    type CallPlan = { P: number[]; peel: boolean; name: string; suf: number | null };
    const plan = (x: Sx[], c: CurCtx): CallPlan | null => {
      const g = defs.get(x[0] as string);
      const args = x.slice(1);
      if (!g || g.name === def.name || g.params.length !== args.length) return null;
      const r = readers.get(g.name);
      const cv = args.map((a) => isCv(a, c) !== null);
      if (r !== undefined && cv[r] && ok.get(key(g.name, r)) && cv.filter(Boolean).length === 1)
        return { P: [r], peel: true, name: `${g.name}$peel`, suf: null };
      const P = args.flatMap((_, j) => (cv[j] && g.types?.[j] === STR && ok.get(key(g.name, j)) ? [j] : []));
      if (P.length === 0) return null;
      const name = `${g.name}$cur${P.join("_")}`;
      if (refused.has(name)) return null;
      if (final && !variantOk(g, name, P)) return null;
      const s = P.find((j) => suf.get(key(g.name, j)));
      return { P, peel: false, name, suf: s ?? null };
    };
    const isCv = (e: Sx, c: CurCtx): Cur | null => {
      if (typeof e === "string") return c.env.get(e) ?? null;
      if (e.length === 2 && (WRAP.has(e[0] as string) || e[0] === "bstr-tail")) return isCv(e[1], c);
      if (e.length === 3 && e[0] === "the") return isCv(e[2], c);
      if (typeof e[0] === "string" && defs.has(e[0])) {
        const p = plan(e, c);
        return p && p.suf !== null ? isCv(e[1 + p.suf], c) : null;
      }
      return null;
    };
    const useCur = (cur: Cur, c: CurCtx): void => {
      if (cur.mut && c.lam) run.fails.push("a closure reads the loop's own string, which the loop sets");
    };
    const idxOf = (e: Sx, c: CurCtx): Sx => {
      if (typeof e === "string") {
        const cur = c.env.get(e)!;
        useCur(cur, c);
        return cur.idx;
      }
      if (e.length === 2 && WRAP.has(e[0] as string)) return idxOf(e[1], c);
      if (e.length === 3 && e[0] === "the") return idxOf(e[2], c);
      run.walks++;
      if (e[0] === "bstr-tail") return ["the", "fixnum", ["1+", idxOf(e[1], c)]];
      return call(e, c).form;
    };
    const call = (x: Sx[], c: CurCtx): { form: Sx; suf: Cur | null } => {
      const g = x[0] as string;
      const args = x.slice(1);
      const p = plan(x, c);
      const other = (a: Sx): Sx => W(a, at(c, describe(g)));
      if (!p) return { form: [g, ...args.map(other)], suf: null };
      run.via.add(g);
      if (p.peel) {
        const j = p.P[0];
        const cur = isCv(args[j], c)!;
        const before = args.slice(0, j).map(other);
        const idx = idxOf(args[j], c);
        const after = args.slice(j + 1).map(other);
        // $peel takes the index at the end. A computed index must run before later
        // arguments, but after earlier ones. Bind those arguments as-is, including thunks.
        if (typeof idx !== "string" && after.length) {
          const names = before.map((_, i) => `$cur-arg${i}`);
          const binds = before.map((a, i) => [names[i], a]);
          const form = [p.name, ...names, cur.base, ...after, "$cur-i", cur.len];
          return { form: ["let", [...binds, ["$cur-i", idx]], form], suf: null };
        }
        return { form: [p.name, ...before, cur.base, ...after, idx, cur.len], suf: null };
      }
      const form: Sx[] = [p.name];
      args.forEach((a, i) => {
        if (!p.P.includes(i)) return form.push(other(a));
        const cur = isCv(a, c)!;
        form.push(cur.base, idxOf(a, c), cur.len);
      });
      return { form, suf: p.suf === null ? null : isCv(args[p.suf], c) };
    };
    const decl = (d: Sx[], c: CurCtx): Sx[] | null => {
      const specs = d.slice(1).flatMap((s): Sx[] => {
        if (typeof s === "string") return [s];
        const conv = (n: Sx): boolean => typeof n === "string" && c.env.get(n)?.conv === true;
        if (s[0] === "ignorable" || s[0] === "ignore") return [s.map((n) => (conv(n) ? `${n}_i` : n))];
        const first = s[0] === "type" ? 2 : 1;
        const kept = s.filter((n, i) => i < first || !conv(n));
        return kept.length > first ? [kept] : [];
      });
      return specs.length ? ["declare", ...specs] : null;
    };
    const body = (xs: Sx[], c: CurCtx): Sx[] =>
      xs.flatMap((y, i): Sx[] => {
        if (typeof y !== "string" && y[0] === "declare") {
          const d = decl(y, c);
          return d ? [d] : [];
        }
        return [W(y, i === xs.length - 1 ? c : at(c))];
      });
    // a value the function returns: "" is the suffix of any string at its end ("*")
    const result = (x: Sx, c: CurCtx): Sx => {
      const cur = isCv(x, c);
      const none = !cur && x === '""';
      run.results.push(cur ? cur.org : none ? "*" : null);
      if (!entry && !final && (cur || none)) return x;
      if (!entry && suffix !== null && (none || cur?.org === suffix)) return none ? env.get(suffix)!.len : idxOf(x, c);
      if (!entry && final && suffix !== null) run.broken = true;
      if (cur) {
        const idx = idxOf(x, c);
        run.mats.push("returned");
        return slice(cur, idx);
      }
      return W(x, at(c));
    };

    const W = (x: Sx, c: CurCtx): Sx => {
      if (typeof x === "string") {
        const cur = c.env.get(x);
        if (c.tail) return result(x, c);
        if (!cur) return x;
        useCur(cur, c);
        run.mats.push(c.where);
        return slice(cur, cur.idx);
      }
      if (x.length === 0) return x;
      const h = x[0];
      if (typeof h !== "string") return x.map((y) => W(y, at(c)));
      if (h === "quote") return x;
      if (h === "function") {
        if (sx_has(x, (a) => c.env.has(a))) run.fails.push("it is used inside a function form, which the pass does not follow");
        return x;
      }
      if (h === "declare") return decl(x, c) ?? ["declare"];
      if (c.tail && !STRUCT.has(h)) return result(x, c);
      if (PAIR_BINDERS.has(h)) {
        if (sx_has(x, (a) => c.env.has(a))) run.fails.push(`it is used inside a ${h} form, which the pass does not follow`);
        return x;
      }
      if (h === "cl:return" && x.length === 2) return ["cl:return", W(x[1], { ...c, tail: c.ret })];
      if (h === "let" || h === "let*") {
        if (x.length < 2 || typeof x[1] === "string") return x.map((y) => W(y, at(c)));
        const inner: CurCtx = { ...c, env: new Map(c.env) };
        const binds = x[1].map((b): Sx => {
          if (typeof b === "string") {
            inner.env.delete(b);
            return b;
          }
          const name = b[0] as string;
          const vc = at(h === "let*" ? { ...inner, env: new Map(inner.env) } : c, "bound to a name");
          const cur = b.length === 2 ? isCv(b[1], vc) : null;
          if (cur && !(cur.mut && c.lam)) {
            const idx = idxOf(b[1], vc);
            inner.env.set(name, { base: cur.base, len: cur.len, idx: `${name}_i`, org: cur.org, conv: true, mut: false });
            return [`${name}_i`, idx];
          }
          inner.env.delete(name);
          return [b[0], ...b.slice(1).map((y) => W(y, vc))];
        });
        return [h, binds, ...body(x.slice(2), inner)];
      }
      if (h === "progn" || h === "cl:progn") return [h, ...body(x.slice(1), c)];
      if (h === "if" && x.length >= 3) return [h, W(x[1], at(c)), ...x.slice(2).map((y) => W(y, c))];
      if (h === "cond")
        return [
          h,
          ...x.slice(1).map((cl) => {
            if (typeof cl === "string" || cl.length === 0) return cl;
            if (cl.length === 1) return [W(cl[0], c)];
            return [W(cl[0], at(c)), ...body(cl.slice(1), c)];
          }),
        ];
      if (h === "multiple-value-bind" && x.length >= 3) return [h, x[1], W(x[2], at(c)), ...body(x.slice(3), hide(c, sx_bound(x[1])))];
      if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string") {
        const binds = x[1].map((b) => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => W(y, at(c)))]));
        const ci = { ...hide(c, sx_bound(x[1])), tail: false, ret: false };
        return [h, binds, ...body(x.slice(2), ci)];
      }
      if (isLambda(x)) return closure(x as Sx[], c, "captured in a closure", (f) => f);
      if (h === "make-bthunk" && x.length === 2 && isLambda(x[1])) return closure(x[1] as Sx[], c, "delayed in a thunk", (f) => [h, f]);
      if (SETS.has(h) && x.slice(1).some((a, i) => i % 2 === 0 && typeof a === "string" && c.env.has(a) && !(h.endsWith("psetq") && run.loopK.has(a))))
        run.fails.push(`it sets a name of the string by ${h}, which the pass does not follow`);
      if (h === "cl:psetq" || h === "psetq") {
        const out: Sx[] = [h];
        for (let i = 1; i < x.length; i += 2) {
          const t = x[i] as string;
          const v = x[i + 1] ?? "nil";
          if (!run.loopK.has(t)) {
            out.push(t, W(v, at(c, "kept in a loop variable")));
            continue;
          }
          const cur = isCv(v, c);
          if (!cur || cur.org !== t) {
            run.fails.push(`the loop sets ${pname(def, def.params.indexOf(t))} to ${cur ? "a part of another string" : "a string it did not read from it"}`);
            out.push(t, W(v, at(c)));
            continue;
          }
          out.push(`${t}_i`, idxOf(v, c));
        }
        return out;
      }
      if (x.length === 2 && (h === "bstr-empty-p" || h === "bstr-head" || h === "bstr-length")) {
        const cur = isCv(x[1], c);
        if (cur) {
          const i = idxOf(x[1], c);
          if (h === "bstr-empty-p") return [">=", i, cur.len];
          if (h === "bstr-head") return ["char-code", ["schar", cur.base, i]];
          return ["the", "fixnum", ["max", "0", ["-", cur.len, i]]];
        }
      }
      if (h === "bstr-tail" && x.length === 2) {
        const cur = isCv(x[1], c);
        if (cur) {
          run.mats.push(c.where);
          return slice(cur, idxOf(x, c));
        }
      }
      if (defs.has(h)) {
        const r = call(x, c);
        if (!r.suf) return r.form;
        run.mats.push(c.where);
        return slice(r.suf, r.form);
      }
      const where = WRAP.has(h) || h === "the" || h === "bstr-store" ? c.where : describe(h);
      return [h, ...x.slice(1).map((y) => W(y, at(c, where)))];
    };

    // A closure, or a thunk, outlives the round that makes it: each string it captures
    // is the slice made where it is made, as before the pass, never the cursor, whose
    // base the closure would keep alive (a slice at the end is "", which keeps nothing).
    // Its body is not run; inside it, the names are strings.
    const closure = (lam: Sx[], c: CurCtx, where: string, wrap: (f: Sx) => Sx): Sx => {
      const inner = hide(c, sx_bound(lam[1]));
      const caught = [...inner.env.keys()].filter((n) => lam.slice(2).some((y) => sx_has(y, (a) => a === n)));
      const binds: Sx[] = [];
      for (const n of caught) {
        const cur = inner.env.get(n)!;
        // the loop's own string: the closure would read the variable its psetq sets
        if (cur.mut) {
          run.fails.push("a closure reads the loop's own string, which the loop sets");
          continue;
        }
        run.mats.push(where);
        binds.push([n, slice(cur, cur.idx)]);
      }
      const ci: CurCtx = { ...hide(inner, caught), tail: false, ret: false, lam: true, where };
      const form = wrap([lam[0], lam[1], ...body(lam.slice(2), ci)]);
      return binds.length ? ["let", binds, ["declare", ["ignorable", ...binds.map((b) => (b as Sx[])[0])]], form] : form;
    };

    const top: CurCtx = { env, tail: !def.loop, ret: false, lam: false, where: "returned" };
    let out: Sx;
    if (def.loop) {
      const prog = def.body as Sx[];
      const binds = (prog[1] as Sx[]).map((b) => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => W(y, at(top)))]));
      out = [prog[0], binds, ...body(prog.slice(2), { ...hide(top, sx_bound(prog[1])), tail: false, ret: true })];
    } else out = W(def.body, top);
    return { run, body: out };
  };

  // the greatest fixed point: a parameter takes a cursor until a use shows it cannot.
  // Each round that changes something sets a key of ok or suf from true to false, and
  // none is set back, so it ends after at most as many rounds as there are keys.
  const settle = (): void => {
    for (;;) {
      let changed = false;
      for (const d of defs.values()) {
        d.params.forEach((_, j) => {
          const k = key(d.name, j);
          if (!ok.get(k)) return;
          const { run } = runDef(d, [j], false, false, null);
          const cvs = run.results.filter((o) => o !== null && o !== "*").length;
          const s = cvs > 0 && run.results.every((o) => o !== null);
          const o = run.fails.length === 0 && run.mats.length === 0 && (s || cvs === 0);
          if (!o) {
            ok.set(k, false);
            suf.set(k, false);
            changed = true;
          } else if (suf.get(k) && !s) {
            suf.set(k, false);
            changed = true;
          }
        });
      }
      if (!changed) break;
    }
  };
  settle();
  // for the report: suf before the cap took any key out of it
  const uncapped = new Map(suf);
  let capped = false;

  // the loops: each string parameter it walks; why each one that walks a string is not peeled
  const why = new Map<number, string>();
  type Peeled = { d: CurDef; K: number[]; text: string; run: CurRun };
  for (;;) {
    made = new Map();
    queue = [];
    const peeled = new Map<number, Peeled>();
    why.clear();
    raw.forEach((text, at) => {
      if (pass2[at] !== text || !text.includes("(cl:go :loop)")) return;
      // a loop that steps by bstr-tail is reported even where the pass cannot read it; one
      // that steps only through a callee that returns a suffix is found by runDef below
      const tails = text.includes("(bstr-tail ");
      const d = [...defs.values()].find((x) => x.at === at);
      if (!d) return void (tails && why.set(at, unread.get(at) ?? "its Lisp is not one defun the pass reads"));
      if (!d.loop) return void (tails && why.set(at, "it is not a loop of its own (it is part of a loop that runs several defs)"));
      const strs = d.params.flatMap((_, k) => (d.types?.[k] === STR ? [k] : []));
      const K: number[] = [];
      let first = "";
      for (const k of strs) {
        const { run } = runDef(d, [k], true, false, null);
        if (run.walks > 0 && run.fails.length) first ||= `parameter ${pname(d, k)}: ${run.fails[0]}`;
        else if (run.walks > 0) K.push(k);
      }
      // the string it steps through is read from a record, or is a parameter that may hold a thunk
      if (K.length === 0 && C.REPORTING && capped && first) {
        // whether the loop steps through a callee whose suffix the cap took away
        const now = new Map(suf);
        uncapped.forEach((v, k) => suf.set(k, v));
        const walked = strs.some((k) => {
          const { run } = runDef(d, [k], true, false, null);
          return run.walks > 0 && run.fails.length === 0;
        });
        now.forEach((v, k) => suf.set(k, v));
        if (walked) first = `a callee it steps through gives back a suffix of its string only through a variant past the cap of ${CUR_VARIANTS} cursor variants per def, so it gives back a string; ${first}`;
      }
      if (K.length === 0) return void ((tails || first) && why.set(at, first || "the string it steps through is not a parameter of its loop that never holds a thunk"));
      const mark = queue.length;
      const { run, body } = runDef(d, K, true, true, null);
      if (run.fails.length) {
        unask(mark);
        return void why.set(at, run.fails[0]);
      }
      let wrapped: Sx = body;
      for (const k of [...K].reverse()) {
        const p = d.params[k];
        wrapped = ["multiple-value-bind", [p, `${p}_i`, `${p}_len`], ["bstr-span", p], ["declare", ["ignorable", p], ["type", "bend-str", p], ["type", "fixnum", `${p}_i`, `${p}_len`]], wrapped];
      }
      const out = `${d.head}(defun ${d.name} (${d.params.join(" ")})\n` + d.decls.map((x) => `  ${sx_flat(x)}\n`).join("") + `  ${sx_show(wrapped, 2)})\n`;
      peeled.set(at, { d, K, text: out, run });
    });
    // the variants the peeled loops call, and those the variants call
    const variants = new Map<number, string[]>();
    let broken: string | null = null;
    let failed: string | null = null;
    while (queue.length > 0) {
      const [g, P, name] = queue.shift()!;
      const s = P.find((j) => suf.get(key(g.name, j)));
      const { run, body } = runDef(g, P, false, true, s === undefined ? null : g.params[s]);
      if (run.broken) {
        broken = key(g.name, s!);
        break;
      }
      // a use its body could not keep in cursor form (its loop's psetq given a string
      // the cap kept from being a cursor, a closure that reads the loop's own string, a
      // form the pass does not follow): the body would be wrong, so there is no variant
      if (run.fails.length) {
        failed = name;
        break;
      }
      const types = g.types!.flatMap((t, j) => (P.includes(j) ? ["bend-str", "fixnum", "fixnum"] : [t]));
      const params = g.params.flatMap((p, j) => (P.includes(j) ? [p, `${p}_i`, `${p}_len`] : [p]));
      const ret = s === undefined ? sx_flat(g.ret!) : "(values fixnum &optional)";
      const text =
        `(declaim (ftype (function (${types.join(" ")}) ${ret}) ${name}))\n` +
        (g.inline ? `(declaim (inline ${name}))\n` : "") +
        `(defun ${name} (${params.join(" ")})\n` +
        g.decls.map((x) => `  ${sx_flat(x)}\n`).join("") +
        `  (declare (ignorable ${P.flatMap((j) => [g.params[j], `${g.params[j]}_i`, `${g.params[j]}_len`]).join(" ")}))\n` +
        `  ${sx_show(body, 2)})\n`;
      variants.set(g.at, [...(variants.get(g.at) ?? []), text]);
    }
    if (broken !== null) {
      // the cap refused a variant this variant's suffix came through: it returns a
      // string, not an index, and so does every callee that returned its suffix in
      // turn; a loop that stepped through one of them keeps its string. Each try sets
      // a key of suf from true to false, so the tries end.
      suf.set(broken, false);
      capped = true;
      settle();
      continue;
    }
    if (failed !== null) {
      // the calls that asked for it pass their string to the def itself, and the fixed
      // point is run again with it gone: a callee that passed its cursor on to it takes
      // none. Each try refuses one more variant, and none comes back, so the tries end.
      refused.add(failed);
      settle();
      continue;
    }
    if (C.REPORTING) {
      raw.forEach((text, at) => {
        const d = [...defs.values()].find((x) => x.at === at);
        const fn = d?.name ?? text.match(/^\(defun (\S+)/m)?.[1];
        if (!fn) return;
        if (pass2[at] !== text) return report("peel", fn, "applied, its string read in place");
        const p = peeled.get(at);
        if (p) {
          const via = [...p.run.via].map((g) => reportRef(g));
          const mats = [...new Set(p.run.mats)];
          return report(
            "peel",
            fn,
            `applied, string ${p.K.map((k) => pname(p.d, k)).join(", ")} carried as a cursor${via.length ? ` through ${via.join(", ")}` : ""}${mats.length ? `; a slice made where it is ${mats.join("; ")}` : ""}`,
          );
        }
        const w = why.get(at);
        if (w !== undefined) report("peel", fn, `declined: ${w}`);
      });
    }
    return pass2.flatMap((text, at) => [peeled.get(at)?.text ?? text, ...(variants.get(at) ?? [])]);
  }
}

