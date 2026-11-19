import { C } from "../context.ts";
import { INLINE_CALLER_MAX, INLINE_EXP_MAX, INLINE_MAX, clSlotSym, ctorName, isBuiltinCtr, isExtern, js_tag, name_id, typeName } from "../codegen/naming.ts";
import { ctr_live, fun_of, tld_of, ty_adt } from "../frontend/terms.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "../lower/intrinsics.ts";
import { report, reportDefSyms, reportParam, reportRef } from "../report.ts";
import type { HTerm, Name } from "../emit-cl.ts";
import { sx_flat, sx_has, sx_show } from "./frames.ts";
import { pairUseAt, readBackWhy } from "./pairs.ts";
import type { PairFn } from "./pairs.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- Cell Reuse Pass ----
// A value of a Type-kinded record (`type W is Type`, one constructor, no
// parameters) is never copied: Bend is affine, and a Data-kinded value cannot
// hold one. So a function that takes such a parameter apart, reading its
// fields at the head of its body and using it nowhere else, holds the only
// reference to that cell once the fields are read. Where its result is a new
// record of the same type, it fills in the cell it was given instead of
// making one; where its result comes from a function that makes one (a
// maker), it calls that function's twin, `f$r`, which takes the cell as its
// first argument and fills it in wherever f would make a record.
// A record handed in by the host is filled in too, as an Array passed to
// Array.set is: the host must not use a value after passing it in.
// --arena switches the pass off: a heap cell must not come to point into an arena.

// bend: the type's name in Bend, for the report
type ReuseType = { sym: string; slots: string[]; bend: string };

// The record types the pass fills in, and, when it is off for the unit, why (the types
// are then found only for the report).
export function reuseTypes(defs: Name[]): { types: Map<string, ReuseType>; off: string | null } {
  const out = new Map<string, ReuseType>();
  const unsafe = defs.find((k) => { const t = tld_of(k); return t?.$ === "Def" && t.u === true; });
  const off =
    C.ARENA
      ? "with --arena the pass is off: a cell on the heap must not come to point into an arena"
      : unsafe !== undefined
        ? // an @unsafe def may use a Type value twice
          `the core has an @unsafe def, ${C.REPORTING ? reportRef(name_id("$", unsafe)) : unsafe}, which may use a record twice`
        : null;
  if (off && !C.REPORTING) return { types: out, off };
  for (const [k, t] of Object.entries(C.FL.book.tlds)) {
    if (t.$ !== "ADT" || t.n !== 0 || t.c.length !== 1) continue;
    const T = t.T as HTerm;
    if (T.$ !== "Typ" || T.g.$ !== "Qua" || T.g.q.$ !== "Lone") continue;
    if (CL_OPTIMIZED[k] || WORDS[k] || RUNTIME_BUILTINS.has(k)) continue;
    const ck = t.c[0].k;
    const ctr = C.FL.book.ctrs[ck];
    if (!ctr || isExtern(ck, "ctor") || isBuiltinCtr(ck)) continue;
    const flds = ctr_live(ctr);
    if (flds.length === 0) continue;
    const sym = ctorName(ck);
    const rt = { sym, slots: flds.map(([, f]) => clSlotSym(f)), bend: js_tag(k) };
    out.set(sym, rt);
    // ftypes name the type, which is its own deftype when it differs from the constructor
    out.set(typeName(k), rt);
  }
  return { types: out, off };
}

// For the report: the first use of p in the let* body b that is neither a read of one of
// its fields (slots of S) bound at the head nor an end of b, in words.
function reuseStray(b: Sx[], p: string, S: string, slots: string[]): string {
  const marked = (typeof b[1] === "string" ? b : [b[0], (b[1] as Sx[]).map((bd) => {
    if (typeof bd === "string" || bd.length !== 2) return bd;
    const init = bd[1];
    return typeof init !== "string" && init.length === 2 && init[1] === p && slots.some((s) => init[0] === `${S}-${s}`) ? [bd[0], "nil"] : bd;
  }), ...b.slice(2)]) as Sx[];
  let found: string | undefined | null = null;
  const walk = (y: Sx, h: string | undefined, end: boolean): void => {
    if (found !== null) return;
    if (typeof y === "string") {
      if (y === p && !end) found = h;
      return;
    }
    const hh = typeof y[0] === "string" ? y[0] : undefined;
    // the forms an end of y is: as mapEnds walks them
    const tail = (j: number): boolean => {
      if (!end || hh === undefined) return false;
      if ((hh === "let" || hh === "let*" || hh === "progn" || hh === "cl:progn") && j === y.length - 1) return true;
      if (hh === "if" && y.length === 4 && j >= 2) return true;
      if (hh === "the" && y.length === 3 && j === 2) return true;
      return false;
    };
    if (hh === "cond" && end)
      return y.slice(1).forEach((cl) => (typeof cl === "string" ? undefined : cl.forEach((z, j) => walk(z, "cond", j === cl.length - 1))));
    y.forEach((z, j) => walk(z, j === 0 ? h : hh, tail(j)));
  };
  walk(marked, undefined, true);
  if (found === null) return "it is used whole";
  const slot = slots.find((s) => found === `${S}-${s}`);
  if (slot !== undefined) return `its field ${slot} is read past the head of the body`;
  return `it is ${pairUseAt(found)}`;
}

type ReuseFn = { name: string; params: string[]; decls: Sx[]; body: Sx; orig: Sx; types: Sx[] | null; ret: Sx | null; inline: boolean; at: number };

export function reuseCl(defTexts: string[], rt: { types: Map<string, ReuseType>; off: string | null }): string[] {
  C.REUSE_REPORT = [];
  C.REUSED = new Set();
  const types = rt.types;
  if (types.size === 0) return defTexts;

  // For the report. A candidate: a parameter of a record type the pass fills in, of a def
  // that reads a field of it and builds a record of that type (makes one, or calls a def
  // that returns one) as its result. A def the pass does not read back is a candidate
  // where its Bend type takes and returns such a record. Lines are sorted by text index.
  const recs: { at: number; fn: string; text: string }[] = [];
  const syms = C.REPORTING ? reportDefSyms() : new Map<string, Name>();
  const byBend = new Map<string, ReuseType>([...types.values()].map((t) => [t.bend, t]));
  const skip = (def: string, at: number, why: string): void => {
    if (!C.REPORTING) return;
    for (const m of def.matchAll(/^\(defun (\S+)/gm)) {
      const k = syms.get(m[1]);
      if (k === undefined) continue;
      const { live, ret } = fun_of(k);
      const r = ty_adt(ret)?.k;
      if (r === undefined || !byBend.has(js_tag(r))) continue;
      for (const [, p, A] of live) if (ty_adt(A)?.k === r) recs.push({ at, fn: m[1], text: `declined: parameter ${p}: ${rt.off ?? why}` });
    }
  };
  const flush = (): void => {
    recs.sort((a, b) => a.at - b.at);
    for (const r of recs) report("reuse", r.fn, r.text);
  };

  const fns = new Map<string, ReuseFn>();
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
    let ftypes: Sx[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length) {
          ftypes = ft[1];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    prefix[at] = def.slice(0, d);
    fns.set(name, { name, params: params as string[], decls, body: rest[0], orig: rest[0], types: ftypes, ret, inline, at });
  });

  const retSym = (f: ReuseFn): string | null => {
    const r = f.ret;
    const s = typeof r === "string" ? r : r && r[0] === "values" && r.length === 3 && r[2] === "&optional" ? r[1] : null;
    return typeof s === "string" && types.has(s) ? types.get(s)!.sym : null;
  };
  const isMake = (e: Sx, S: string): boolean =>
    typeof e !== "string" && e[0] === `make-${S}` && e.length - 1 === types.get(S)!.slots.length;
  const callOf = (e: Sx): ReuseFn | null => {
    if (typeof e === "string" || typeof e[0] !== "string") return null;
    const g = fns.get(e[0]);
    return g && g.params.length === e.length - 1 ? g : null;
  };
  // The forms e ends in, rewritten by fn, through let, let*, progn, if, cond and the.
  const mapEnds = (e: Sx, fn: (x: Sx) => Sx): Sx => {
    if (typeof e === "string" || typeof e[0] !== "string") return fn(e);
    const h = e[0];
    const last = (): Sx => [...e.slice(0, -1), mapEnds(e.at(-1)!, fn)];
    if ((h === "let" || h === "let*") && e.length >= 3 && typeof e[1] !== "string") return last();
    if ((h === "progn" || h === "cl:progn") && e.length >= 2) return last();
    if (h === "if" && e.length === 4) return [h, e[1], mapEnds(e[2], fn), mapEnds(e[3], fn)];
    if (h === "cond" && e.length >= 2 && e.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return [h, ...e.slice(1).map((cl) => [...(cl as Sx[]).slice(0, -1), mapEnds((cl as Sx[]).at(-1)!, fn)])];
    if (h === "the" && e.length === 3) return [h, e[1], mapEnds(e[2], fn)];
    return fn(e);
  };
  const endsOf = (e: Sx): Sx[] => {
    const xs: Sx[] = [];
    mapEnds(e, (x) => (xs.push(x), x));
    return xs;
  };

  // The report's candidates of f: the indices of its parameters of a record type S that
  // it reads a field of, where it returns an S and builds one.
  const candidates = (f: ReuseFn): number[] => {
    const S = retSym(f);
    if (!C.REPORTING || !S || !f.types) return [];
    const builds = sx_has(f.orig, (a) => a === `make-${S}` || (fns.has(a) && retSym(fns.get(a)!) === S));
    if (!builds) return [];
    const reads = (p: string): boolean => {
      const walk = (x: Sx): boolean =>
        typeof x !== "string" && ((x.length === 2 && x[1] === p && types.get(S)!.slots.some((s) => x[0] === `${S}-${s}`)) || x.some(walk));
      return walk(f.orig);
    };
    return f.params.flatMap((p, i) => {
      const t = f.types![i];
      return typeof t === "string" && types.has(t) && types.get(t)!.sym === S && reads(p) ? [i] : [];
    });
  };
  const pname = (f: ReuseFn, i: number): string => reportParam(syms, f.name, i, f.params[i]);
  const declineAll = (why: (f: ReuseFn) => string): void => {
    for (const f of fns.values()) for (const i of candidates(f)) recs.push({ at: f.at, fn: f.name, text: `declined: parameter ${pname(f, i)}: ${why(f)}` });
  };
  if (rt.off) {
    declineAll(() => rt.off!);
    flush();
    return defTexts;
  }

  // Makers of S: functions returning S, not loops, some end of which makes an
  // S or calls a maker of S. Their other ends stay as they are: the twin
  // then returns that value and the cell it was given is dropped.
  const makers = new Map<string, string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns.values()) {
      const S = retSym(f);
      if (!S || makers.has(f.name)) continue;
      if (typeof f.orig !== "string" && f.orig[0] === "cl:prog") continue;
      if (endsOf(f.orig).some((x) => isMake(x, S) || makers.get(callOf(x)?.name ?? "") === S)) {
        makers.set(f.name, S);
        changed = true;
      }
    }
  }
  if (makers.size === 0) {
    declineAll((f) => `no def of this core that is not a loop returns a ${types.get(retSym(f)!)!.bend} it makes`);
    flush();
    return defTexts;
  }

  const want: string[] = [];
  // Fill in cell c of type S where e makes an S; known maps a variable to the
  // slot of c it was read from, so storing it back is skipped.
  const reuseEnd = (S: string, c: string, known: Map<string, string>) => (e: Sx): Sx => {
    if (isMake(e, S)) {
      const { slots } = types.get(S)!;
      const binds: Sx[] = [];
      const sets: Sx[] = [];
      (e as Sx[]).slice(1).forEach((a, i) => {
        if (typeof a === "string" && known.get(a) === slots[i]) return;
        const v = typeof a === "string" ? a : `$u${binds.length}`;
        if (typeof a !== "string") binds.push([v, a]);
        sets.push([`${S}-${slots[i]}`, c], v);
      });
      C.REUSED.add(S);
      const body: Sx[] = sets.length ? [["setf", ...sets], c] : [c];
      return binds.length ? ["let", binds, ...body] : ["cl:progn", ...body];
    }
    const g = callOf(e);
    if (g && makers.get(g.name) === S) {
      want.push(g.name);
      return [`${g.name}$r`, c, ...(e as Sx[]).slice(1)];
    }
    return e;
  };

  const out = defTexts.slice();
  const show = (name: string, params: string[], decls: Sx[], body: Sx): string =>
    `(defun ${name} (${params.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(body, 2)})\n`;
  const binders = (x: Sx, m = new Map<string, number>()): Map<string, number> => {
    if (typeof x === "string") return m;
    const h = x[0];
    const add = (v: Sx) => {
      const n = typeof v === "string" ? v : v[0];
      if (typeof n === "string") m.set(n, (m.get(n) ?? 0) + 1);
    };
    if ((h === "let" || h === "let*" || h === "multiple-value-bind" || h === "lambda" || h === "cl:lambda" || h === "cl:prog") && typeof x[1] !== "string")
      (x[1] as Sx[]).forEach(add);
    x.forEach((y) => binders(y, m));
    return m;
  };
  const count = (x: Sx, p: string): number => (typeof x === "string" ? (x === p ? 1 : 0) : x.reduce((n: number, y) => n + count(y, p), 0));

  // Consumers: a parameter p of type S whose every use is an init form
  // (S-slot p) of the let* the body starts with, or an end of the body.
  for (const f of fns.values()) {
    const b = f.body;
    const cands = candidates(f);
    const rec = (i: number, text: string): void => {
      if (cands.includes(i)) recs.push({ at: f.at, fn: f.name, text });
    };
    const no = (i: number, why: string): void => rec(i, `declined: parameter ${pname(f, i)}: ${why}`);
    if (!f.types || typeof b === "string" || b[0] !== "let*" || b.length < 3 || typeof b[1] === "string") {
      for (const i of cands) no(i, "the body does not start by reading its fields in a let");
      continue;
    }
    const binds = b[1] as Sx[];
    let filled: number | null = null;
    for (let i = 0; i < f.params.length; i++) {
      const S0 = f.types[i];
      if (typeof S0 !== "string" || !types.has(S0)) continue;
      const S = types.get(S0)!.sym;
      const p = f.params[i];
      if (filled !== null) {
        no(i, `the def already fills in ${pname(f, filled)}`);
        continue;
      }
      const known = new Map<string, string>();
      let reads = 0;
      for (const bd of binds) {
        if (typeof bd === "string" || bd.length !== 2 || typeof bd[0] !== "string") continue;
        const init = bd[1];
        if (typeof init === "string" || init.length !== 2 || init[1] !== p || typeof init[0] !== "string") continue;
        const slot = types.get(S)!.slots.find((s) => init[0] === `${S}-${s}`);
        if (slot === undefined) continue;
        known.set(bd[0], slot);
        reads++;
      }
      // an end that is p itself, as the Rebuild Pass leaves a record made from p's
      // own slots, is the record that end would fill in with them
      const whole = endsOf(b).filter((x) => x === p).length;
      if (reads === 0) {
        no(i, "no binding at the head of the body reads one of its fields");
        continue;
      }
      if (count(b, p) !== reads + whole) {
        no(i, `it is used other than by reading its fields at the head of the body or being returned whole: ${C.REPORTING ? reuseStray(b, p, S, types.get(S)!.slots) : ""}`);
        continue;
      }
      // a variable bound again inside the body may no longer hold the slot's value
      const bound = binders(b);
      for (const v of [...known.keys()]) if ((bound.get(v) ?? 0) > 1) known.delete(v);
      const before = sx_flat(b);
      let nb = mapEnds(b, reuseEnd(S, p, known));
      if (sx_flat(nb) === before) {
        no(i, `no end of the body makes a ${types.get(S)!.bend} or calls a def that returns one it makes`);
        continue;
      }
      // a slot read whose value is no longer stored back nor used goes
      if (typeof nb !== "string" && nb[0] === "let*") {
        const all = nb;
        const keep = (all[1] as Sx[]).filter((bd) => typeof bd === "string" || typeof bd[0] !== "string" || !known.has(bd[0]) || count(all, bd[0]) > 1);
        nb = ["let*", keep, ...all.slice(2)];
      }
      f.body = nb;
      out[f.at] = prefix[f.at] + show(f.name, f.params, f.decls, nb);
      C.REUSE_REPORT.push(`${f.name} ${p}`);
      const twins = endsOf(nb).flatMap((x) => (typeof x !== "string" && typeof x[0] === "string" && x[0].endsWith("$r") && x[1] === p ? [x[0]] : []));
      rec(i, `applied, fills in ${pname(f, i)}${twins.length ? `, handing it to ${[...new Set(twins)].join(", ")}` : ""}`);
      filled = i;
    }
  }
  flush();

  // Twins of the makers asked for, and of the makers they ask for.
  const extra = new Map<number, string>();
  const done = new Set<string>();
  while (want.length > 0) {
    const k = want.shift()!;
    if (done.has(k)) continue;
    done.add(k);
    const g = fns.get(k)!;
    const S = makers.get(k)!;
    const name = `${k}$r`;
    // from the body as emitted: where g fills in its own parameter, its twin fills in $cell
    const body = mapEnds(g.orig, reuseEnd(S, "$cell", new Map()));
    let head = "";
    if (g.types && g.ret) head += `(declaim (ftype (function (${S} ${g.types.map(sx_flat).join(" ")}) ${sx_flat(g.ret)}) ${name}))\n`;
    if (g.inline) head += `(declaim (inline ${name}))\n`;
    extra.set(g.at, head + show(name, ["$cell", ...g.params], g.decls, body));
    C.REUSE_REPORT.push(name);
  }
  return out.flatMap((t, i) => (extra.has(i) ? [t, extra.get(i)!] : [t]));
}

export type PairTwin = { name: string; f: PairFn; head: string; def: string; body: Sx };

// The twins declared inline. A twin of an inline function is inline, as its
// original. A twin of a function refused only as a single-call node of a huge unit
// (TWIN_INLINE) is inline when its own body is within INLINE_MAX and its expansion
// within INLINE_EXP_MAX, and each caller's expansion with it stays within the
// caller's budget: INLINE_EXP_MAX for an inline caller, INLINE_CALLER_MAX for any
// other. Its original is no self or forward callee (NO_INLINE), and every call of
// a twin sits in a caller of the original or a twin of one, defined after it.
// Expansion, as cl_def counts it: the body's characters, plus the cost of each
// call of an inline function. A caller's growth is not passed on to its own
// callers, whose budgets cl_def has spent.
export function pairInline(twins: PairTwin[], fns: Map<string, PairFn>, bodies: Map<string, Sx>): Set<string> {
  const inline = new Set<string>();
  const cost = new Map<string, number>(C.INLINE_COST);
  const added = new Set<string>(); // twins inline beyond cl_def's accounting
  const known = new Set<string>([...fns.keys(), ...twins.map((t) => t.name)]);
  const calls = (body: Sx): string[] =>
    [...sx_flat(body).matchAll(/\((\$[a-z0-9_$]+)(?=[\s)])/g)].map((m) => m[1]).filter((c) => known.has(c));
  const twinCalls = new Map(twins.map((t) => [t.name, calls(t.body)]));
  const sum = (cs: string[], from: Map<string, number>, only?: Set<string>): number =>
    cs.reduce((s, c) => s + (only && !only.has(c) ? 0 : (from.get(c) ?? 0)), 0);
  const twinExp = (t: PairTwin): number => sx_show(t.body, 2).length + sum(twinCalls.get(t.name)!, cost);
  const callers: { cs: string[]; exp: () => number; limit: () => number }[] = [
    ...[...fns.values()].map((f) => {
      const cs = calls(bodies.get(f.name) ?? f.body);
      return { cs, exp: () => (C.EXP_COST.get(f.name) ?? 0) + sum(cs, cost, added), limit: () => (C.INLINE_COST.has(f.name) ? INLINE_EXP_MAX : INLINE_CALLER_MAX) };
    }),
    ...twins.map((t) => ({ cs: twinCalls.get(t.name)!, exp: () => twinExp(t), limit: () => (t.f.inline ? INLINE_EXP_MAX : INLINE_CALLER_MAX) })),
  ];
  const order = twins.map((t, i) => [t, i] as const).sort((a, b) => a[0].f.at - b[0].f.at || a[1] - b[1]);
  for (const [t] of order) {
    if (t.f.inline) {
      inline.add(t.name);
      cost.set(t.name, twinExp(t));
      continue;
    }
    if (!C.TWIN_INLINE.has(t.f.name)) continue;
    const exp = twinExp(t);
    if (sx_show(t.body, 2).length > INLINE_MAX || exp > INLINE_EXP_MAX) continue;
    cost.set(t.name, exp);
    added.add(t.name);
    if (callers.every((c) => !c.cs.includes(t.name) || c.exp() <= c.limit())) inline.add(t.name);
    else {
      cost.delete(t.name);
      added.delete(t.name);
    }
  }
  return inline;
}

