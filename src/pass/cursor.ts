// ---- Strings as Cursors ----
// A def that goes through a string a character at a time makes a slice at each step: the rest
// of the string, to hand on. A cursor is the same rest as three values: the flat string the
// characters are in, an index into it and its end. This pass gives such a def a twin
// (pass/sig.ts) that takes the string as a cursor, on the value phase (docs/cursor-values-notes.md):
//   a walker hands the rest of a string parameter back to itself at that parameter. The def
//     becomes an entry: it takes the string apart once (:bstr-span) and calls the twin. In the
//     twin every other use of the string makes the slice where it is.
//   a reader keeps every use of a string parameter a cursor: it reads the head, tests for the
//     end, hands the string to a def that takes a cursor, or gives it back. The def stays, and
//     a caller that holds a cursor calls the twin.
// A twin whose every end is the rest of one cursor parameter, or "", gives the index ($suf).
// Not a candidate: a parameter that may hold a thunk; a def of a loop of several defs.
// Which parameters are readers' and which results are a suffix is a greatest fixed point: each
// string parameter starts as one, and loses it by a use that cannot stay a cursor.
import { children, clone, freeVars, fresh, readsVar, subst, withChildren } from "../ir/node.ts";
import type { DefId, Node, Unit, Var } from "../ir/node.ts";
import { BOOL, BSTR, IDX, STRING } from "../ir/types.ts";
import type { Ty } from "../ir/types.ts";
import { CUR, VAL, twinId } from "./sig.ts";
import type { Sig } from "./sig.ts";

export interface CurDef {
  id: DefId;
  params: readonly Var[];
  ret: Ty;
  body: Node; // in the value phase
  loop: readonly DefId[];
  lazy: readonly boolean[]; // the parameter is not read on every path
  held: readonly boolean[]; // the parameter may hold a thunk
}
export interface CurOps {
  /** The names of the five operations on a cursor. */
  span: string;
  end: string;
  head: string;
  next: string;
  slice: string;
  /** The operation that gives a string's length, and the one that gives a cursor's (its index, its end). */
  len: string;
  curLen: string;
  /** The operation that chooses its second or third argument by its first. */
  pick: string;
  /** For the notes: a def's and a twin's name, a variable's. */
  fn: (d: DefId, twin?: Sig) => string;
  local: (v: Var) => string;
  /** For a trace of what was found of each def (BEND_EMIT_CUR_LOG). */
  log?: (line: string) => void;
}
export interface CurTwin {
  id: DefId;
  of: DefId;
  sig: Sig;
  params: Var[];
  lazy: boolean[];
  ret: Ty;
  body: Node;
}
export interface Cursors {
  bodies: Map<DefId, Node>; // the defs that are entries now: the new body
  twins: Map<DefId, CurTwin>;
  notes: { def: DefId; text: string }[];
}
/** The most twins one def gets. */
export const CUR_TWINS = 8;

type Cur = { b: Var; i: Var; e: Var };
type Der = { j: number; adv: boolean };
type End = { k: "der"; j: number } | { k: "empty" } | { k: "other" };
interface Info {
  reads: number; // Matches on the string or a rest of it
  hands: number; // times it is handed on as a cursor
  other: boolean; // a use that needs the string itself
  endDer: boolean; // it, or a rest of it, is given back
  walk: boolean; // a rest of it is handed back to the def at this parameter
}
interface Scan {
  info: Info[];
  ends: End[];
  jumps: (number | null)[][]; // for each Jump and each argument: the parameter it is a rest of
}
class Refuse extends Error {
  constructor(
    readonly def: DefId,
    readonly pos: ReadonlySet<number>,
  ) {
    super("refused");
  }
}

const NONE: ReadonlySet<number> = new Set();
const short = (c: string): string => c.slice(Math.max(c.lastIndexOf("/"), c.lastIndexOf(":")) + 1);
const rv = (v: Var): Node => ({ $: "Var", v, ty: v.ty });
const key = (d: DefId, j: number): string => `${d}\t${j}`;

// The arms of a Match on a string: the one for "", and the one for a first character and a rest. An arm for
// whatever is left stands for each of the two that has none (both: the arm is in the tree twice).
function stringArms(n: Extract<Node, { $: "Match" }>): { nil: Node; con: Node; x?: Var; t?: Var; both: boolean } | null {
  let nil: Node | undefined;
  let con: Node | undefined;
  let rest: Node | undefined;
  let x: Var | undefined;
  let t: Var | undefined;
  for (const a of n.arms) {
    if (a.pat.k === "default") {
      rest = a.body;
      continue;
    }
    if (a.pat.k !== "ctor") return null;
    const name = short(a.pat.ctor);
    if (name === "SNil") nil = a.body;
    else if (name === "SCon") {
      con = a.body;
      const { fields, at } = a.pat;
      fields.forEach((f, k) => {
        const where = at?.[k] ?? k;
        if (where === 0) x = f;
        if (where === 1) t = f;
      });
    } else return null;
  }
  const both = !nil && !con;
  nil ??= rest;
  con ??= rest;
  return nil && con ? { nil, con, both, ...(x ? { x } : {}), ...(t ? { t } : {}) } : null;
}

export function cursors(u: Unit, defs: readonly CurDef[], ops: CurOps): Cursors {
  const by = new Map(defs.map((d) => [d.id, d]));
  const banned = new Set<string>(); // parameters a refused twin took as cursors
  type PrimNode = Extract<Node, { $: "Prim" }>;
  const pickOf = (n: Node): PrimNode | null => (n.$ === "Prim" && n.op === ops.pick ? n : null);
  const cand = (d: CurDef, j: number): boolean => d.params[j]!.ty.k === "string" && !d.held[j] && d.loop.every((k) => k === d.id) && !banned.has(key(d.id, j));

  let ok = new Set<string>();
  let suf = new Map<DefId, Set<number>>();
  let W = new Map<DefId, ReadonlySet<number>>();
  const walker = (g: DefId): ReadonlySet<number> => W.get(g) ?? NONE;
  // The parameters of g a call passes as cursors, given which arguments are cursors.
  const callCur = (g: DefId, args: readonly Node[], isCur: (a: Node) => boolean): ReadonlySet<number> => {
    if (!by.has(g)) return NONE;
    const w = walker(g);
    if (w.size > 0) {
      let any = false;
      for (const k of w) {
        if (isCur(args[k]!)) any = true;
        else if (args[k]!.$ !== "Var") return NONE; // a string that is no variable is not taken apart here
      }
      return any ? w : NONE;
    }
    const out = new Set<number>();
    args.forEach((a, k) => {
      if (isCur(a) && ok.has(key(g, k))) out.add(k);
    });
    return out;
  };
  // The parameter whose rest a twin of g gives as an index, when the twin takes it as a cursor.
  const sufOf = (g: DefId, pos: ReadonlySet<number>): number | null => {
    for (const j of suf.get(g) ?? NONE) if (pos.has(j)) return j;
    return null;
  };

  function scan(d: CurDef): Scan {
    const info: Info[] = d.params.map(() => ({ reads: 0, hands: 0, other: false, endDer: false, walk: false }));
    const ends: End[] = [];
    const jumps: (number | null)[][] = [];
    const der = new Map<Var, Der>();
    d.params.forEach((p, j) => {
      if (cand(d, j)) der.set(p, { j, adv: false });
    });
    const derOf = (a: Node): Der | undefined => (a.$ === "Var" ? der.get(a.v) : undefined);
    // a call's arguments: a cursor where the callee takes one; returns the parameter whose rest the call gives
    const call = (n: Extract<Node, { $: "Call" }>): Der | null => {
      const pos = callCur(n.def, n.args, (a) => derOf(a) !== undefined);
      n.args.forEach((a, k) => {
        const x = derOf(a);
        if (x && n.def === d.id && k === x.j && x.adv) info[x.j]!.walk = true;
        if (x && pos.has(k)) info[x.j]!.hands++;
        else go(a, false);
      });
      const s = sufOf(n.def, pos);
      const x = s === null ? undefined : derOf(n.args[s]!);
      return x ? { j: x.j, adv: true } : null;
    };
    const go = (n: Node, tail: boolean): void => {
      switch (n.$) {
        case "Var": {
          const x = der.get(n.v);
          if (x && tail) info[x.j]!.endDer = true;
          else if (x) info[x.j]!.other = true;
          if (tail) ends.push(x ? { k: "der", j: x.j } : { k: "other" });
          return;
        }
        case "Lit":
          if (tail) ends.push(n.value === "" ? { k: "empty" } : { k: "other" });
          return;
        case "Fail":
          return;
        case "Match": {
          const x = derOf(n.on);
          const arms = x && stringArms(n);
          if (x && arms) {
            info[x.j]!.reads++;
            if (n.self) der.set(n.self, x);
            if (arms.t) der.set(arms.t, { j: x.j, adv: true });
          } else go(n.on, false);
          for (const a of n.arms) go(a.body, tail);
          return;
        }
        case "Let": {
          const x = derOf(n.val);
          if (x) der.set(n.v, x);
          else if (n.val.$ === "Call") {
            const r = call(n.val);
            if (r) der.set(n.v, r);
          } else go(n.val, false);
          go(n.body, tail);
          return;
        }
        case "BindValues":
          go(n.val, false);
          go(n.body, tail);
          return;
        case "Call": {
          const r = call(n);
          if (r && tail) info[r.j]!.endDer = true;
          if (tail) ends.push(r ? { k: "der", j: r.j } : { k: "other" });
          return;
        }
        case "Jump": {
          jumps.push(n.args.map((a) => derOf(a)?.j ?? null));
          n.args.forEach((a, k) => {
            const x = derOf(a);
            if (x && k === x.j) {
              info[x.j]!.hands++;
              if (x.adv) info[x.j]!.walk = true;
            } else go(a, false);
          });
          return;
        }
        case "Lam":
          go(n.body, false);
          return;
        default:
          const pk = pickOf(n);
          if (pk) {
            go(pk.args[0]!, false);
            go(pk.args[1]!, tail);
            go(pk.args[2]!, tail);
            return;
          }
          if (n.$ === "Prim" && n.op === ops.len && derOf(n.args[0]!)) info[derOf(n.args[0]!)!.j]!.reads++;
          else for (const c of children(n)) go(c, false);
          if (tail) ends.push({ k: "other" });
      }
    };
    go(d.body, true);
    return { info, ends, jumps };
  }

  // The tables. Which defs are walkers (W) decides how a call of one passes its string, so W is held while the
  // others are found; when the walkers that gives are others, they are found again with them. The suffix results
  // (suf) go from every def that returns a string down to those that hold, and under each state of suf the
  // readers' parameters (ok) go from every candidate down: a parameter is not lost by what suf held for a while.
  function settle(): Map<DefId, Scan> {
    W = new Map();
    const seen = new Set<string>();
    const state = (): string => defs.map((d) => [...walker(d.id)].sort().join(",")).join(";");
    const all = (): Set<string> => new Set(defs.flatMap((d) => d.params.flatMap((_, j) => (cand(d, j) ? [key(d.id, j)] : []))));
    // A def none of whose parameters can be a cursor reads none of the tables: it is scanned once.
    const fixed = new Map<DefId, Scan>();
    for (const d of defs) if (!d.params.some((_, j) => cand(d, j))) fixed.set(d.id, scan(d));
    for (let outer = 0; ; outer++) {
      // each round but the last finds a walker more, or one fewer
      if (outer > 2 * defs.length + 20) throw new Error("bend-emit-cl: the cursor parameters did not settle");
      suf = new Map(defs.map((d) => [d.id, new Set(d.ret.k === "string" ? d.params.flatMap((_, j) => (cand(d, j) ? [j] : [])) : [])]));
      let scans = new Map<DefId, Scan>();
      for (let round = 0; ; round++) {
        if (round > 200) throw new Error("bend-emit-cl: the cursor parameters did not settle");
        ok = all();
        for (let changed = true; changed; ) {
          changed = false;
          scans = new Map(defs.map((d) => [d.id, fixed.get(d.id) ?? scan(d)]));
          for (const d of defs) {
            const s = scans.get(d.id)!;
            d.params.forEach((_, j) => {
              const i = s.info[j]!;
              if (ok.has(key(d.id, j)) && (i.other || i.reads + i.hands === 0 || (i.endDer && !suf.get(d.id)!.has(j)))) {
                ok.delete(key(d.id, j));
                changed = true;
              }
            });
          }
        }
        let fewer = false;
        for (const d of defs) {
          const s = scans.get(d.id)!;
          const mine = suf.get(d.id)!;
          for (const j of [...mine]) {
            const holds = s.ends.every((e) => e.k === "empty" || (e.k === "der" && e.j === j)) && s.ends.some((e) => e.k === "der") && s.jumps.every((js) => js[j] === j);
            if (!holds) {
              mine.delete(j);
              fewer = true;
            }
          }
        }
        if (!fewer) break;
      }
      let moved = false;
      const next = new Map<DefId, ReadonlySet<number>>();
      for (const d of defs) {
        const s = scans.get(d.id)!;
        const w = new Set(d.params.flatMap((_, j) => (cand(d, j) && s.info[j]!.walk ? [j] : [])));
        const was = walker(d.id);
        if (w.size !== was.size || [...w].some((j) => !was.has(j))) {
          next.set(d.id, w);
          moved = true;
        }
      }
      if (!moved) return scans;
      const before = W;
      W = new Map([...W, ...next]);
      if (seen.has(state())) {
        // the walkers come back to where they were: the parameters that come and go are no candidates
        for (const [g, w] of next) for (const j of new Set([...w, ...(before.get(g) ?? NONE)])) if (w.has(j) !== (before.get(g) ?? NONE).has(j)) banned.add(key(g, j));
        W = new Map();
        seen.clear();
      } else seen.add(state());
    }
  }

  const prim = (op: string, args: Node[], ty: Ty): Node => ({ $: "Prim", op, args, ty });
  const bind = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
  const slice = (c: Cur): Node => prim(ops.slice, [rv(c.b), rv(c.i), rv(c.e)], STRING);
  const spanOf = (hint: string): Cur => ({ b: fresh(u, hint + "_b", BSTR), i: fresh(u, hint + "_i", IDX), e: fresh(u, hint + "_e", IDX) });
  const spanned = (c: Cur, of: Node, body: Node): Node => ({ $: "BindValues", vars: [c.b, c.i, c.e], val: prim(ops.span, [of], { k: "values", of: [BSTR, IDX, IDX] }), body, ty: body.ty });

  for (;;) {
    const scans = settle();
    const twins = new Map<DefId, CurTwin & { pos: ReadonlySet<number> }>();
    const count = new Map<DefId, number>();
    const queue: DefId[] = [];
    const sigOf = (g: CurDef, pos: ReadonlySet<number>): Sig => {
      const s = sufOf(g.id, pos);
      return { params: g.params.map((_, j) => (pos.has(j) ? CUR : VAL)), ret: s === null ? VAL : { k: "suffix", of: s } };
    };
    // The twin of g that takes the parameters `pos` as cursors; null past the limit.
    const want = (g: DefId, pos: ReadonlySet<number>): DefId | null => {
      const d = by.get(g)!;
      const sig = sigOf(d, pos);
      const id = twinId(g, sig);
      if (twins.has(id)) return id;
      if ((count.get(g) ?? 0) >= CUR_TWINS) return null;
      count.set(g, (count.get(g) ?? 0) + 1);
      twins.set(id, { id, of: g, sig, pos, params: [], lazy: [], ret: sig.ret.k === "suffix" ? IDX : d.ret, body: d.body });
      queue.push(id);
      return id;
    };

    function build(tw: CurTwin & { pos: ReadonlySet<number> }): void {
      const d = by.get(tw.of)!;
      const refuse = (): never => {
        throw new Refuse(d.id, tw.pos);
      };
      const env = new Map<Var, Cur>();
      const ren = new Map<Var, Var>();
      const qs: Var[] = []; // the twin's variable for each parameter of the def
      const held = new Set<Var>(); // the twin's parameters that may hold a thunk
      const sufAt = tw.sig.ret.k === "suffix" ? tw.sig.ret.of : null;
      let base: Cur | null = null;
      d.params.forEach((p, j) => {
        const q = fresh(u, p.hint, p.ty);
        ren.set(p, q);
        qs.push(q);
        if (d.held[j]) held.add(q);
        if (!tw.pos.has(j)) {
          tw.params.push(q);
          tw.lazy.push(d.lazy[j] ?? false);
          return;
        }
        const c = spanOf(p.hint);
        env.set(q, c);
        if (j === sufAt) base = c;
        tw.params.push(c.b, c.i, c.e);
        tw.lazy.push(false, false, false);
      });
      const curOf = (a: Node): Cur | undefined => (a.$ === "Var" ? env.get(a.v) : undefined);
      // A node that may run later, or never (a function value's body, an argument for a lazy parameter): a cursor it
      // reads is made a slice now, in a variable of its own. What runs later then holds the slice, not the string
      // the cursor is in, which may be far longer.
      type Kept = [Var, Cur][];
      const later = (n: Node, kept: Kept): Node => {
        const map = new Map<Var, Node>();
        for (const v of freeVars(n)) {
          const c = env.get(v);
          if (!c) continue;
          const sv = fresh(u, v.hint, STRING);
          kept.push([sv, c]);
          map.set(v, rv(sv));
        }
        return rw(map.size > 0 ? subst(n, map) : n, false);
      };
      const keep = (kept: Kept, node: Node): Node => kept.reduceRight((body, [sv, c]) => bind(sv, slice(c), body), node);
      const lazyOf = (g: DefId): readonly boolean[] => by.get(g)?.lazy ?? [];
      // an argument where the callee takes no cursor
      const arg = (a: Node, lazy: boolean | undefined, kept: Kept): Node => (lazy && a.$ !== "Var" ? later(a, kept) : rw(a, false));
      // A string that is taken apart for a call or a Jump is evaluated where it is taken apart, around the call. What
      // the call evaluates before it is bound before it, in the order of the arguments: an argument for a parameter
      // that is not lazy, when it is no constant and no variable that holds a value.
      type Pre = ((body: Node) => Node)[];
      const lastSpan = (args: readonly Node[], pos: ReadonlySet<number>): number => args.reduce((m, a, k) => (pos.has(k) && !curOf(a) ? k : m), -1);
      const early = (x: Node, lazy: boolean | undefined, pre: Pre): Node => {
        if (lazy || x.$ === "Lit" || (x.$ === "Var" && !held.has(x.v))) return x;
        const v = fresh(u, "", x.ty);
        // bound as values: the lowering keeps such a binding where it is, and moves a Let to the scope around
        pre.push((body) => ({ $: "BindValues", vars: [v], val: { $: "Values", vals: [x], ty: { k: "values", of: [x.ty] } }, body, ty: body.ty }));
        return rv(v);
      };
      // a call with its cursors; rest: the string the index it gives is in
      const call = (n: Extract<Node, { $: "Call" }>): { node: Node; rest?: Cur } => {
        const pos = callCur(n.def, n.args, (a) => curOf(a) !== undefined);
        const id = pos.size > 0 ? want(n.def, pos) : null;
        const lz = lazyOf(n.def);
        const kept: Kept = [];
        if (id === null) return { node: keep(kept, { ...n, args: n.args.map((a, k) => arg(a, lz[k], kept)) }) };
        const t = twins.get(id)!;
        const pre: Pre = [];
        const last = lastSpan(n.args, pos);
        const here = new Set<number>(); // the strings taken apart for this call
        const curs = new Map<number, Cur>();
        const args = n.args.flatMap((a, k) => {
          if (!pos.has(k)) return [k < last ? early(arg(a, lz[k], kept), lz[k], pre) : arg(a, lz[k], kept)];
          let c = curOf(a);
          if (!c) {
            const made = (c = spanOf(""));
            here.add(k);
            pre.push((body) => spanned(made, a, body));
          }
          curs.set(k, c);
          return [rv(c.b), rv(c.i), rv(c.e)];
        });
        let node: Node = { $: "Call", def: id, args, ty: t.ret };
        let rest = t.sig.ret.k === "suffix" ? curs.get(t.sig.ret.of)! : undefined;
        if (rest && t.sig.ret.k === "suffix" && here.has(t.sig.ret.of)) {
          // the index is into a string taken apart here: the slice is made here, where that string is in scope
          node = prim(ops.slice, [rv(rest.b), node, rv(rest.e)], STRING);
          rest = undefined;
        }
        node = keep(kept, pre.reduceRight((body, w) => w(body), node));
        return { node, ...(rest ? { rest } : {}) };
      };
      const rw = (n: Node, tail: boolean): Node => {
        const ix = tail && sufAt !== null; // an end of a twin that gives an index
        const ty = ix ? IDX : n.ty;
        switch (n.$) {
          case "Var": {
            const c = env.get(n.v);
            if (!ix) return c ? slice(c) : n;
            return c && c.b === base!.b ? rv(c.i) : refuse();
          }
          case "Lit":
            if (!ix) return n;
            return n.value === "" ? rv(base!.e) : refuse();
          case "Fail":
            return { ...n, ty };
          case "Match": {
            const c = curOf(n.on);
            if (!c) return { ...n, on: rw(n.on, false), arms: n.arms.map((a) => ({ ...a, body: rw(a.body, tail) })), ty };
            const arms = stringArms(n) ?? refuse();
            if (n.self) env.set(n.self, c);
            const ti = fresh(u, (arms.t?.hint ?? "") + "_i", IDX);
            if (arms.t) env.set(arms.t, { b: c.b, i: ti, e: c.e });
            const nil = rw(arms.nil, tail);
            let con = rw(arms.both ? clone(u, arms.con) : arms.con, tail);
            if (readsVar(con, ti)) con = bind(ti, prim(ops.next, [rv(c.i)], IDX), con);
            if (arms.x && readsVar(con, arms.x)) con = bind(arms.x, prim(ops.head, [rv(c.b), rv(c.i)], arms.x.ty), con);
            return prim(ops.pick, [prim(ops.end, [rv(c.i), rv(c.e)], BOOL), nil, con], ty);
          }
          case "Let": {
            const c = curOf(n.val);
            if (c) {
              env.set(n.v, c);
              return rw(n.body, tail);
            }
            if (n.val.$ !== "Call") return { ...n, val: rw(n.val, false), body: rw(n.body, tail), ty };
            const r = call(n.val);
            if (!r.rest) return { ...n, val: r.node, body: rw(n.body, tail), ty };
            const ri = fresh(u, n.v.hint + "_i", IDX);
            env.set(n.v, { b: r.rest.b, i: ri, e: r.rest.e });
            return bind(ri, r.node, rw(n.body, tail));
          }
          case "BindValues":
            return { ...n, val: rw(n.val, false), body: rw(n.body, tail), ty };
          case "Call": {
            const r = call(n);
            if (ix) return r.rest && r.rest.b === base!.b ? r.node : refuse();
            if (!r.rest) return r.node;
            // the slice of what the call gives, where the call stands: no binding, which would be evaluated before
            // the arguments around it
            return prim(ops.slice, [rv(r.rest.b), r.node, rv(r.rest.e)], STRING);
          }
          case "Jump": {
            const pre: Pre = [];
            const kept: Kept = [];
            const last = lastSpan(n.args, tw.pos);
            const args = n.args.flatMap((a, k) => {
              if (!tw.pos.has(k)) {
                // a lazy parameter that may hold a thunk: the lowering evaluates an argument that reads it in the round
                if (k < last && d.lazy[k] && d.held[k] && a.$ !== "Var" && readsVar(a, qs[k]!)) refuse();
                return [k < last ? early(arg(a, d.lazy[k], kept), d.lazy[k], pre) : arg(a, d.lazy[k], kept)];
              }
              let c = curOf(a);
              if (k === sufAt && (!c || c.b !== base!.b)) refuse();
              if (!c) {
                const made = (c = spanOf(""));
                const of = rw(a, false);
                pre.push((body) => spanned(made, of, body));
              }
              return [rv(c.b), rv(c.i), rv(c.e)];
            });
            return keep(kept, pre.reduceRight((body, w) => w(body), { ...n, args } as Node));
          }
          case "Lam": {
            const kept: Kept = [];
            const body = later(n.body, kept);
            return keep(kept, { ...n, body });
          }
          default: {
            const pk = pickOf(n);
            if (pk) return { ...pk, args: [rw(pk.args[0]!, false), rw(pk.args[1]!, tail), rw(pk.args[2]!, tail)], ty };
            if (ix) refuse();
            const lc = n.$ === "Prim" && n.op === ops.len ? curOf(n.args[0]!) : undefined;
            if (lc) return prim(ops.curLen, [rv(lc.i), rv(lc.e)], n.ty);
            const kids = children(n);
            const next = kids.map((c) => rw(c, false));
            return next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
          }
        }
      };
      tw.body = rw(clone(u, d.body, ren), true);
    }

    try {
      const bodies = new Map<DefId, Node>();
      const notes: Cursors["notes"] = [];
      for (const d of defs) {
        const w = walker(d.id);
        const s = scans.get(d.id)!;
        if (ops.log && d.params.some((p) => p.ty.k === "string"))
          ops.log(
            `${d.id}\tW=${[...w]}\tsuf=${[...(suf.get(d.id) ?? [])]}\t${d.params.map((p, j) => (p.ty.k !== "string" ? "" : `${j}:${cand(d, j) ? "" : d.held[j] ? "held " : "nocand "}${ok.has(key(d.id, j)) ? "ok " : ""}r${s.info[j]!.reads}h${s.info[j]!.hands}${s.info[j]!.other ? " other" : ""}${s.info[j]!.endDer ? " end" : ""}`)).filter(Boolean).join(" | ")}\tends=${s.ends.map((e) => e.k[0] + (e.k === "der" ? e.j : "")).join("")}`,
          );
        if (w.size === 0) {
          // a def that steps through a string and is no candidate: say why
          const j = d.params.findIndex((p, k) => p.ty.k === "string" && !cand(d, k) && !banned.has(key(d.id, k)) && stepsItself(d, k));
          if (j >= 0)
            notes.push({
              def: d.id,
              text: d.loop.some((k) => k !== d.id) ? "declined: it is not a loop of its own (it is part of a loop that runs several defs)" : "declined: the string it steps through is not a parameter of its loop that never holds a thunk",
            });
          continue;
        }
        const id = want(d.id, w)!;
        const t = twins.get(id)!;
        const curs = new Map<number, Cur>();
        const args = d.params.flatMap((p, j) => {
          if (!w.has(j)) return [rv(p)];
          const c = spanOf(p.hint);
          curs.set(j, c);
          return [rv(c.b), rv(c.i), rv(c.e)];
        });
        let body: Node = { $: "Call", def: id, args, ty: t.ret };
        if (t.sig.ret.k === "suffix") {
          const c = curs.get(t.sig.ret.of)!;
          body = prim(ops.slice, [rv(c.b), body, rv(c.e)], STRING);
        }
        for (const [j, c] of [...curs].reverse()) body = spanned(c, rv(d.params[j]!), body);
        bodies.set(d.id, body);
        const sliced = [...w].filter((j) => s.info[j]!.other).map((j) => ops.local(d.params[j]!));
        notes.push({ def: d.id, text: `applied, string ${[...w].map((j) => ops.local(d.params[j]!)).join(", ")} carried as a cursor${sliced.length ? `; a slice made where ${sliced.join(", ")} is used as a string` : ""}` });
      }
      while (queue.length > 0) build(twins.get(queue.shift()!)!);
      return { bodies, twins, notes };
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      for (const j of e.pos) banned.add(key(e.def, j));
    }
  }

  // The def hands a rest of parameter k back to itself at k, whatever else holds.
  function stepsItself(d: CurDef, k: number): boolean {
    const p = d.params[k]!;
    const rest = new Set<Var>();
    let found = false;
    const go = (n: Node): void => {
      if (n.$ === "Match" && n.on.$ === "Var" && (n.on.v === p || rest.has(n.on.v))) {
        const t = stringArms(n)?.t;
        if (t) rest.add(t);
      }
      if ((n.$ === "Jump" || (n.$ === "Call" && n.def === d.id)) && n.args[k]?.$ === "Var" && rest.has((n.args[k] as Extract<Node, { $: "Var" }>).v)) found = true;
      children(n).forEach(go);
    };
    go(d.body);
    return found;
  }
}
