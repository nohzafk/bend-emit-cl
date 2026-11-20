import { ctorName, externFn, isExtern, js_tag, name_id } from "../codegen/naming.ts";
import { show } from "../codegen/print.ts";
import { C } from "../context.ts";
import type { Name } from "../emit-cl.ts";
import { children, clone, fresh, reads, ref, uses, withChildren } from "../ir/node.ts";
import type { Node, Of, Var } from "../ir/node.ts";
import type { Ty } from "../ir/types.ts";
import { tld_of } from "../frontend/terms.ts";
import { headOf, headTwin, unitCheck } from "../lower/heads.ts";
import { P } from "../lower/to-values.ts";
import { report, reportDefSyms, reportParam, reportRef } from "../report.ts";

// The caller gives up a linear record. A consumer reads its fields before
// returning, never in a delayed computation. It can fill the record once it
// evaluates the arguments of the replacement, or hand it to a maker's twin.
type ReuseType = { ctor: string; sym: string; bend: string };

// The record types the pass fills in, and, when it is off for the unit, why (the types
// are then found only for the report).
function reuseTypes(defs: Name[]): { types: Map<string, ReuseType>; off: string | null } {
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
  for (const t of C.UNIT.types.values()) {
    if (t.params !== 0 || t.ctors.length !== 1 || t.kind !== "type") continue;
    const c = C.UNIT.ctors.get(t.ctors[0]!);
    if (!c || c.rep !== "struct" || isExtern(c.id, "ctor") || c.fields.length === 0) continue;
    out.set(t.id, { ctor: c.id, sym: ctorName(c.id), bend: js_tag(t.id) });
  }
  return { types: out, off };
}

function mapEnds(n: Node, end: (n: Node) => Node): Node {
  switch (n.$) {
    case "Let":
    case "BindValues":
      return { ...n, body: mapEnds(n.body, end) };
    case "Match":
      return { ...n, arms: n.arms.map((a) => ({ ...a, body: mapEnds(a.body, end) })) };
    case "Prim":
      if (n.op === P.if) return { ...n, args: [n.args[0]!, mapEnds(n.args[1]!, end), mapEnds(n.args[2]!, end)] };
      if (n.op === P.the) return { ...n, args: [n.args[0]!, mapEnds(n.args[1]!, end)] };
  }
  return end(n);
}

function some(n: Node, test: (n: Node) => boolean): boolean {
  return test(n) || children(n).some((c) => some(c, test));
}

function useAt(n: Node | null): string {
  switch (n?.$) {
    case "Call": {
      const ext = externFn(n.def);
      return ext ? "in the Lisp form " + ext.sym : "passed to " + reportRef(name_id("$", n.def));
    }
    case "Make": return C.UNIT.ctors.get(n.ctor)?.rep === "native" && js_tag(n.ctor) === "Tuple" ? "put into a pair" : "stored in a record";
    case "Values": return "in the Lisp form values";
    case "Lam": return "inside a closure";
    case "Thunk": return "inside a thunk";
    case "Apply": return "passed to a closure";
    case "BindValues": return "in the Lisp form multiple-value-bind";
    case "Match": return "in the Lisp form cond";
    case "Fill": return "in the Lisp form setf";
    case "Loop": return "in the Lisp form cl:prog";
    case "Jump": return "in the Lisp form go";
    case "Prim": return "in the Lisp form " + n.op.replace(/^:/, "");
    default: return "used whole";
  }
}

function fieldOf(n: Node, p: Var, ctor: string): n is Of<"Field"> {
  return n.$ === "Field" && n.ctor === ctor && n.of.$ === "Var" && n.of.v === p;
}

const noField = "no read of one of its fields";
const noEnd = (bend: string): string => "no end of the body makes a " + bend + " or calls a def that returns one it makes";

// Walk occurrences in evaluation order. Only plain field reads that run before
// an end and plain references returned as ends are allowed.
function inspect(body: Node, p: Var, ctor: string): { why: string | null; known: Map<Var, Of<"Field">> } {
  const known = new Map<Var, Of<"Field">>();
  let hasField = false;
  let stray: string | null = null;
  const walk = (n: Node, parent: Node | null, tail: boolean, delayed: Node | null): void => {
    if (fieldOf(n, p, ctor)) {
      hasField = true;
      if (delayed) stray ??= useAt(delayed);
      return;
    }
    if (n.$ === "Let" && fieldOf(n.val, p, ctor) && !delayed) known.set(n.v, n.val);
    if (reads(n) === p) {
      if (n.$ === "Force" || n.$ === "Pass") stray ??= "in the Lisp form " + (n.$ === "Force" ? "bforce" : "bpass");
      else if (!tail || delayed) stray ??= useAt(delayed ?? parent);
      return;
    }
    const isEnd = (i: number): boolean => {
      if (!tail) return false;
      switch (n.$) {
        case "Let":
        case "BindValues": return i === 1;
        case "Match": return i > 0;
        case "Prim": return (n.op === P.if && i > 0) || (n.op === P.the && i === 1);
        default: return false;
      }
    };
    const late = n.$ === "Thunk" || n.$ === "Lam" ? n : delayed;
    children(n).forEach((c, i) => {
      // A record match also takes the cell apart. It is not itself a field read.
      if (!late && n.$ === "Match" && i === 0 && c.$ === "Var" && c.v === p) return;
      walk(c, n, isEnd(i), late);
    });
  };
  walk(body, null, true, null);
  return { known, why: stray ? "it is used other than by reading its fields or being returned whole: it is " + stray : hasField ? null : noField };
}

function isMake(n: Node, ctor: string): n is Of<"Make"> {
  return n.$ === "Make" && n.ctor === ctor;
}

function reuseEnds(body: Node, ctor: string, p: Var, known: ReadonlyMap<Var, Of<"Field">>, twin: (id: Name) => Name | undefined): Node | null {
  let changed = false;
  const out = mapEnds(body, (n) => {
    if (isMake(n, ctor)) {
      changed = true;
      const fields = n.args.map((a, i) => {
        const field = a.$ === "Var" ? known.get(a.v) : undefined;
        return field?.index === i ? field : null;
      });
      // A skipped operand denotes the existing field, not the old binding.
      return { $: "Fill", into: ref(p), ctor, ty: n.ty, args: n.args.map((a, i) => fields[i] ?? a), same: fields.map(Boolean) };
    }
    if (n.$ === "Call") {
      const def = twin(n.def);
      if (def !== undefined) {
        changed = true;
        return { ...n, def, args: [ref(p), ...n.args] };
      }
    }
    return n;
  });
  return changed ? out : null;
}

function dropFields(n: Node, known: ReadonlyMap<Var, Of<"Field">>): Node {
  if (n.$ === "Let") {
    const body = dropFields(n.body, known);
    if (known.has(n.v) && uses(body, n.v) === 0) {
      return body.$ === "Let" && !n.more && body.more ? { ...body, more: undefined } : body;
    }
    return { ...n, val: dropFields(n.val, known), body };
  }
  return withChildren(n, children(n).map((c) => dropFields(c, known)));
}

/** Rewrite one consumer, or give the reason this record cannot be reused. */
export function reuseBody(body: Node, p: Var, ctor: string, bend: string, twin: (id: Name) => Name | undefined): { body: Node } | { why: string } {
  if (body.$ === "Loop") return { why: noEnd(bend) };
  const { known, why } = inspect(body, p, ctor);
  if (why !== null) return { why };
  const out = reuseEnds(body, ctor, p, known, twin);
  return out ? { body: dropFields(out, known) } : { why: noEnd(bend) };
}

function twinText(text: string, fn: string, record: string, old: Node, body: Node): string {
  const at = text.indexOf("(defun " + fn + " (");
  const name = fn + "$r";
  let head = "";
  for (const line of text.slice(0, at).split("\n")) {
    if (line.startsWith("(declaim (ftype (function (") && line.endsWith(" " + fn + "))")) {
      head += line.replace("(function (", "(function (" + record + " ").slice(0, -fn.length - 2) + name + "))\n";
    }
    if (line === "(declaim (inline " + fn + "))") head += "(declaim (inline " + name + "))\n";
  }
  const start = "(defun " + fn + " (";
  const rest = text.slice(at + start.length);
  return head + "(defun " + name + " ($cell" + (rest.startsWith(")") ? "" : " ") + replaceBody(rest, name, old, body);
}

function replaceBody(text: string, fn: string, old: Node, body: Node): string {
  const before = show(old);
  const at = text.lastIndexOf(before);
  if (at < 0) throw new Error("bend-emit-cl: " + fn + ": its body is not in its text as the printer writes it");
  return text.slice(0, at) + show(body) + text.slice(at + before.length);
}

/** The def texts with linear record results written into their input cells. */
export function reuseCells(defTexts: string[], keys: Name[], reachable: Name[] = keys): string[] {
  C.REUSE_REPORT = [];
  C.REUSED = new Set();
  const { types, off } = reuseTypes(reachable);
  if (types.size === 0) { unitCheck(); return defTexts; }
  const out = defTexts.slice();
  const typeOf = (t: Ty): ReuseType | undefined => t.k === "adt" ? types.get(t.id) : undefined;
  const defs = keys.map((key, at) => {
    const d = headOf(key);
    return { d, at, fn: name_id("$", key), body: d.body, ret: typeOf(d.ret) };
  });
  const byId = new Map(defs.map((f) => [f.d.id, f]));
  const makers = new Set<Name>();
  if (!off) for (let changed = true; changed;) {
    changed = false;
    for (const { d, body, ret } of defs) {
      if (!ret || !body || body.$ === "Loop" || makers.has(d.id)) continue;
      mapEnds(body, (n) => {
        if (isMake(n, ret.ctor) || (n.$ === "Call" && byId.get(n.def)?.ret === ret && makers.has(n.def))) {
          makers.add(d.id);
          changed = true;
        }
        return n;
      });
    }
  }
  const syms = C.REPORTING ? reportDefSyms() : new Map();
  const twins = new Map<Name, Name>();
  const extra = new Map<number, string>();
  const request = (forType: ReuseType, handed?: Set<string>) => (id: Name): Name | undefined => {
    const f = byId.get(id);
    if (f?.ret !== forType || !makers.has(id)) return undefined;
    const name = f.fn + "$r";
    handed?.add(name);
    if (!twins.has(id)) {
      twins.set(id, id + "$r");
      C.FL.ids.set("$" + id + "$r", name);
      C.FL.taken.add(name);
    }
    return twins.get(id)!;
  };
  for (const { d, at, fn, body, ret } of defs) {
    if (!body || body.$ === "Loop") continue;
    const builds = C.REPORTING && ret && some(body, (n) => isMake(n, ret.ctor) || (n.$ === "Call" && byId.get(n.def)?.ret === ret));
    let filled: number | null = null;
    d.params.forEach(({ v }, i) => {
      const t = typeOf(v.ty);
      if (!t) return;
      const candidate = builds && ret === t && some(body, (n) => n.$ === "Field" && n.ctor === t.ctor && reads(n.of) === v);
      const pname = (j: number): string => reportParam(syms, fn, j, d.params[j]!.v.hint);
      const no = (why: string): void => { if (candidate) report("reuse", fn, "declined: parameter " + pname(i) + ": " + why); };
      if (off) return no(off);
      if (makers.size === 0) return no("no def of this core that is not a loop returns a " + t.bend + " it makes");
      if (filled !== null) return no("the def already fills in " + pname(filled));
      const handed = new Set<string>();
      const result = reuseBody(body, v, t.ctor, t.bend, request(t, handed));
      if ("why" in result) return no(result.why);
      out[at] = replaceBody(out[at]!, fn, body, result.body);
      d.body = result.body;
      C.REUSED.add(t.sym);
      C.REUSE_REPORT.push(fn + " " + v.hint);
      if (candidate) report("reuse", fn, "applied, fills in " + pname(i) + (handed.size ? ", handing it to " + [...handed].join(", ") : ""));
      filled = i;
    });
  }
  // A twin starts from the original maker, even when that maker fills its own parameter.
  // Requests made while writing twins extend this same map's iteration.
  for (const [id, twin] of twins) {
    const f = byId.get(id)!;
    const t = f.ret!;
    const cell = fresh(C.UNIT, "$cell", f.d.ret);
    const params = f.d.params.map((p) => ({ ...p, v: fresh(C.UNIT, p.v.hint, p.v.ty) }));
    const ren = new Map(f.d.params.map((p, i) => [p.v, params[i]!.v]));
    const body = reuseEnds(clone(C.UNIT, f.body!, ren), t.ctor, cell, new Map(), request(t))!;
    headTwin({ id: twin, module: f.d.module, params: [{ v: cell, mode: "strict" }, ...params], ret: f.d.ret, body, loop: [], inline: f.d.inline, open: false, origin: { ...f.d.origin, variant: (f.d.origin.variant ?? "") + "$r" } }, f.fn + "$r");
    extra.set(f.at, twinText(defTexts[f.at]!, f.fn, t.sym, f.body!, body));
    C.REUSED.add(t.sym);
    C.REUSE_REPORT.push(f.fn + "$r");
  }
  unitCheck();
  return out.flatMap((text, i) => extra.has(i) ? [text, extra.get(i)!] : [text]);
}
