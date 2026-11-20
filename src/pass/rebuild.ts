// ---- Rebuild ----
// `Bytes{+l, buf} = x` then `f(Bytes{l, buf}, …)` reads a record's fields and makes a record
// of the same constructor from them, in order: a copy of x. This pass replaces such a Make by
// the variable the Match took apart, when each argument is a variable that names field i of
// that one variable, in the arm of that constructor. A variable is bound once and holds one
// value, so the fact holds wherever the names are in scope: in a later arm, in a function value.
// The arguments are replaced first, so a record in a record, both made again, is the outer one.
//
// A Data record is never written into, so the copy and x are one value wherever they are used.
// A record that is not Data may be written into by whoever holds it (the Cell Reuse Pass, which
// runs later), and Bend lets a def make it from copyable fields as often as it likes: two makes
// are two records, and one written into must not show in the other. So x stands for at most one
// make on any path through the def, and for none in a function value, which may run again. A
// make that x stands for with a record inside that another variable stood for counts for both.
// With one make, an `is Type` x has no other holder: the Match was its one use. A type whose kind
// does not show (it follows a type parameter) is held to the same limit, though at a Data instance
// its x may be read again: that is safe while the Cell Reuse Pass writes only into types that are
// `is Type` and have no parameter (reuseTypes), and a pass that writes into more must keep it so.
//
// A Match on a field, of a type with one constructor, whose arm reads no field it binds is its
// arm: the field is a value, and nothing reads its fields out.
// Not a native type (List, String, a word, a runtime struct), nor a constructor without fields.
import { children, readsVar, subst, withChildren } from "../ir/node.ts";
import type { CtorId, Node, Unit, Var } from "../ir/node.ts";
import type { ValuePass } from "./values.ts";

// The variable names field `at` of `of`, which is a `ctor` where the variable is in scope.
type Fact = { of: Var; ctor: CtorId; at: number };
type VarNode = Extract<Node, { $: "Var" }>;

const map = (x: Node, f: (y: Node) => Node): Node => {
  const kids = children(x);
  const next = kids.map((k) => map(k, f));
  return f(next.every((c, i) => c === kids[i]) ? x : withChildren(x, next));
};

export const rebuild: ValuePass = (cx, _d, body) => {
  // the matched variables that may stand for no make, and why
  const refused = new Map<Var, string>();
  for (;;) {
    const r = attempt(cx.u, cx.name, body, refused);
    // how often a path gives the variable's record out
    const most = (x: Node, v: Var): number => {
      if (r.given.get(x)?.has(v)) return 1;
      const ks = children(x).map((k) => most(k, v));
      if (x.$ === "Lam") return ks[0]! > 0 ? Infinity : 0;
      if (x.$ === "Match") return ks[0]! + Math.max(0, ...ks.slice(1));
      return ks.reduce((a, b) => a + b, 0);
    };
    let again = false;
    for (const v of new Set([...r.given.values()].flatMap((s) => [...s]))) {
      const n = most(r.out, v);
      if (n <= 1) continue;
      again = true;
      refused.set(v, n === Infinity ? "it is made in a function value, which may run more than once, and a record that is not Data may be written into" : "a path of the def makes it more than once, and a record that is not Data may be written into");
    }
    if (again) continue;
    r.said.forEach(cx.say);
    return r.applied === 0 ? r.out : tidy(cx.u, r.out, r.facts);
  }
};

function attempt(u: Unit, name: (v: Var) => string, body: Node, refused: ReadonlyMap<Var, string>) {
  const facts = new Map<Var, Fact>();
  // each variable put in place of a make of a record that is not Data: the matched variables whose records it gives out
  const given = new Map<Node, Set<Var>>();
  const said: string[] = [];
  let applied = 0;
  // A variable as the report names it: a field the source gave no name (a pattern inside a pattern) is that field of its record.
  const stands = new Map<Var, Var>(); // the matched value under its own name, and the variable matched
  // the record a matched value is: the variable matched, whichever Match on it gave the value its name
  const record = (v: Var): Var => {
    for (let w = stands.get(v); w; w = stands.get(v)) v = w;
    return v;
  };
  const shown = (v0: Var): string => {
    const v = stands.get(v0) ?? v0;
    const f = v.hint === "" ? facts.get(v) : undefined;
    return f ? `field ${u.ctors.get(f.ctor)?.fields[f.at]?.name ?? f.at + 1} of ${shown(f.of)}` : name(v);
  };
  const go = (x: Node): Node => {
    if (x.$ === "Match" && x.on.$ === "Var") {
      const of = x.on.v;
      // the record a make of the fields is: the matched value under its own name, a value at hand
      if (x.self) stands.set(x.self, x.on.v);
      const f0 = facts.get(x.on.v);
      if (x.self && f0) facts.set(x.self, f0);
      for (const { pat } of x.arms) if (pat.k === "ctor") pat.fields.forEach((f, j) => facts.set(f, { of: x.self ?? of, ctor: pat.ctor, at: pat.at?.[j] ?? j }));
    }
    if (x.$ === "Let" && x.val.$ === "Var") {
      // another name for a field
      const f = facts.get(x.val.v);
      if (f) facts.set(x.v, f);
    }
    const kids = children(x);
    const next = kids.map(go);
    const y = next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
    if (y.$ !== "Make") return y;
    const c = u.ctors.get(y.ctor);
    if (!c || c.rep !== "struct" || c.fields.length === 0 || y.args.length !== c.fields.length) return y;
    const fs = y.args.map((a) => (a.$ === "Var" ? facts.get(a.v) : undefined));
    // a make from the fields of another constructor's record is no candidate: the pass could never hand that record back
    if (!fs.every((f): f is Fact => f !== undefined && f.ctor === y.ctor)) return y;
    const site = `the ${y.ctor.slice(Math.max(y.ctor.lastIndexOf("/"), y.ctor.lastIndexOf(":")) + 1)} made from ${y.args.map((a) => shown((a as VarNode).v)).join(", ")}`;
    const ofs = [...new Set(fs.map((f) => f.of))];
    const of = ofs[0]!;
    if (fs.some((f, i) => f.at !== i)) said.push(`declined: ${site}: its fields are not in the order they were read in`);
    else if (ofs.length > 1) said.push(`declined: ${site}: its fields are read from more than one record: ${ofs.map(shown).join(", ")}`);
    else if (refused.has(record(of))) said.push(`declined: ${site}: ${refused.get(record(of))}`);
    else {
      applied++;
      said.push(`applied, ${site} is ${shown(of)} itself`);
      const out: Node = { $: "Var", v: of, ty: of.ty, ...(y.data ? { data: true as const } : {}) };
      // its own record where that is not Data, and the records inside it that other variables stood for
      const gives = new Set(y.args.flatMap((a) => [...(given.get(a) ?? [])]));
      if (u.types.get(c.type)?.kind !== "data") gives.add(record(of));
      if (gives.size > 0) given.set(out, gives);
      return out;
    }
    return y;
  };
  const out = go(body);
  return { out, said, applied, given, facts };
}

// The matches nothing reads the fields of once the makes are gone, until nothing changes.
function tidy(u: Unit, body: Node, facts: ReadonlyMap<Var, Fact>): Node {
  for (;;) {
    let changed = false;
    const out = map(body, (m) => {
      // A Match on a field (a value, so nothing is left unevaluated) of a type with one constructor.
      if (m.$ !== "Match" || m.on.$ !== "Var" || !facts.has(m.on.v) || m.arms.length !== 1) return m;
      const { pat, body: arm } = m.arms[0]!;
      if (pat.k !== "ctor" || u.types.get(u.ctors.get(pat.ctor)?.type ?? "")?.ctors.length !== 1) return m;
      if (pat.fields.some((f) => readsVar(arm, f))) return m;
      changed = true;
      // the matched value under its own name is the field: a value
      return m.self && readsVar(arm, m.self) ? subst(arm, new Map([[m.self, m.on]])) : arm;
    });
    if (!changed) return out;
    body = out;
  }
}
