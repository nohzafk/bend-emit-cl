// ---- A Sum Passed As Its Tag And Fields ----
// A loop whose state is a value of a sum type makes one record a round: a def makes the next state, the next
// round's match takes it apart, and nothing else reads it. Here such a value is passed as several values: a
// tag, the number of its constructor among the type's, and slots that hold the constructor's fields.
//
//   a loop's parameter of the type   is the tag and the slots, each a parameter; the match on it is a match on
//                                    the tag, and an arm's fields are the slots;
//   a def that gives such a value    has a twin that gives the tag and the slots as values; where the def ends
//                                    in a constructor the twin ends in those values and makes no record;
//   a def that takes one             has a twin that takes the tag and the slots, when all it does with the
//                                    value is match on it, give it as its own result, or pass it on.
//
// A twin is made only where it can be made whole: a use of the value that needs the record (a field of another
// constructor, an argument of a def that has no such twin, a function value that reads it) means no twin, and
// the caller keeps the def as it is. So a twin never makes a record of the value again.
//
// The start is a loop one of whose rounds makes its state (a constructor at the jump, or a call's result); the
// twins of the defs it calls follow from it. The loop's def stays as an entry that takes the record apart once
// and calls the twin.
//
// The slots of a type: one for each field of its widest constructor, counted by kind. Fields that are words of
// one type (Nat, U32, Char) share slots of that type; all others share slots of any type. A slot a constructor
// has no field for holds 0. The fields of a constructor are computed in their order before they go to slots.
import { children, clone, freeVars, fresh, readsVar, ref, withChildren } from "../ir/node.ts";
import type { CtorId, DefId, Node, Unit, Var } from "../ir/node.ts";
import { ANY, U32 } from "../ir/types.ts";
import type { Ty, TypeId } from "../ir/types.ts";

export interface SumDef {
  id: DefId;
  params: readonly Var[];
  ret: Ty;
  body: Node; // in the value phase
  loop: readonly DefId[];
}
export interface SumOps {
  /** The node chooses its second or third argument by its first. */
  pick: (n: Node) => boolean;
  /** A type that is never passed this way. */
  skip: (t: TypeId) => boolean;
  /** For the notes: a def's name, a type's. */
  fn: (d: DefId) => string;
  /** For a trace of the twins that could not be made (BEND_EMIT_SUMS_LOG). */
  log?: (line: string) => void;
}
export interface SumTwin {
  id: DefId;
  of: DefId;
  suffix: string;
  params: Var[];
  ret: Ty;
  body: Node;
}
export interface Sums {
  bodies: Map<DefId, Node>; // the defs that are entries now: the new body
  twins: Map<DefId, SumTwin>;
  notes: { def: DefId; text: string }[];
}
/** slots: the most slots a type is passed in. twins: the most twins one def gets. */
export const SUM = { slots: 6, twins: 4, restarts: 12 };

interface Layout {
  id: TypeId;
  ctors: CtorId[];
  tys: Ty[];
  at: Map<CtorId, number[]>; // of a constructor: the slot of each field
}
interface Sp {
  lay: Layout;
  tag: Var;
  slots: Var[];
}
class No extends Error {}
class Restart extends Error {}

const WORDS: ReadonlySet<string> = new Set(["nat", "u32", "char"]);
const atomic = (n: Node): boolean => n.$ === "Var" || n.$ === "Lit";
const lit = (value: number, ty: Ty): Node => ({ $: "Lit", value, ty });
const letIn = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });

export function sums(u: Unit, defs: readonly SumDef[], ops: SumOps): Sums {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const lays = new Map<TypeId, Layout | null>();
  const wide = new Map<TypeId, number>(); // the types that need more values than the limit, and how many
  const layOf = (ty: Ty): Layout | null => {
    if (ty.k !== "adt") return null;
    if (lays.has(ty.id)) return lays.get(ty.id)!;
    const made = ((): Layout | null => {
      const t = u.types.get(ty.id);
      if (!t || t.ctors.length < 2 || ops.skip(ty.id)) return null;
      const cs = t.ctors.map((c) => u.ctors.get(c));
      if (cs.some((c) => !c) || !cs.some((c) => c!.fields.length > 0)) return null;
      const tys: Ty[] = [];
      const at = new Map<CtorId, number[]>();
      for (const c of cs) {
        const used = new Set<number>();
        at.set(
          c!.id,
          c!.fields.map((f) => {
            const k = WORDS.has(f.ty.k) ? f.ty.k : "any";
            let s = tys.findIndex((x, i) => !used.has(i) && x.k === k);
            if (s < 0) s = tys.push(k === "any" ? ANY : f.ty) - 1;
            used.add(s);
            return s;
          }),
        );
      }
      if (tys.length > SUM.slots) wide.set(ty.id, 1 + tys.length);
      // a slot every constructor fills with one type has that type
      tys.forEach((t, k) => {
        if (t.k !== "any") return;
        const held = cs.map((c) => {
          const f = at.get(c!.id)!.indexOf(k);
          return f < 0 ? null : c!.fields[f]!.ty;
        });
        const one = held[0];
        if (one && one.k !== "any" && held.every((h) => h !== null && JSON.stringify(h) === JSON.stringify(one))) tys[k] = one;
      });
      return tys.length > SUM.slots ? null : { id: ty.id, ctors: t.ctors, tys, at };
    })();
    lays.set(ty.id, made);
    return made;
  };
  const mk = (lay: Layout, hint: string): Sp => ({ lay, tag: fresh(u, hint + "_tag", U32), slots: lay.tys.map((t, i) => fresh(u, `${hint}_${i}`, t)) });
  const flat = (sp: Sp): Node[] => [ref(sp.tag), ...sp.slots.map(ref)];
  const comps = (t: Ty): Ty[] => (t.k === "values" ? t.of : [t]);
  const retOf = (d: SumDef, R: readonly number[]): Ty => {
    if (R.length === 0) return d.ret;
    const of = comps(d.ret).flatMap((t, j) => {
      if (!R.includes(j)) return [t];
      const lay = layOf(t);
      if (!lay) throw new No("n1");
      return [U32, ...lay.tys];
    });
    return { k: "values", of };
  };
  // The record x taken apart: its tag, then each slot, by a match of its own.
  const explode = (x: Node, lay: Layout, hint: string, wraps: ((rest: Node) => Node)[]): Sp => {
    const sp = mk(lay, hint);
    const pick = (ty: Ty, of: (c: CtorId, i: number) => { fields: Var[]; at: number[]; body: Node }): Node => ({
      $: "Match",
      on: x,
      arms: lay.ctors.map((c, i) => {
        const a = of(c, i);
        return { pat: { k: "ctor" as const, ctor: c, fields: a.fields, at: a.at }, body: a.body };
      }),
      ty,
      self: fresh(u, "", x.ty),
    });
    wraps.push((rest) =>
      letIn(
        sp.tag,
        pick(U32, (_c, i) => ({ fields: [], at: [], body: lit(i, U32) })),
        rest,
      ),
    );
    sp.slots.forEach((s, k) =>
      wraps.push((rest) =>
        letIn(
          s,
          pick(s.ty, (c) => {
            const f = lay.at.get(c)!.indexOf(k);
            if (f < 0) return { fields: [], at: [], body: lit(0, s.ty) };
            const v = fresh(u, "", u.ctors.get(c)!.fields[f]!.ty);
            return { fields: [v], at: [f], body: ref(v) };
          }),
          rest,
        ),
      ),
    );
    return sp;
  };

  const dead = new Set<string>();
  const run = (): Sums => {
    interface Entry {
      id: DefId;
      building: boolean;
      lent: boolean;
      made: number;
      twin?: SumTwin;
    }
    const memo = new Map<string, Entry>();
    const count = new Map<DefId, number>();
    const want = (d: DefId, P: readonly number[], R: readonly number[]): Entry => {
      const def = byId.get(d);
      if (!def || def.loop.length > 1 || (def.loop.length === 1 && def.loop[0] !== d)) throw new No("n2");
      const key = `${d}|${P.join(",")}|${R.join(",")}`;
      if (dead.has(key)) throw new No("n3");
      const m = memo.get(key);
      if (m) {
        if (m.building) m.lent = true;
        return m;
      }
      if ((count.get(d) ?? 0) >= SUM.twins) throw new No("n4");
      const suffix = "$t" + P.map((i) => `p${i}`).join("") + R.map((j) => `r${j}`).join("");
      const e: Entry = { id: d + suffix, building: true, lent: false, made: 0 };
      memo.set(key, e);
      try {
        e.twin = build(def, P, R, e, suffix);
        e.building = false;
        count.set(d, (count.get(d) ?? 0) + 1);
        return e;
      } catch (x) {
        memo.delete(key);
        if (x instanceof No) {
          dead.add(key);
          ops.log?.(`${key}: ${x.message}`);
          // a twin already called by another is gone: everything is made again without it
          if (e.lent) throw new Restart();
        }
        throw x;
      }
    };

    const build = (def: SumDef, P: readonly number[], R: readonly number[], e: Entry, suffix: string): SumTwin => {
      const ren = new Map<Var, Var>();
      const env0 = new Map<Var, Sp>();
      const params: Var[] = [];
      const pLay = new Map<number, Layout>();
      def.params.forEach((p, i) => {
        const q = fresh(u, p.hint, p.ty);
        ren.set(p, q);
        if (!P.includes(i)) return void params.push(q);
        const lay = layOf(p.ty);
        if (!lay) throw new No("n5");
        const sp = mk(lay, p.hint);
        pLay.set(i, lay);
        env0.set(q, sp);
        params.push(sp.tag, ...sp.slots);
      });
      const retTy = retOf(def, R);
      const rLay = new Map(R.map((j) => [j, layOf(comps(def.ret)[j]!)!]));
      const many = def.ret.k === "values";
      const isLoop = def.loop.length === 1;

      const call = (n: Extract<Node, { $: "Call" }>, env: Map<Var, Sp>, R2: readonly number[]): Node => {
        const I = n.args.flatMap((a, i) => (a.$ === "Var" && env.has(a.v) ? [i] : []));
        if (I.length === 0 && R2.length === 0) return { ...n, args: n.args.map((a) => conv(a, env, null)) };
        const callee = byId.get(n.def);
        if (!callee || callee.params.length !== n.args.length) throw new No("n6");
        for (const i of I) if (layOf(callee.params[i]!.ty)?.id !== env.get((n.args[i] as Extract<Node, { $: "Var" }>).v)!.lay.id) throw new No("n7");
        const t = want(n.def, I, R2);
        const args = n.args.flatMap((a, i) => (I.includes(i) ? flat(env.get((a as Extract<Node, { $: "Var" }>).v)!) : [conv(a, env, null)]));
        return { $: "Call", def: t.id, args, ty: retOf(callee, R2) };
      };
      // the fields of a constructor, each computed in order, as the tag and the slots
      const made = (n: Extract<Node, { $: "Make" }>, lay: Layout, env: Map<Var, Sp>, wraps: ((rest: Node) => Node)[]): Node[] => {
        const pos = lay.at.get(n.ctor)!;
        const out: Node[] = [lit(lay.ctors.indexOf(n.ctor), U32), ...lay.tys.map((t) => lit(0, t))];
        n.args.forEach((a, f) => {
          const x = conv(a, env, null);
          out[1 + pos[f]!] = atom(x, wraps);
        });
        return out;
      };
      const atom = (x: Node, wraps: ((rest: Node) => Node)[]): Node => {
        if (atomic(x)) return x;
        const v = fresh(u, "", x.ty);
        wraps.push((rest) => letIn(v, x, rest));
        return ref(v);
      };
      const close = (wraps: ((rest: Node) => Node)[], last: Node): Node => wraps.reduceRight((rest, w) => w(rest), last);
      // Where a value ends. ty: the type the nodes above the ends get, when the ends change it. leaf: what an end
      // becomes. jump: the def ends there too, so a Jump may stand there.
      interface K {
        ty: Ty | null;
        leaf: ((n: Node, env: Map<Var, Sp>) => Node) | null;
        jump: boolean;
      }
      const valuesOf = (lay: Layout): Ty => ({ k: "values", of: [U32, ...lay.tys] });
      // a value of the type as its tag and slots, where a def or a choice ends in it
      const one = (lay: Layout, ty: Ty): K => ({
        ty,
        jump: false,
        leaf: (n, env) => {
          if (n.$ === "Call") {
            const before = e.made;
            try {
              return call(n, env, [0]);
            } catch (x) {
              if (!(x instanceof No)) throw x;
              e.made = before;
            }
          }
          const wraps: ((rest: Node) => Node)[] = [];
          const vals = given(n, lay, env, wraps);
          return close(wraps, { $: "Values", vals, ty });
        },
      });
      const choice = (n: Node): boolean => n.$ === "Match" || n.$ === "Let" || n.$ === "BindValues" || ops.pick(n);
      // A value of the type as its tag and slots: of a constructor its fields, of a call its twin's values, of a
      // choice what each side gives; of anything else, the record taken apart.
      const given = (v: Node, lay: Layout, env: Map<Var, Sp>, wraps: ((rest: Node) => Node)[]): Node[] => {
        if (v.$ === "Var" && env.has(v.v)) {
          if (env.get(v.v)!.lay.id !== lay.id) throw new No("n8");
          return flat(env.get(v.v)!);
        }
        if (v.$ === "Make" && lay.at.has(v.ctor)) {
          e.made++;
          return made(v, lay, env, wraps);
        }
        if (v.$ === "Call" || choice(v)) {
          const before = e.made;
          try {
            const c = v.$ === "Call" ? call(v, env, [0]) : conv(v, env, one(lay, valuesOf(lay)));
            const sp = mk(lay, "");
            wraps.push((rest) => ({ $: "BindValues", vars: [sp.tag, ...sp.slots], val: c, body: rest, ty: rest.ty }));
            if (v.$ === "Call") e.made++;
            return flat(sp);
          } catch (x) {
            if (!(x instanceof No)) throw x;
            e.made = before;
          }
        }
        return flat(explode(atom(conv(v, env, null), wraps), lay, "", wraps));
      };
      const leaf = (n: Node, env: Map<Var, Sp>): Node => {
        if (!many) return one(rLay.get(0)!, retTy).leaf!(n, env);
        if (n.$ === "Call") return call(n, env, R);
        if (n.$ !== "Values") throw new No("n10");
        const wraps: ((rest: Node) => Node)[] = [];
        const vals = n.vals.flatMap((v, j) => (R.includes(j) ? given(v, rLay.get(j)!, env, wraps) : [atom(conv(v, env, null), wraps)]));
        return close(wraps, { $: "Values", vals, ty: retTy });
      };
      const jump = (n: Extract<Node, { $: "Jump" }>, env: Map<Var, Sp>): Node => {
        if (!isLoop || n.to !== 0 || n.args.length !== def.params.length) throw new No("n11");
        const ty = R.length > 0 ? retTy : n.ty;
        if (P.length === 0) return { ...n, args: n.args.map((a) => conv(a, env, null)), ty };
        const same = (a: Node, i: number): boolean => a.$ === "Var" && env.has(a.v) && env.get(a.v)!.lay.id === pLay.get(i)!.id;
        const plainArgs = n.args.every((a, i) => (P.includes(i) ? same(a, i) : true));
        const wraps: ((rest: Node) => Node)[] = [];
        const args = n.args.flatMap((a, i): Node[] => {
          if (P.includes(i)) return given(a, pLay.get(i)!, env, wraps);
          const x = conv(a, env, null);
          return [plainArgs ? x : atom(x, wraps)];
        });
        return close(wraps, { $: "Jump", to: 0, args, ty });
      };
      const top: K = { ty: R.length > 0 ? retTy : null, leaf: R.length > 0 ? leaf : null, jump: true };
      // Not mapEnds: bindings and pattern arms change the sum environment, and operands are converted too.
      const conv = (n: Node, env: Map<Var, Sp>, k: K | null): Node => {
        const tyOf = (x: Node): Ty => k?.ty ?? x.ty;
        switch (n.$) {
          case "Let": {
            const lay = layOf(n.v.ty);
            if (lay && ((n.val.$ === "Make" && lay.at.has(n.val.ctor)) || n.val.$ === "Call" || choice(n.val))) {
              const before = e.made;
              try {
                const wraps: ((rest: Node) => Node)[] = [];
                const sp = mk(lay, n.v.hint);
                const vals = given(n.val, lay, env, wraps);
                [sp.tag, ...sp.slots].forEach((v, i) => wraps.push((rest) => letIn(v, vals[i]!, rest)));
                return close(wraps, conv(n.body, new Map(env).set(n.v, sp), k));
              } catch (x) {
                if (!(x instanceof No)) throw x;
                e.made = before;
              }
            }
            const body = conv(n.body, env, k);
            return { ...n, val: conv(n.val, env, null), body, ty: body.ty };
          }
          case "BindValues": {
            const J = n.vars.flatMap((v, j) => (layOf(v.ty) ? [j] : []));
            if (n.val.$ === "Call" && J.length > 0) {
              const before = e.made;
              try {
                const c = call(n.val, env, J);
                const env2 = new Map(env);
                const vars = n.vars.flatMap((v, j) => {
                  if (!J.includes(j)) return [v];
                  const sp = mk(layOf(v.ty)!, v.hint);
                  env2.set(v, sp);
                  return [sp.tag, ...sp.slots];
                });
                e.made++;
                const body = conv(n.body, env2, k);
                return { $: "BindValues", vars, val: c, body, ty: body.ty };
              } catch (x) {
                if (!(x instanceof No)) throw x;
                e.made = before;
              }
            }
            const body = conv(n.body, env, k);
            return { ...n, val: conv(n.val, env, null), body, ty: body.ty };
          }
          case "Match": {
            if (!(n.on.$ === "Var" && env.has(n.on.v))) {
              return { ...n, on: conv(n.on, env, null), arms: n.arms.map((a) => ({ pat: a.pat, body: conv(a.body, env, k) })), ty: tyOf(n) };
            }
            const sp = env.get(n.on.v)!;
            if (n.self && n.arms.some((a) => readsVar(a.body, n.self!))) throw new No("n12");
            const rows = n.arms.map((a) => {
              if (a.pat.k === "lit") throw new No("n13");
              const body = conv(a.body, env, k);
              if (a.pat.k === "default") return { at: -1, body };
              const pos = sp.lay.at.get(a.pat.ctor);
              if (!pos) throw new No("n14");
              const where = a.pat.at ?? a.pat.fields.map((_, i) => i);
              return { at: sp.lay.ctors.indexOf(a.pat.ctor), body: a.pat.fields.reduceRight((rest, f, i) => letIn(f, ref(sp.slots[pos[where[i]!]!]!), rest), body) };
            });
            // the row that takes the rest is the last one
            const rest = rows.findIndex((r) => r.at < 0);
            if (rest >= 0) rows.push({ at: sp.lay.ctors.length, body: rows.splice(rest, 1)[0]!.body });
            return { $: "Match", on: ref(sp.tag), arms: rows.map((r) => ({ pat: { k: "lit" as const, value: r.at, bits: 32, fields: [] }, body: r.body })), ty: tyOf(n), num: "U32", self: fresh(u, "", U32) };
          }
          case "Prim":
            if (ops.pick(n)) return { ...n, args: [conv(n.args[0]!, env, null), conv(n.args[1]!, env, k), conv(n.args[2]!, env, k)], ty: tyOf(n) };
            break;
          case "Jump":
            if (!k?.jump) throw new No("n15");
            return jump(n, env);
          case "Fail":
            return { ...n, ty: tyOf(n) };
          case "Lam":
            // a function value keeps what it reads: the record, not its parts
            for (const v of freeVars(n)) if (env.has(v)) throw new No("n17");
            break;
          default:
        }
        if (k?.leaf) return k.leaf(n, env);
        if (n.$ === "Var") {
          if (env.has(n.v)) throw new No("n16");
          return n;
        }
        if (n.$ === "Call") return call(n, env, []);
        const kids = children(n);
        return kids.length === 0
          ? n
          : withChildren(
              n,
              kids.map((c) => conv(c, env, null)),
            );
      };
      const body = conv(clone(u, def.body, ren), env0, top);
      return { id: e.id, of: def.id, suffix, params, ret: retTy, body };
    };

    const out: Sums = { bodies: new Map(), twins: new Map(), notes: [] };
    const tried = (f: () => Entry): Entry | null => {
      try {
        return f();
      } catch (x) {
        if (x instanceof No) return null;
        throw x;
      }
    };
    for (const d of defs) {
      if (d.loop.length !== 1 || d.loop[0] !== d.id) continue;
      const cand = d.params.flatMap((p, i) => (layOf(p.ty) ? [i] : []));
      if (cand.length === 0) {
        const w = d.params.filter((p) => p.ty.k === "adt" && wide.has(p.ty.id));
        if (w.length > 0) out.notes.push({ def: d.id, text: `declined: ${w.map((p) => `${p.hint} would be ${wide.get((p.ty as { id: TypeId }).id)} values`).join(", ")}, more than ${1 + SUM.slots}` });
        continue;
      }
      // a parameter by itself: whether the loop can do without the record, and whether a round makes one
      const alone = cand.map((i) => [i, tried(() => want(d.id, [i], []))] as const);
      const ok = alone.flatMap(([i, e]) => (e && e.made > 0 ? [i] : []));
      if (ok.length === 0) {
        const kept = alone.flatMap(([i, e]) => (e ? [] : [d.params[i]!.hint]));
        const same = alone.flatMap(([i, e]) => (e ? [d.params[i]!.hint] : []));
        out.notes.push({ def: d.id, text: kept.length > 0 ? `declined: the loop needs its ${kept.join(", ")} as a record` : `declined: no round makes its ${same.join(", ")}` });
        continue;
      }
      const all = ok.length > 1 ? tried(() => want(d.id, ok, [])) : null;
      const P = all ? ok : [ok[0]!];
      const e = all ?? want(d.id, P, []);
      const wraps: ((rest: Node) => Node)[] = [];
      const args = d.params.flatMap((p, i) => (P.includes(i) ? flat(explode(ref(p), layOf(p.ty)!, p.hint, wraps)) : [ref(p)]));
      out.bodies.set(
        d.id,
        wraps.reduceRight((rest, w) => w(rest), { $: "Call", def: e.id, args, ty: d.ret } as Node),
      );
      out.notes.push({ def: d.id, text: `applied, ${P.map((i) => `${d.params[i]!.hint}, a ${layOf(d.params[i]!.ty)!.id}, as ${1 + layOf(d.params[i]!.ty)!.tys.length} values`).join("; ")}` });
    }
    // the twins the entries reach
    const all = new Map([...memo.values()].filter((e) => e.twin).map((e) => [e.id, e.twin!]));
    const reach = (n: Node): void => {
      if (n.$ === "Call" && all.has(n.def) && !out.twins.has(n.def)) {
        out.twins.set(n.def, all.get(n.def)!);
        reach(all.get(n.def)!.body);
      }
      children(n).forEach(reach);
    };
    for (const b of out.bodies.values()) reach(b);
    return out;
  };
  for (let i = 0; i < SUM.restarts; i++) {
    try {
      return run();
    } catch (x) {
      if (!(x instanceof Restart)) throw x;
    }
  }
  return { bodies: new Map(), twins: new Map(), notes: [] };
}
