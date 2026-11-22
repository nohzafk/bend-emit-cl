// ---- Products in Their Parts ----
// A product is a pair, or a record of an `is Data` type with one constructor that is emitted
// as a struct. Each one made is an allocation, though most are taken apart where they arrive.
// This pass keeps such a product in its parts: a def whose parameter is only read apart gets a
// twin that takes the parts (pass/twin.ts), a def whose result is a product being made gets a
// twin that gives the parts as several values, and each call that makes the argument, or
// takes the result apart, calls the twin. The def stays for every other caller.
//
// Three tables, each settled before a def is changed:
//   R  for each def, how deep the product it returns is made where it ends (a Make, an
//      operation that makes a pair, a call of a def with such an R): the join over its ends,
//      least fixed point, within the result's type.
//   S  for each parameter, how deep it is only read apart: every read is a Match on it (and so
//      on for the fields the Match binds), or hands it to a parameter that is read apart, or
//      hands it back at a Jump to itself. Greatest fixed point: every product parameter starts
//      as deep as its type, and loses what a read does not allow. A parameter that may hold a
//      thunk, of a loop, also has to get, at each Jump, what is safe to evaluate there.
//   a twin is made when a call asks for it, at most VARIANTS for a def.
// Nothing is evaluated that was not: a part is a value where its product was one, and an
// argument for a parameter that may hold a thunk is taken apart only when evaluating it is
// safe (ops.safe).
import { children, fresh, readsVar, ref, subst, withChildren } from "../ir/node.ts";
import type { CtorId, DefId, Node, Unit, Var } from "../ir/node.ts";
import type { Ty } from "../ir/types.ts";
import { PAIR, normal } from "./normal.ts";
import { VAL, prod, repEq, twinId } from "./sig.ts";
import type { Rep, Sig } from "./sig.ts";
import { ctorOf, flatArgs, leafTys, makeOf, mapTails, partTys, splitTwin } from "./twin.ts";
import type { FlatCx, Prod } from "./twin.ts";

export interface ProdDef {
  id: DefId;
  params: readonly Var[];
  ret: Ty;
  body: Node; // in the value phase
  loop: readonly DefId[];
  lazy: readonly boolean[]; // the parameter may hold a thunk
}
export interface ProdOps {
  /** The operation makes a pair, and can give its two parts as values. */
  pairPrim: (n: Node) => boolean;
  /** The node is a choice of its second or third argument by its first. */
  pick: (n: Node) => boolean;
  /** Evaluating the node early is safe: it ends, without an error, and forces none of thunks. */
  safe: (a: Node, thunks: ReadonlySet<Var>, self: DefId) => boolean;
  /** For the notes: a def's and a twin's name, a variable's. */
  fn: (d: DefId, twin?: Sig) => string;
  local: (v: Var) => string;
}
export interface TwinDef {
  id: DefId;
  of: DefId;
  sig: Sig;
  params: Var[];
  from: number[]; // for each parameter: the def's parameter it is, or is a part of
  lazy: boolean[];
  ret: Ty;
  body: Node;
}
export interface Products {
  bodies: Map<DefId, Node>; // each def's body with its calls of twins
  twins: Map<DefId, TwinDef>; // the twins some body calls
  /** What the pass did with each def: "applied, <detail>" or "declined: <condition>", in the defs' order. */
  notes: { def: DefId; text: string }[];
}
/** The most twins one def gets. */
export const VARIANTS = 8;
const DEPTH = 8;

const isProd = (r: Rep | Sig["ret"]): r is Prod => r.k === "prod";
function meet(a: Rep, b: Rep): Rep {
  return !isProd(a) || !isProd(b) || a.kind !== b.kind || a.parts.length !== b.parts.length ? VAL : prod(a.kind, ...a.parts.map((x, i) => meet(x, b.parts[i]!)));
}
function join(a: Rep, b: Rep): Rep {
  if (!isProd(a)) return b.k === "cur" ? VAL : b;
  return !isProd(b) || a.kind !== b.kind || a.parts.length !== b.parts.length ? a : prod(a.kind, ...a.parts.map((x, i) => join(x, b.parts[i]!)));
}

interface Ctx {
  id: DefId; // the def the body is of, or is a twin of
  loop: readonly DefId[];
  params: readonly Var[]; // as the body names them
  thunks: ReadonlySet<Var>;
  twin?: readonly Rep[]; // the body is a twin's, before its Jumps are flattened: how the twin takes each parameter
  ret: Rep; // how deep the body's ends are taken apart: the twin's result
}

export function products(u: Unit, defs: readonly ProdDef[], ops: ProdOps): Products {
  const by = new Map(defs.map((d) => [d.id, d]));
  const multi = (d: ProdDef): boolean => d.loop.some((k) => k !== d.id);
  const said = new Map<DefId, Set<string>>();
  const say = (def: DefId, text: string): void => void (said.get(def) ?? said.set(def, new Set()).get(def)!).add(text);
  const param = (d: ProdDef, i: number): string => `parameter ${ops.local(d.params[i]!)}`;
  const twins = new Map<DefId, TwinDef>();

  const kindOf = (c: CtorId): string | null => {
    if (c === PAIR) return "pair";
    const cd = u.ctors.get(c);
    const t = cd && u.types.get(cd.type);
    return cd && t && cd.rep === "struct" && t.kind === "data" && t.ctors.length === 1 && cd.fields.length > 0 ? c : null;
  };
  // how deep a value of the type can be taken apart
  const typeRep = (ty: Ty, depth = 0): Rep => {
    if (depth >= DEPTH) return VAL;
    if (ty.k === "pair") return prod("pair", typeRep(ty.a, depth + 1), typeRep(ty.b, depth + 1));
    if (ty.k !== "adt") return VAL;
    const c = u.types.get(ty.id)?.ctors[0];
    if (c === undefined || kindOf(c) !== c) return VAL;
    const flatR = prod(c, ...u.ctors.get(c)!.fields.map(() => VAL)) as Prod;
    const tys = partTys(u, ty, flatR);
    return tys ? prod(c, ...tys.map((t) => typeRep(t, depth + 1))) : VAL;
  };

  // ---- R ----
  const R = new Map<DefId, Rep>();
  // how deep the node is a product being made. env: what the variables a Let binds are
  const given = (a: Node, env?: ReadonlyMap<Var, Rep>): Rep => {
    switch (a.$) {
      case "Make": {
        const k = kindOf(a.ctor);
        return k ? prod(k, ...a.args.map((x) => given(x, env))) : VAL;
      }
      case "Call": {
        const tw = twins.get(a.def);
        return tw ? (tw.sig.ret.k === "val" ? (R.get(tw.of) ?? VAL) : VAL) : (R.get(a.def) ?? VAL);
      }
      case "Prim":
        return ops.pairPrim(a) ? prod("pair", VAL, VAL) : VAL;
      case "Var":
        return env?.get(a.v) ?? VAL;
      case "Let":
      case "BindValues":
        return given(a.body, env);
      default:
        return VAL;
    }
  };
  const retT = new Map(defs.map((d) => [d.id, typeRep(d.ret)]));

  // ---- S ----
  const S = new Map<DefId, Rep[]>(defs.map((d) => [d.id, d.params.map((p) => (multi(d) ? VAL : typeRep(p.ty)))]));
  for (const d of defs) if (multi(d)) d.params.forEach((p, i) => isProd(typeRep(p.ty)) && say(d.id, `declined: ${param(d, i)}: the def is in a loop of several defs`));
  // how deep v, a product as deep as T, is only read apart in root; a value where nothing reads it apart.
  // want: how deep what root ends in is taken apart by whoever gets it.
  const useOf = (root: Node, v: Var, T: Rep, cx: Ctx, want: Rep, lost?: (why: string) => void): Rep => {
    const x = useIn(root, v, T, cx, want, lost);
    if (!x.seen && isProd(x.r)) lost?.("nothing reads it apart");
    return x.seen ? x.r : VAL;
  };
  // seen: something reads v
  const useIn = (root: Node, v: Var, T: Rep, cx: Ctx, want: Rep, lost?: (why: string) => void): { r: Rep; seen: boolean } => {
    if (!isProd(T)) return { r: VAL, seen: true };
    let r: Rep = T;
    let seen = false;
    const at = (p: Node | null): string => (!p ? "the body's end" : p.$ === "Call" ? `a call of ${p.def}` : p.$ === "Prim" ? `the operation ${p.op}` : p.$ === "Make" ? `a ${p.ctor.slice(Math.max(p.ctor.lastIndexOf("/"), p.ctor.lastIndexOf(":")) + 1)}` : `a ${p.$}`);
    // w: how deep n is taken apart where it stands
    const go = (n: Node, up: Node | null, w: Rep): void => {
      if (!isProd(r)) return;
      switch (n.$) {
        case "Var":
          if (n.v !== v) return;
          seen = true;
          r = meet(r, w);
          if (!isProd(r)) lost?.(up && (up.$ === "Call" || up.$ === "Jump") ? `it is given to a parameter of ${up.$ === "Call" ? up.def : "the loop"} that is not read apart` : `it is used whole in ${at(up)}`);
          return;
        case "Let":
        case "BindValues":
          go(n.val, n, VAL);
          return go(n.body, n, w);
        case "Match": {
          const mine = n.on.$ === "Var" && n.on.v === v;
          if (mine) seen = true;
          else go(n.on, n, VAL);
          // an arm that does not read a part says nothing of it
          for (const { pat, body } of n.arms) {
            if (mine && isProd(r)) {
              if (pat.k === "ctor" && pat.ctor === ctorOf(r)) {
                const cur: Prod = r;
                const parts = cur.parts.slice();
                pat.fields.forEach((f, j) => {
                  const k = pat.at?.[j] ?? j;
                  const x = useIn(body, f, cur.parts[k]!, cx, w);
                  if (x.seen) parts[k] = x.r;
                });
                r = meet(r, prod(cur.kind, ...parts));
              } else if (pat.k !== "default") return void ((r = VAL), lost?.("a Match on it is on a number or another constructor"));
              if (n.self && readsVar(body, n.self)) r = meet(r, useOf(body, n.self, r, cx, w));
            }
            go(body, n, w);
          }
          return;
        }
        case "Make": {
          const k = kindOf(n.ctor);
          const to = k && isProd(w) && w.kind === k && w.parts.length === n.args.length ? w.parts : null;
          return n.args.forEach((a, j) => go(a, n, to?.[j] ?? VAL));
        }
        case "Call":
        case "Jump": {
          const callee = n.$ === "Call" ? n.def : cx.loop[n.to];
          return n.args.forEach((a, i) => {
            if (a.$ === "Var" && a.v === v && callee === cx.id && n.$ === "Jump" && cx.params[i] === v) return void (seen = true);
            // a twin's own round too: it goes on in the twin that takes this apart as well
            go(a, n, callee === undefined ? VAL : (S.get(callee)?.[i] ?? VAL));
          });
        }
        case "Prim":
          if (ops.pick(n)) return (go(n.args[0]!, n, VAL), go(n.args[1]!, n, w), go(n.args[2]!, n, w));
      }
      children(n).forEach((c) => go(c, n, VAL));
    };
    go(root, null, want);
    return { r, seen };
  };
  const eachJump = (n: Node, f: (j: Extract<Node, { $: "Jump" }>) => void): void => {
    if (n.$ === "Jump") f(n);
    children(n).forEach((c) => eachJump(c, f));
  };
  const thunksOf = (d: ProdDef): Set<Var> => new Set(d.params.filter((_, i) => d.lazy[i]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of defs) {
      if (multi(d)) continue;
      const cur = S.get(d.id)!;
      const cx: Ctx = { id: d.id, loop: d.loop, params: d.params, thunks: thunksOf(d), ret: VAL };
      d.params.forEach((p, i) => {
        if (!isProd(cur[i]!)) return;
        let r = useOf(d.body, p, cur[i]!, cx, retT.get(d.id)!, (why) => say(d.id, `declined: ${param(d, i)}: ${why}`));
        if (isProd(r) && d.lazy[i] && d.loop.length > 0)
          eachJump(d.body, (j) => {
            const a = j.args[i]!;
            if (a.$ === "Var" ? a.v === p || !cx.thunks.has(a.v) : ops.safe(a, cx.thunks, cx.id)) return;
            r = VAL;
            say(d.id, `declined: ${param(d, i)}: it may hold a thunk, and a Jump gives it what may be left unevaluated`);
          });
        if (!repEq(r, cur[i]!)) ((cur[i] = r), (changed = true));
      });
    }
  }

  // a parameter that is only read apart is given as deep as it is read: an end that hands it on reads it apart
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of defs) {
      if (multi(d) || !isProd(retT.get(d.id)!)) continue;
      let r: Rep = VAL;
      // what a Let binds is what its value is; what a Match on a product binds are the product's parts
      const ends = (n: Node, env: ReadonlyMap<Var, Rep>): void => {
        if (n.$ === "Let") return ends(n.body, new Map(env).set(n.v, given(n.val, env)));
        if (n.$ === "BindValues") return ends(n.body, env);
        if (n.$ === "Match") {
          const on = n.on.$ === "Var" ? env.get(n.on.v) : undefined;
          for (const { pat, body } of n.arms) {
            const inner = new Map(env);
            if (on && isProd(on)) {
              if (n.self) inner.set(n.self, on);
              if (pat.k === "ctor" && pat.ctor === ctorOf(on)) pat.fields.forEach((f, j) => inner.set(f, on.parts[pat.at?.[j] ?? j] ?? VAL));
            }
            ends(body, inner);
          }
          return;
        }
        if (ops.pick(n) && n.$ === "Prim") return (ends(n.args[1]!, env), ends(n.args[2]!, env));
        if (n.$ === "Jump" || n.$ === "Fail") return;
        r = join(r, given(n, env));
      };
      ends(d.body, new Map(d.params.map((p, i) => [p, S.get(d.id)![i]!])));
      r = meet(r, retT.get(d.id)!);
      if (!repEq(r, R.get(d.id) ?? VAL)) (R.set(d.id, r), (changed = true));
    }
  }


  if (process.env.BEND_EMIT_P_TABLES) for (const d of defs) say(d.id, `S ${JSON.stringify(S.get(d.id))} R ${JSON.stringify(R.get(d.id) ?? null)}`);
  // ---- twins, as calls ask for them ----
  const count = new Map<DefId, number>();
  const failed = new Set<DefId>();
  const values = (of: Ty[]): Ty => ({ k: "values", of });
  const give =
    (cx: Ctx) =>
    (n: Node, rep: Prod): Node | null => {
      if (n.$ === "Prim" && ops.pairPrim(n)) {
        const tys = rep.kind === "pair" && rep.parts.every((p) => p.k === "val") ? partTys(u, n.ty, rep) : null;
        return tys ? { ...n, ty: values(tys) } : null;
      }
      // a call under the bindings of its arguments' parts
      if (n.$ === "BindValues" || n.$ === "Let") {
        const body = give(cx)(n.body, rep);
        return body && { ...n, body, ty: body.ty };
      }
      if (n.$ !== "Call") return null;
      const tw = twins.get(n.def);
      const base = by.get(tw?.of ?? n.def);
      // a twin that gives these values already
      if (tw && repEq(tw.sig.ret, rep)) return n;
      if (!base || (tw && tw.sig.ret.k !== "val") || !repEq(meet(R.get(base.id) ?? VAL, rep), rep)) return null;
      const tys = leafTys(u, n.ty.k === "pair" || n.ty.k === "adt" ? n.ty : base.ret, rep);
      const id = tys && request(base.id, { params: tw?.sig.params ?? base.params.map(() => VAL), ret: rep });
      void cx;
      return id && tys ? { ...n, def: id, ty: values(tys) } : null;
    };
  const flatCx = (cx: Ctx): FlatCx => ({ u, give: give(cx), value: (v) => !cx.thunks.has(v), safe: (a) => ops.safe(a, cx.thunks, cx.id) });

  function request(g: DefId, sig: Sig): DefId | null {
    const id = twinId(g, sig);
    if (id === g || twins.has(id)) return id;
    const d = by.get(g);
    if (!d || multi(d) || failed.has(id)) return null;
    if ((count.get(g) ?? 0) >= VARIANTS) return (say(g, `declined: twin ${ops.fn(g, sig)}: ${VARIANTS} twins already made for this def`), null);
    const retTy = isProd(sig.ret) ? leafTys(u, d.ret, sig.ret) : null;
    if (isProd(sig.ret) && !retTy) return null;
    count.set(g, (count.get(g) ?? 0) + 1);
    const ty = retTy ? values(retTy) : d.ret;
    // in the table before its body is made: the body may call it
    const entry: TwinDef = { id, of: g, sig, params: [], from: [], lazy: [], ret: ty, body: { $: "Fail", ty } };
    twins.set(id, entry);
    let inner: Ctx | null = null;
    const ctxOf = (own: readonly Var[]): Ctx => (inner ??= { id: g, loop: d.loop, params: own, thunks: new Set(own.filter((_, i) => d.lazy[i] && !isProd(sig.params[i]!))), twin: sig.params, ret: isProd(sig.ret) ? sig.ret : VAL });
    const t = splitTwin(u, d, sig.params, d.lazy, { give: (n, rep) => give(inner!)(n, rep), safe: (a, th) => ops.safe(a, th, g), pick: ops.pick, sites: (body, own) => rewrite(body, ctxOf(own), ctxOf(own).ret) });
    let why = typeof t === "string" ? t : null;
    let body = typeof t === "string" ? entry.body : t.body;
    if (!why && isProd(sig.ret)) {
      const rep = sig.ret;
      const fcx = flatCx(inner!);
      body = mapTails(
        body,
        (x) => {
          if (x.$ === "Jump" || x.$ === "Fail") return { ...x, ty };
          // a choice gives one value: it is read apart whole, which a Jump in it does not allow
          let jumps = false;
          if (ops.pick(x)) eachJump(x, () => (jumps = true));
          if (jumps) return ((why ??= "an end of its body is a choice that holds a Jump"), x);
          const direct = x.$ === "Call" || x.$ === "Prim" ? fcx.give(x, rep) : null;
          if (direct) return direct;
          const f = flatArgs(fcx, [x], [rep], [false], () => "an end of the body");
          if (typeof f === "string") return ((why ??= f), x);
          return f.wrap({ $: "Values", vals: f.args, ty });
        },
        // each end of a choice gives the values, when none goes round
        (x) => {
          let jumps = false;
          if (ops.pick(x)) eachJump(x, () => (jumps = true));
          return ops.pick(x) && !jumps;
        },
        ty,
      );
    }
    if (why || typeof t === "string") {
      twins.delete(id);
      failed.add(id);
      count.set(g, count.get(g)! - 1);
      say(g, `declined: twin ${ops.fn(g, sig)}: ${why}`);
      return null;
    }
    Object.assign(entry, { params: t.params, from: t.of, lazy: t.of.map((i) => d.lazy[i] === true && !isProd(sig.params[i]!)), body });
    return id;
  }

  // a call whose arguments are products being made, of a def that reads those parameters apart: a call of the twin
  const callSite = (x: Extract<Node, { $: "Call" | "Jump" }>, g: ProdDef, cx: Ctx): Node | null => {
    const Sg = S.get(g.id)!;
    const reps = x.args.map((a, i): Rep => {
      const w = meet(Sg[i]!, given(a));
      return isProd(w) && (!g.lazy[i] || ops.safe(a, cx.thunks, cx.id)) ? w : VAL;
    });
    if (!reps.some(isProd)) return null;
    // from a twin's own round: only to a twin that takes apart all this one does, and more, and gives its result the same way
    const own = x.$ === "Jump" ? cx.twin : undefined;
    if (own && !(own.every((r, i) => !isProd(r) || repEq(meet(reps[i]!, r), r)) && own.some((r, i) => !repEq(reps[i]!, r)))) return null;
    const id = request(g.id, { params: reps, ret: own ? cx.ret : VAL });
    const f = id ? flatArgs(flatCx(cx), x.args, reps, g.lazy, (i) => `argument ${i + 1}`) : null;
    if (!id || !f || typeof f === "string") return null;
    return f.wrap({ $: "Call", def: id, args: f.args, ty: own ? twins.get(id)!.ret : x.ty });
  };

  // w: how deep what n ends in is taken apart
  function rewrite(n: Node, cx: Ctx, w: Rep): Node {
    if (n.$ === "Let") {
      const val = rewrite(n.val, cx, VAL);
      // a product being made, bound, and only read apart: its parts are bound
      const G = given(val);
      const W = isProd(G) ? useOf(n.body, n.v, G, cx, w) : VAL;
      const tys = isProd(W) ? leafTys(u, n.v.ty, W) : null;
      const vals = isProd(W) && tys ? give(cx)(val, W) : null;
      if (vals && tys) {
        const vars: Var[] = [];
        const made = makeOf(u, n.v.ty, W, (path, ty) => {
          const v = fresh(u, n.v.hint + path, ty);
          vars.push(v);
          return ref(v);
        })!;
        const body = rewrite(normal(u, [...cx.thunks], subst(n.body, new Map([[n.v, made]]))), cx, w);
        // what is bound around the call that gives the values is bound around this: the call stands where a loop can see it
        const around = (val: Node): Node => (val.$ === "BindValues" || val.$ === "Let" ? { ...val, body: around(val.body), ty: body.ty } : { $: "BindValues", vars, val, body, ty: body.ty });
        return around(vals);
      }
      // a product made here, bound, and only read apart: its parts stand where it is read
      if (isProd(W) && tys && val.$ === "Make") {
        const f = flatArgs(flatCx(cx), [val], [W], [false], () => "a bound product");
        if (typeof f !== "string") {
          const lets: { v: Var; val: Node }[] = [];
          let at = 0;
          const made = makeOf(u, n.v.ty, W, (path, ty) => {
            const a = f.args[at++]!;
            // a parameter that may hold a thunk is read where the product was made: bound there, its value stands in the product
            if (a.$ === "Lit" || (a.$ === "Var" && !cx.thunks.has(a.v))) return a;
            const v = fresh(u, n.v.hint + path, ty);
            lets.push({ v, val: a });
            return ref(v);
          });
          if (made && at === f.args.length) {
            let body = rewrite(normal(u, [...cx.thunks], subst(n.body, new Map([[n.v, made]]))), cx, w);
            for (const l of lets.reverse()) body = { $: "Let", v: l.v, val: l.val, body, ty: body.ty };
            return f.wrap(body);
          }
        }
      }
      const body = rewrite(n.body, cx, w);
      return val === n.val && body === n.body ? n : { ...n, val, body };
    }
    const kids = children(n);
    const tail = n.$ === "BindValues" ? [1] : n.$ === "Match" ? kids.map((_, i) => i).slice(1) : ops.pick(n) ? [1, 2] : [];
    const next = kids.map((c, i) => rewrite(c, cx, tail.includes(i) ? w : VAL));
    const x = next.every((c, i) => c === kids[i]) ? n : withChildren(n, next);
    if (x.$ === "Call" && !twins.has(x.def)) {
      const g = by.get(x.def);
      return (g && !multi(g) && callSite(x, g, cx)) || x;
    }
    // a loop goes on in its twin from the round that makes the product
    // a twin's round that makes one more: in the twin that takes that apart too
    if (x.$ === "Jump" && cx.loop.length === 1) return callSite(x, by.get(cx.id)!, cx) ?? x;
    return x;
  }

  const bodies = new Map<DefId, Node>();
  for (const d of defs) bodies.set(d.id, rewrite(d.body, { id: d.id, loop: d.loop, params: d.params, thunks: thunksOf(d), ret: VAL }, VAL));
  // the twins some body calls
  const live = new Map<DefId, TwinDef>();
  const reach = (n: Node): void => {
    if (n.$ === "Call" && twins.has(n.def) && !live.has(n.def)) {
      live.set(n.def, twins.get(n.def)!);
      reach(twins.get(n.def)!.body);
    }
    children(n).forEach(reach);
  };
  for (const b of bodies.values()) reach(b);
  // what was applied, and what could have been and no call asked for
  const notes: Products["notes"] = [];
  const list = (xs: string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  for (const d of defs) {
    const mine = [...live.values()].filter((t) => t.of === d.id);
    for (const t of mine) {
      const apart = d.params.flatMap((p, i) => (isProd(t.sig.params[i]!) ? [ops.local(p)] : []));
      const what = [...(apart.length > 0 ? [`takes ${list(apart)} apart`] : []), ...(isProd(t.sig.ret) ? ["returns the result as values"] : [])];
      notes.push({ def: d.id, text: `applied, twin ${ops.fn(d.id, t.sig)} ${what.join(" and ")}` });
    }
    for (const text of said.get(d.id) ?? []) notes.push({ def: d.id, text });
    if (multi(d)) continue;
    d.params.forEach((_, i) => {
      if (isProd(S.get(d.id)![i]!) && !mine.some((t) => isProd(t.sig.params[i]!))) notes.push({ def: d.id, text: `declined: ${param(d, i)}: no call gives it a product made at the call` });
    });
    if (!isProd(retT.get(d.id)!) || mine.some((t) => isProd(t.sig.ret))) continue;
    notes.push({ def: d.id, text: isProd(R.get(d.id) ?? VAL) ? "declined: the result: no call takes it apart where it is made" : "declined: the result: no end of the body makes a product" });
  }
  return { bodies, twins: live, notes };
}
