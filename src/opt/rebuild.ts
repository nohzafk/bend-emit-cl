import { C } from "../context.ts";
import { clSlotSym, ctorName, isBuiltinCtr } from "../codegen/naming.ts";
import { ctr_live } from "../frontend/terms.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "../lower/intrinsics.ts";
import { report, reportLocal } from "../report.ts";
import { sx_flat, sx_has, sx_show } from "./frames.ts";
import { PAIR_BINDERS, readBackWhy, sx_bound } from "./pairs.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- Rebuild Pass ----
// `Bytes{+l, buf} = x` then `f(Bytes{l, buf}, …)` reads a record's fields and
// makes a record of the same constructor from them, in order: a copy of x.
// This pass replaces such a (make-X a1 .. an) by v, where each ai is a variable
// a let, let* or cl:prog bound to (X-fi v), X's own reader of its slot i, with
// one v for all. The struct reader proves v an X wherever the read ran: under
// (safety 1) a reader checks its argument's type, and cl_match emits one only
// in the arm whose test is (X-p v), or the sole arm of a one-constructor type.
// The fact ai = (X-fi v) holds where the make is when, between the two:
//   - ai and v are still the variables the binding saw: a binding of either
//     name in between hides it (a let, let*, multiple-value-bind, lambda,
//     cl:prog; any other binding form hides every fact), and no form of the
//     def sets either one (setq, psetq, setf, multiple-value-setq, push, …);
//   - v's slots hold what was read: no form of the def writes into a place
//     that names v. Of the other passes only reuseCl writes slots, into a
//     Type-kinded record a function holds the only reference to, and it runs
//     after this one. A callee could fill v in only if v were passed on after
//     being taken apart, a second use Bend does not allow a Type value, and
//     that dup_check refuses in an @unsafe def, in every package.
// The value is the same either way: a Data record is never written into, and
// a Type record has no other holder. A reader whose variable only the makes
// read goes with its binding, so a frame of the Heap Frames Pass, which runs
// next, holds v instead of its fields.


// The constructors whose rebuilds the pass may replace: each one's make-X and
// its slot readers, in slot order. Not a native type (List, String, ...), a
// word, a runtime struct (tuple, Cmp, Word), nor a constructor without fields.
export type RebuildCtor = { make: string; acc: string[]; bend?: string };
export function rebuildCtors(): RebuildCtor[] {
  const out: RebuildCtor[] = [];
  for (const k of Object.keys(C.FL.book.ctrs)) {
    const ctr = C.FL.book.ctrs[k];
    if (CL_OPTIMIZED[ctr.f] || WORDS[ctr.f] || RUNTIME_BUILTINS.has(ctr.f) || isBuiltinCtr(k)) continue;
    const flds = ctr_live(ctr);
    if (flds.length === 0) continue;
    try {
      // the names cl_expr makes it with and cl_match reads it with
      out.push({ make: ctorName(k, (s) => `make-${s}`), acc: flds.map(([, f]) => ctorName(k, (s) => `${s}-${clSlotSym(f)}`)), bend: k });
    } catch {
      // a constructor of another package that does not emit it: never made here
    }
  }
  return out;
}

const SX_SETTERS = new Set(["setq", "psetq", "setf", "psetf", "multiple-value-setq", "incf", "decf", "push", "pop", "pushnew", "rotatef", "shiftf", "remf"]);

export function rebuildCl(defTexts: string[], ctors: RebuildCtor[]): string[] {
  C.REBUILD_REPORT = [];
  // A make or a reader two constructors would share is neither's (symtab keeps them apart).
  const makes = new Map<string, RebuildCtor | null>();
  const reader = new Map<string, { make: string; i: number } | null>();
  for (const c of ctors) {
    makes.set(c.make, makes.has(c.make) ? null : c);
    c.acc.forEach((a, i) => reader.set(a, reader.has(a) ? null : { make: c.make, i }));
  }
  for (const [m, c] of makes) if (c && c.acc.some((a) => reader.get(a)?.make !== m)) makes.set(m, null);
  if (![...makes.values()].some(Boolean)) return defTexts;
  const isVar = (s: Sx): s is string => typeof s === "string" && /^[A-Za-z_$]/.test(s) && s !== "nil" && s !== "t";
  // For the report. A candidate: a make of a constructor the pass knows, each of whose
  // arguments is a name some binding of the def set to a field read by one of their
  // readers, (X-fi v), wherever that binding is.
  const bendCtor = (make: string): string => {
    const k = makes.get(make)?.bend ?? make;
    return k.slice(Math.max(k.lastIndexOf("/"), k.lastIndexOf(":")) + 1);
  };
  type Read = { make: string; i: number; v: string };
  const readsOf = (x: Sx, out: Map<string, Read>): Map<string, Read> => {
    if (typeof x === "string") return out;
    const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
    if ((h === "let" || h === "let*" || h === "prog") && x.length >= 2 && typeof x[1] !== "string")
      for (const b of x[1]) {
        if (typeof b === "string" || b.length !== 2 || !isVar(b[0]) || typeof b[1] === "string" || b[1].length !== 2) continue;
        const [r, v] = b[1];
        const rd = typeof r === "string" ? reader.get(r) : undefined;
        if (rd && isVar(v)) out.set(b[0], { make: rd.make, i: rd.i, v });
      }
    x.forEach((y) => readsOf(y, out));
    return out;
  };
  const candOf = (x: Sx[], reads: Map<string, Read>): Read[] | null => {
    const c = typeof x[0] === "string" ? makes.get(x[0]) : undefined;
    if (!c) return null;
    const args = x.slice(1);
    const rs = args.map((a) => (typeof a === "string" ? reads.get(a) : undefined));
    return args.length === c.acc.length && rs.every((r) => r !== undefined) ? (rs as Read[]) : null;
  };
  const site = (x: Sx[]): string => `the ${bendCtor(x[0] as string)} made from ${x.slice(1).map((a) => reportLocal(a as string)).join(", ")}`;
  // every candidate of a def the pass does not read, declined for one reason
  const skip = (def: string, why: string): string => {
    if (!C.REPORTING || !def.includes("make-")) return def;
    for (const f of sx_parse(def)) {
      if (typeof f === "string" || f[0] !== "defun" || typeof f[1] !== "string") continue;
      const reads = readsOf(f, new Map());
      const find = (x: Sx): void => {
        if (typeof x === "string") return;
        if (candOf(x, reads)) report("rebuild", f[1] as string, `declined: ${site(x)}: ${why}`);
        x.forEach(find);
      };
      find(f);
    }
    return def;
  };
  return defTexts.map((def) => {
    const at = def.search(/^\(defun /m);
    if (at < 0 || !def.includes("make-")) return def;
    if (def.indexOf("\n(defun ", at + 1) >= 0) return skip(def, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, readBackWhy.unreadable);
    const forms = sx_parse(def.slice(at));
    if (forms.length !== 1) return skip(def, readBackWhy.body);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || typeof params === "string") return skip(def, readBackWhy.name);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, readBackWhy.body);
    const allReads = C.REPORTING ? readsOf(rest[0], new Map()) : new Map<string, Read>();
    // the names some form of the def sets, and those named in a place it writes into
    const set = new Set<string>();
    const written = new Set<string>();
    const scan = (x: Sx): void => {
      if (typeof x === "string") return;
      const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
      if (SX_SETTERS.has(h)) {
        const places =
          h === "setq" || h === "psetq" || h === "setf" || h === "psetf"
            ? x.filter((_, i) => i % 2 === 1)
            : h === "multiple-value-setq"
              ? sx_bound(x[1] ?? [])
              : h === "push" || h === "pushnew"
                ? x.slice(2)
                : x.slice(1);
        for (const p of places) {
          if (typeof p === "string") set.add(p);
          else sx_has(p, (a) => (written.add(a), false));
        }
      }
      x.forEach(scan);
    };
    scan(rest[0]);
    // ai -> (X-fi v): X's make, i and v
    type Fact = { make: string; i: number; v: string };
    const hide = (env: Map<string, Fact>, n: string) => {
      env.delete(n);
      for (const [a, f] of env) if (f.v === n) env.delete(a);
    };
    const factOf = (a: Sx, init: Sx | undefined): Fact | null => {
      if (!isVar(a) || init === undefined || typeof init === "string" || init.length !== 2) return null;
      const [r, v] = init;
      const rd = typeof r === "string" ? reader.get(r) : undefined;
      if (!rd || !isVar(v) || v === a || set.has(a) || set.has(v) || written.has(v)) return null;
      return { make: rd.make, i: rd.i, v };
    };
    const used = new Set<string>();
    let n = 0;
    // a binding list, bound in parallel (let, cl:prog) or in order (let*): the
    // list walked, and the facts that hold in its scope
    const bindList = (list: Sx[], env: Map<string, Fact>, seq: boolean): [Sx[], Map<string, Fact>] => {
      const inner = new Map(env);
      const later: [string, Fact | null][] = [];
      const out = list.map((b) => {
        if (typeof b === "string") {
          if (seq) hide(inner, b);
          else later.push([b, null]);
          return b;
        }
        const init = b.length > 1 ? walk(b[1], seq ? inner : env) : undefined;
        const a = b[0];
        const f = factOf(a, init);
        if (typeof a === "string") {
          if (seq) {
            hide(inner, a);
            if (f) inner.set(a, f);
          } else later.push([a, f]);
        }
        return init === undefined ? b : [a, init, ...b.slice(2)];
      });
      // a fact about a v this list binds anew is about the v it hides
      const anew = new Set(later.map(([a]) => a));
      for (const a of anew) hide(inner, a);
      for (const [a, f] of later) if (f && !anew.has(f.v)) inner.set(a, f);
      return [out, inner];
    };
    const walk = (x: Sx, env: Map<string, Fact>): Sx => {
      if (typeof x === "string" || x.length === 0) return x;
      const h0 = x[0];
      const h = typeof h0 === "string" ? h0.replace(/^cl:/, "") : "";
      if (h === "quote" || h === "declare" || h === "function") return x;
      const c = typeof h0 === "string" ? makes.get(h0) : undefined;
      if (c) {
        const args = x.slice(1);
        const fs = args.map((a) => (typeof a === "string" ? env.get(a) : undefined));
        const v = fs[0]?.v;
        if (args.length === c.acc.length && fs.every((f, i) => f !== undefined && f.make === h0 && f.i === i && f.v === v)) {
          n++;
          args.forEach((a) => used.add(a as string));
          C.REBUILD_REPORT.push(`${name} ${h0} ${v}`);
          if (C.REPORTING) report("rebuild", name, `applied, ${site(x)} is ${reportLocal(v!)} itself`);
          return v!;
        }
        const rs = C.REPORTING ? candOf(x, allReads) : null;
        // a make from fields of another constructor's record is no near miss: the pass could never hand that record back
        if (rs !== null && rs.every((r) => r.make === h0)) {
          const vs = [...new Set(rs.map((r) => r.v))];
          const mine = args.find((a) => set.has(a as string));
          const why = rs.some((r, i) => r.i !== i)
              ? "its fields are not in the order they were read in"
              : vs.length > 1
                ? `its fields are read from more than one record: ${vs.map(reportLocal).join(", ")}`
                : mine !== undefined
                  ? `${reportLocal(mine as string)} is set again in the def's Lisp`
                  : set.has(vs[0])
                    ? `${reportLocal(vs[0])} is set again in the def's Lisp`
                    : written.has(vs[0])
                      ? `the def's Lisp writes into a field of ${reportLocal(vs[0])}`
                      : `between the reads and the make, ${reportLocal(vs[0])} or a field's name is bound again, or the make is inside a form the pass does not follow`;
          report("rebuild", name, `declined: ${site(x)}: ${why}`);
        }
      }
      if ((h === "let" || h === "let*" || h === "prog") && x.length >= 2 && typeof x[1] !== "string") {
        const [binds, inner] = bindList(x[1], env, h === "let*");
        return [h0, binds, ...x.slice(2).map((y) => walk(y, inner))];
      }
      if ((h === "multiple-value-bind" || h === "lambda") && x.length >= 2) {
        const inner = new Map(env);
        for (const b of sx_bound(x[1])) hide(inner, b);
        return x.map((y, i) => (i < 2 ? y : walk(y, h === "multiple-value-bind" && i === 2 ? env : inner)));
      }
      // a form that binds names some other way: no fact holds inside it
      if (PAIR_BINDERS.has(h) || (typeof h0 === "string" && PAIR_BINDERS.has(h0))) return x.map((y) => walk(y, new Map()));
      return x.map((y) => walk(y, env));
    };
    let body = walk(rest[0], new Map());
    if (n === 0) return def;
    // a reader whose variable only the replaced makes read goes with its binding
    const reads = (x: Sx, a: string): boolean => {
      if (typeof x === "string") return x === a;
      if (x[0] === "declare") return false;
      return x.some((y) => reads(y, a));
    };
    const prune = (x: Sx): Sx => {
      if (typeof x === "string") return x;
      const y = x.map(prune);
      const h = typeof y[0] === "string" ? y[0].replace(/^cl:/, "") : "";
      if ((h !== "let" && h !== "let*") || y.length < 3 || typeof y[1] === "string") return y;
      const binds = y[1] as Sx[];
      const gone = new Set<string>();
      const keep = binds.filter((b, i) => {
        if (typeof b === "string" || b.length !== 2 || typeof b[0] !== "string" || !used.has(b[0])) return true;
        const init = b[1];
        if (typeof init === "string" || init.length !== 2 || typeof init[0] !== "string" || !reader.get(init[0]) || typeof init[1] !== "string") return true;
        if ([...binds.filter((_, j) => j !== i), ...y.slice(2)].some((o) => reads(o, b[0] as string))) return true;
        gone.add(b[0]);
        return false;
      });
      if (gone.size === 0) return y;
      const tail = y.slice(2).flatMap((d): Sx[] => {
        if (typeof d === "string" || d[0] !== "declare") return [d];
        const cls = d.slice(1).flatMap((c): Sx[] => {
          if (typeof c === "string") return [c];
          const lead = c[0] === "type" ? 2 : 1;
          const kept = c.filter((s, i) => i < lead || typeof s !== "string" || !gone.has(s));
          return kept.length > lead ? [kept] : [];
        });
        return cls.length ? [["declare", ...cls]] : [];
      });
      if (keep.length === 0 && tail.length === 1 && (typeof tail[0] === "string" || tail[0][0] !== "declare")) return tail[0];
      return [y[0], keep, ...tail];
    };
    body = prune(body);
    const text = `(defun ${name} (${(params as Sx[]).map(sx_flat).join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(body, 2)})\n`;
    return def.slice(0, at) + text;
  });
}

