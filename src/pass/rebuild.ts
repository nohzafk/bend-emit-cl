// ---- Rebuild ----
// `Bytes{+l, buf} = x` then `f(Bytes{l, buf}, …)` reads a record's fields and makes a record
// of the same constructor from them, in order: a copy of x. This pass replaces such a Make by
// the variable the Match took apart, when each argument is a variable that names field i of
// that one variable, in the arm of that constructor. A variable is bound once and holds one
// value, so the fact holds wherever the names are in scope: in a later arm, in a function value.
// The value is the same either way: a Data record is never written into, and a Type record has
// no other holder (a callee could fill it in only if it were passed on after being taken apart,
// a second use Bend does not allow a Type value, and that dup_check refuses in an @unsafe def).
// So the pass runs before any that writes into a record. A field's name that only the replaced
// Makes read is read no more (its Let's role says so), so nothing reads the field out.
// Not a native type (List, String, a word, a runtime struct), nor a constructor without fields.
import { children, withChildren } from "../ir/node.ts";
import type { CtorId, Node, Var } from "../ir/node.ts";
import type { ValuePass } from "./values.ts";

// The variable names field `at` of `of`, which is a `ctor` where the variable is in scope.
type Fact = { of: Var; ctor: CtorId; at: number };

export const rebuild: ValuePass = (cx, _d, body) => {
  const facts = new Map<Var, Fact>();
  const stands = new Map<Var, Var>(); // the variable a Match is on, and the one it names
  const unnamed = new Set<Var>(); // the fields as the patterns bind them: the source's name for one is a Let's
  let applied = 0;
  // A variable as the report names it: a matched value is the variable matched, and a field the source gave no name
  // (a pattern inside a pattern) is that field of its record.
  const shown = (v: Var): string => {
    const w = stands.get(v) ?? v;
    if (!unnamed.has(w)) return cx.name(w);
    const f = facts.get(w)!;
    return `field ${cx.u.ctors.get(f.ctor)?.fields[f.at]?.name ?? f.at + 1} of ${shown(f.of)}`;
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
    const c = cx.u.ctors.get(y.ctor);
    if (!c || c.rep !== "struct" || c.fields.length === 0 || y.args.length !== c.fields.length) return y;
    const fs = y.args.map((a) => (a.$ === "Var" ? facts.get(a.v) : undefined));
    // a make from the fields of another constructor's record is no candidate: the pass could never hand that record back
    if (!fs.every((f): f is Fact => f !== undefined && f.ctor === y.ctor)) return y;
    const site = `the ${y.ctor.slice(Math.max(y.ctor.lastIndexOf("/"), y.ctor.lastIndexOf(":")) + 1)} made from ${y.args.map((a) => shown((a as Extract<Node, { $: "Var" }>).v)).join(", ")}`;
    const ofs = [...new Set(fs.map((f) => f.of))];
    if (fs.some((f, i) => f.at !== i)) cx.say(`declined: ${site}: its fields are not in the order they were read in`);
    else if (ofs.length > 1) cx.say(`declined: ${site}: its fields are read from more than one record: ${ofs.map(shown).join(", ")}`);
    else {
      applied++;
      cx.say(`applied, ${site} is ${shown(ofs[0]!)} itself`);
      return { $: "Var", v: ofs[0]!, ty: ofs[0]!.ty, ...(y.data ? { data: true as const } : {}) };
    }
    return y;
  };
  const out = go(body);
  if (applied === 0) return out;
  // a field's name that nothing reads now
  const read = new Set<Var>();
  const reads = (x: Node): void => {
    if (x.$ === "Var") read.add(x.v);
    children(x).forEach(reads);
  };
  reads(out);
  const unread = (x: Node): Node => {
    const kids = children(x);
    const next = kids.map(unread);
    const y = next.every((c, i) => c === kids[i]) ? x : withChildren(x, next);
    return y.$ === "Let" && y.role === "field" && !read.has(y.v) ? { ...y, role: "field-unread" } : y;
  };
  return unread(out);
};
