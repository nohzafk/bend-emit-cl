import * as crypto from "node:crypto";
import { C } from "../context.ts";
import { DUMMY, probe } from "../emit-support.ts";
import type { HTerm, Name, Of, Row } from "../emit-cl.ts";
import { adt_of, rest_use, term_const, term_open, term_strip, term_uses, ty_all } from "../frontend/terms.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Pattern Match Compilation (from comp.ts) ----

function term_same(a: HTerm, b: HTerm, d = 1 << 29): boolean {
  const x = Bend.term_strip(a);
  const y = Bend.term_strip(b) as any;
  const key = (t: HTerm) => JSON.stringify(Bend.term_lower(t, d), (k, v) => (k === "s" ? undefined : v?.$ === "Ann" ? Bend.term_strip(v) : v));
  if (x === y || x.$ !== y.$) {
    return x === y;
  }
  if (x.$ === "Lam") {
    const v: HTerm = Bend.Var(x.k, d);
    return x.k === y.k && x.q?.$ === y.q?.$ && term_same(x.f(v), y.f(v), d + 1);
  }
  return x.$ === "App" ? term_same(x.f, y.f, d) && term_same(x.x, y.x, d) : x.$ === "Ctr" ? x.k === y.k && x.x.length === y.x.length && x.x.every((t, i) => term_same(t, y.x[i], d)) : x.$ === "Mat" ? x.k === y.k && term_same(x.h, y.h, d) && term_same(x.m, y.m, d) : key(x) === key(y);
}

function mat_arms(t: HTerm) {
  const arms: [Name, HTerm][] = [];
  let end = t;
  for (let m = term_strip(end); m.$ === "Mat"; m = term_strip(end)) {
    arms.push([m.k, m.h]);
    end = m.m;
  }
  return { arms, end };
}

export function arm_self(arm: HTerm, n: number, self: HTerm, back: (ps: HTerm[]) => HTerm): [HTerm, number] {
  const ps: Of<"Var">[] = [];
  const seen = new Map<HTerm, HTerm>();
  let tgt: HTerm | null = null;
  let tgtLen = -1;
  const target = () => {
    if (tgtLen !== ps.length) {
      tgtLen = ps.length;
      tgt = back(ps);
    }
    return tgt!;
  };
  const step = (t: HTerm, top: boolean): HTerm => {
    const s = Bend.term_force(t);
    const lam = s.$ === "Lam";
    const hd = top && lam && ps.length < n;
    if (term_const(s)) {
      return s;
    }
    if (!top && (ps.length === 0 || !ps.some((p) => term_uses(s).has(p.i)))) {
      return s;
    }
    if (s.$ === "Ctr" && ps.length) {
      const tg = target();
      if ((tg.$ !== "Ctr" || s.k === tg.k) && term_same(s, tg)) {
        return self;
      }
    }
    if (lam || s.$ === "Let") {
      const o = term_open(s);
      if (hd) ps.push(o.ps[0]);
      const b = go(o.b, hd);
      const vs = lam ? [] : s.v.map((v) => go(v, false));
      if (b === o.b && (lam || vs.every((v, j) => v === (s as Of<"Let">).v[j]))) {
        return s;
      }
      const l = (lam ? Bend.Lam(s.k, s.i, (y: HTerm) => go(s.f(y), false), s.s, s.q) : Bend.Let(s.k, s.i, vs, (ys: HTerm[]) => go(s.f(ys), false), s.s, s.q)) as Of<"Lam"> | Of<"Let">;
      C.FL.opens.set(l, { ps: o.ps, b });
      return l;
    }
    const re = (ys: HTerm[], mk: (xs: HTerm[]) => HTerm) => {
      const xs = ys.map((y) => go(y, top && s.$ === "Ann"));
      return xs.every((x, j) => x === ys[j]) ? s : mk(xs);
    };
    return s.$ === "Ann"
      ? re([s.x], ([x]) => Bend.Ann(x, s.T, s.s))
      : s.$ === "App"
        ? re([s.f, s.x], ([f, x]) => Bend.App(f, x, s.s))
        : s.$ === "Ctr"
          ? re(s.x, (xs) => Bend.Ctr(s.k, xs, s.s))
          : s.$ === "Mat"
            ? re([s.h, s.m], ([h, m]) => Bend.Mat(s.k, h, m, s.s))
            : s.$ === "Rwt"
              ? re([s.f], ([f]) => Bend.Rwt(s.e, s.p, f, s.s))
              : s;
  };
  const go = (t: HTerm, top: boolean): HTerm => {
    if (!top) {
      const c = seen.get(t);
      if (c !== undefined) return c;
    }
    const res = step(t, top);
    if (!top) seen.set(t, res);
    return res;
  };
  const out = go(arm, true);
  const b = ps.reduce((t) => term_open(Bend.term_strip(t) as Of<"Lam">).b, out);
  return ps.length < n || ps.some((p) => rest_use([b], p) > 0) ? [out, n] : [b, 0];
}

function mat_lits(x: HTerm, k: Name, self: HTerm): Row[] {
  const ws: Row[] = [];
  const back = (bits: number, val: number) => (ps: HTerm[]) => {
    let w = ps.length === 2 ? Bend.Ctr("WCon", ps) : ps[0];
    for (let i = bits - 1; i >= 0; i--) {
      w = Bend.Ctr("WCon", [Bend.Ctr((val >>> i) & 1 ? "True" : "False", []), w]);
    }
    return Bend.Ctr(k, [w]);
  };
  const walk = (t: HTerm, bits: number, val: number, cov: ((w: HTerm) => HTerm) | null) => {
    const h = mat_arms(t).arms[0]?.[1];
    if (h && bits === 32) {
      ws.push([h, bits, val, 0]);
      return;
    }
    const { arms, end } = mat_arms(h ?? t);
    const inst = (w: HTerm) => (h ? (w as Of<"Ctr">).x : [w]).reduce((f, a) => Bend.term_apply(f, a), end);
    const w = arms.length < 2 && cov && (Bend.Ctr("WCon", [probe("b"), probe("t")]) as HTerm);
    const own = arms.length < 2 && !(w && term_same(cov!(w), inst(w)));
    const sub = own ? inst : cov;
    for (const [c, a] of arms) {
      walk(a, bits + 1, val + (c === "True" ? 2 ** bits : 0), sub && ((v) => sub(Bend.Ctr("WCon", [Bend.Ctr(c, []), v]))));
    }
    if (own) {
      const [arm, flds] = arm_self(end, h ? 2 : 1, self, back(bits, val));
      ws.push([arm, bits, val, flds]);
    }
  };
  walk(mat_arms(x).arms[0][1], 0, 0, null);
  return ws;
}

export function mat_rows(x: HTerm, ty: HTerm | null, self: HTerm) {
  const all = ty_all(ty);
  const adt = adt_of(all.A);
  const ret = all.B(DUMMY);
  if (adt.k === "Nat") {
    const rows: Row[] = [];
    const nat = (h: HTerm, bits: number, val: number): Row => {
      const [arm, flds] = arm_self(h, 1, self, ([p]) => [...Array(val)].reduce((t: HTerm) => Bend.Ctr("Succ", [t]), p));
      return [arm, bits, val, flds];
    };
    for (let m = x, n = 0; ; n++) {
      const { arms, end } = mat_arms(m);
      const { Zero, Succ } = Object.fromEntries(arms);
      rows.push(Zero ? [Zero, 64, n, 0] : nat(end, 64, n));
      m = term_strip(Succ ?? end);
      if (!Succ || m.$ !== "Mat") {
        rows.push(nat(Succ ?? end, 0, Succ ? n + 1 : n));
        return { adt, ret, rows };
      }
    }
  }
  const rows = adt.k === "U32" || adt.k === "F32" ? mat_lits(x, adt.k, self) : null;
  return { adt, ret, rows };
}

export function mat_ctrs(x: HTerm, adt: Of<"ADT">): [Name, HTerm][] {
  const { arms, end } = mat_arms(x);
  return arms.length < Bend.book_adt(C.FL.book, adt, Bend.Emp()).c.length ? [...arms, ["", end]] : arms;
}

export function cl_lits_cond(w: string, bits: number, val: number): string {
  return bits >= 32 ? `(= ${w} ${val})` : `(= (logand ${w} ${2 ** bits - 1}) ${val})`;
}

// The rows of a literal match that can leave. Bend checks a word a bit at a time, so
// mat_lits gives, beside the row of each literal, a row for each place the bits stop
// short of one: (= (logand w 255) 128) after (= w 128), with the default arm. SBCL
// compiles a chain of (= w k) into one table lookup, and a masked test in the chain
// keeps it a chain. A masked row leaves when its arm is the last row's (`same`) and
// no later row that stays takes a word it takes: those words then reach the last row.
export function lits_spare(rows: Row[], same: (i: number) => boolean): Set<number> {
  const spare = new Set<number>();
  const under = new Set<string>();
  const stay = new Set<string>();
  const key = (bits: number, val: number) => `${bits}:${val % 2 ** bits}`;
  for (let i = rows.length - 2; i >= 0; i--) {
    const [, bits, val] = rows[i];
    const met = () => under.has(key(bits, val)) || [...Array(bits).keys()].some((b) => stay.has(key(b, val)));
    if (bits < 32 && same(i) && !met()) {
      spare.add(i);
      continue;
    }
    stay.add(key(bits, val));
    for (let b = 0; b <= bits; b++) under.add(key(b, val));
  }
  return spare;
}

// A literal match as a read of a constant vector. When the rows that stay are the
// literals 0 to n-1, each with a constant arm, the match is (aref table w) for w < n
// and the last row's arm otherwise: a body small enough to be inline, where a cond of
// n arms is not. A literal that is missing reads the last row's arm, when that arm is
// a constant and at least half of 0 to n-1 is there. The vector is a global of the
// file, named by its contents: defglobal sets a name once in an image, so a core
// emitted again and loaded over itself must not give other contents the same name.
export const LITS_TABLE_MIN = 8;
export const lits_const = (a: string): boolean => /^\d+$/.test(a) && Number(a) < 2 ** 32;
export function lits_table(vals: string[]): string {
  const max = vals.reduce((m, v) => Math.max(m, Number(v)), 0);
  const width = max < 2 ** 8 ? 8 : max < 2 ** 16 ? 16 : 32;
  const hash = crypto
    .createHash("sha256")
    .update(`${width} ${vals.join(" ")}`)
    .digest("hex")
    .slice(0, 16);
  const name = `**lits-${hash}**`;
  const lines: string[] = [];
  for (let i = 0; i < vals.length; i += 8) lines.push(vals.slice(i, i + 8).join(" "));
  C.UNIT.litsTables.set(name, `(sb-ext:defglobal ${name}\n  (make-array ${vals.length} :element-type '(unsigned-byte ${width}) :initial-contents\n    '(${lines.join("\n      ")})))\n` + `(declaim (type (simple-array (unsigned-byte ${width}) (${vals.length})) ${name}))\n`);
  return name;
}

// A vector of constants written as Lisp (numbers, strings, nil, t, lists of those), a global of the file named by
// its contents as lits_table's is. A line holds constants up to about 200 bytes: no line nears 2,000 bytes but one
// constant's own.
export function consts_table(texts: string[]): string {
  const hash = crypto.createHash("sha256").update(texts.join("\n")).digest("hex").slice(0, 16);
  const name = `**consts-${hash}**`;
  const lines: string[] = [];
  for (const a of texts) {
    if (lines.length > 0 && lines[lines.length - 1]!.length + a.length < 200) lines[lines.length - 1] += " " + a;
    else lines.push(a);
  }
  C.UNIT.litsTables.set(name, `(sb-ext:defglobal ${name}\n  #(${lines.join("\n    ")}))\n` + `(declaim (type (simple-vector ${texts.length}) ${name}))\n`);
  return name;
}
