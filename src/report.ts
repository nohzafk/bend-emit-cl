import { name_id } from "./codegen/naming.ts";
import { C } from "./context.ts";
import { PROBES } from "./emit-support.ts";
import type { Dom, Fun, HTerm, Name, Of, Open, Row, Spine } from "./emit-cl.ts";
import { fun_of, tld_of } from "./frontend/terms.ts";
import type * as Bend from "../vendor/bend/bend2/bend.ts";
// ---- Report: what an optional pass did with each candidate ----
// --report prints, for each pass it names, one line per candidate: a def that had the
// shape the pass looks for, and whether the pass applied there or which check stopped it.
//   <pass> <Bend def> [<Lisp name>]: applied[, <detail>]
//   <pass> <Bend def> [<Lisp name>]: declined: <condition>
// A pass records its lines while it runs, under the Lisp name of the defun; a text may
// name another defun as reportRef(name), which becomes that defun's Bend def when the
// report is written (reportLines), once every name has its origin. Recording changes
// nothing emitted.
export const REPORT_PASSES = ["pairs", "reuse", "build", "fwd", "rebuild", "frames", "pick", "peel", "loop", "sink", "sums"] as const;
export type ReportRec = { pass: string; fn: string; text: string };
export const REPORT_REF = "\u0000";
export function reportRef(lisp: string): string {
  return `${REPORT_REF}${lisp}${REPORT_REF}`;
}
export function report(pass: string, fn: string, text: string): void {
  C.REPORT.push({ pass, fn, text });
}
export function pickSeen(def: Name, key: unknown, why: string | null): void {
  if (!C.REPORTING || def === "") return;
  const m = C.PICK_SEEN.get(def) ?? new Map<unknown, string | null>();
  m.set(key, why);
  C.PICK_SEEN.set(def, m);
}
export function reportPicks(defs: Name[]): void {
  for (const k of defs) {
    const m = C.PICK_SEEN.get(k);
    if (!m) continue;
    const fn = name_id("$", k);
    const by = new Map<string | null, number>();
    for (const why of m.values()) by.set(why, (by.get(why) ?? 0) + 1);
    const n = by.get(null);
    if (n !== undefined) report("pick", fn, n === 1 ? "applied, its call of Bool.pick is an if" : `applied, its ${n} calls of Bool.pick are ifs`);
    for (const [why, c] of by) if (why !== null) report("pick", fn, `declined: ${c === 1 ? "its call of Bool.pick" : `its ${c} calls of Bool.pick`}: ${why}`);
  }
}

export function reportDefSyms(): Map<string, Name> {
  const out = new Map<string, Name>();
  for (const [key, id] of C.FL.ids) if (key.startsWith("$") && tld_of(key.slice(1))?.$ === "Def") out.set(id, key.slice(1));
  return out;
}
// The Bend name of parameter i of the defun fn, whose Lisp name for it is v: the def's
// own name for it where fn is a def's own defun (a loop's parameters are $0, $1, ...).
export function reportParam(syms: Map<string, Name>, fn: string, i: number, v: string): string {
  const k = syms.get(fn);
  const live = k === undefined ? undefined : fun_of(k).live;
  return live && i < live.length && /^\$\d+$/.test(v) ? live[i][1] : reportLocal(v);
}
// The Bend name of a Lisp local: a parameter as its def names it; a pair's component
// (v$f, v$s) as that part of v.
export function reportLocal(v: string): string {
  const k = C.FL.locals.get(v);
  if (k !== undefined) return k;
  const cut = v.indexOf("$");
  if (cut > 0 && C.FL.locals.has(v.slice(0, cut))) {
    const parts = v.slice(cut + 1).split("$").map((s) => (s === "f" ? "first" : "second"));
    return `the ${parts.reverse().map((p) => `${p} component`).join(" of the ")} of ${C.FL.locals.get(v.slice(0, cut))}`;
  }
  return v;
}

export function file_new(book: Bend.Book) {
  PROBES.length = 1;
  return {
    book,
    srcs: new Set<Name>(),
    loops: new Map<Name, Name[]>(),
    funs: new Map<Name, Fun>(),
    teles: new Map<HTerm, { doms: Dom[]; ret: HTerm }>(),
    keys: new WeakMap<HTerm, string>(),
    ids: new Map<string, string>(),
    taken: new Set(
      [
        "$pc",
        "t",
        "nil",
        "cond",
        "let",
        "let*",
        "prog",
        "go",
        "return",
        "psetq",
        "defun",
        "lambda",
        "funcall",
      ].map((s) => s.toLowerCase()),
    ),
    locals: new Map<string, Name>(),
    // the locals hold made for a value the Bend source did not name (the report says so)
    held: new Set<string>(),
    names: new Map<number, string>(),
    opens: new Map<Of<"Lam"> | Of<"Let">, Open>(),
    uses: new Map<HTerm, Set<number>>(),
    rows: new Map<HTerm, { adt: Of<"ADT">; rows: Row[] | null; self: Of<"Var"> }>(),
    spines: new Map<HTerm, Spine>(),
    ground: new Map<HTerm, boolean>(),
    steps: new Map<string, HTerm>(),
    ops: new Map<Name, string>(),
    usedCtrs: new Set<Name>(),
    usedAdts: new Set<Name>(),
  };
}

