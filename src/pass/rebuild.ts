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
// A field's name that only the replaced Makes read is read no more (its Let's role says so), and
// a Match on a field, of a type with one constructor, whose arm reads nothing it binds is its
// arm: nothing reads the fields out.
// Not a native type (List, String, a word, a runtime struct), nor a constructor without fields.
import { children, uses, withChildren } from "../ir/node.ts";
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
  const stands = new Map<Var, Var>(); // the variable a Match is on, and the one it names
  const unnamed = new Set<Var>(); // the fields as the patterns bind them: the source's name for one is a Let's
  // each variable put in place of a make of a record that is not Data: the matched variables whose records it gives out
  const given = new Map<Node, Set<Var>>();
  const said: string[] = [];
  let applied = 0;
  // A variable as the report names it: a matched value is the variable matched, and a field the source gave no name
  // (a pattern inside a pattern) is that field of its record.
  const shown = (v: Var): string => {
    const w = stands.get(v) ?? v;
    if (!unnamed.has(w)) return name(w);
    const f = facts.get(w)!;
    return `field ${u.ctors.get(f.ctor)?.fields[f.at]?.name ?? f.at + 1} of ${shown(f.of)}`;
  };
  const go = (x: Node): Node => {
    if (x.$ === "Match" && x.on.$ === "Var") {
      const of = x.on.v;
      for (const { pat } of x.arms) if (pat.k === "ctor") pat.fields.forEach((f, j) => (unnamed.add(f), facts.set(f, { of, ctor: pat.ctor, at: pat.at?.[j] ?? j })));
    }
    if (x.$ === "Let" && x.val.$ === "Var") {
      // another name for a field; the name of a matched value
      const f = facts.get(x.val.v);
      if (f) facts.set(x.v, f);
      if (x.role === "matched") stands.set(x.v, x.val.v);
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
    else if (refused.has(of)) said.push(`declined: ${site}: ${refused.get(of)}`);
    else {
      applied++;
      said.push(`applied, ${site} is ${shown(of)} itself`);
      const out: Node = { $: "Var", v: of, ty: of.ty, ...(y.data ? { data: true as const } : {}) };
      // its own record where that is not Data, and the records inside it that other variables stood for
      const gives = new Set(y.args.flatMap((a) => [...(given.get(a) ?? [])]));
      if (u.types.get(c.type)?.kind !== "data") gives.add(of);
      if (gives.size > 0) given.set(out, gives);
      return out;
    }
    return y;
  };
  const out = go(body);
  return { out, said, applied, given, facts };
}

// What nothing reads once the makes are gone, until nothing changes.
function tidy(u: Unit, body: Node, facts: ReadonlyMap<Var, Fact>): Node {
  for (;;) {
    // a name the arm does not read still names its field: that is no read of the field
    const read = new Set<Var>();
    const reads = (x: Node): void => {
      if (x.$ === "Var") read.add(x.v);
      if (x.$ === "Let" && x.role === "field-unread") reads(x.body);
      else children(x).forEach(reads);
    };
    reads(body);
    let changed = false;
    const out = map(body, (y) => {
      if (y.$ !== "Let") return y;
      if (y.role === "field" && !read.has(y.v)) {
        changed = true;
        return { ...y, role: "field-unread" };
      }
      // A Match on a field (a value, so nothing is left unevaluated) of a type with one constructor: its arm, when
      // the arm reads neither the matched value nor a field. The names the arm gave the fields go with it.
      const m = y.body;
      if (y.role !== "matched" || y.val.$ !== "Var" || !facts.has(y.val.v) || m.$ !== "Match" || m.on.$ !== "Var" || m.on.v !== y.v || m.arms.length !== 1) return y;
      const { pat, body: arm } = m.arms[0]!;
      if (pat.k !== "ctor" || u.types.get(u.ctors.get(pat.ctor)?.type ?? "")?.ctors.length !== 1) return y;
      if (uses(arm, y.v) > 0 || pat.fields.some((f) => read.has(f))) return y;
      changed = true;
      const mine = new Set(pat.fields);
      return map(arm, (z) => (z.$ === "Let" && z.role === "field-unread" && z.val.$ === "Var" && mine.has(z.val.v) ? z.body : z));
    });
    if (!changed) return out;
    body = out;
  }
}
