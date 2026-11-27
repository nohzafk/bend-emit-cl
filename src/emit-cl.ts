#!/usr/bin/env bun
// bend-emit-cl: compile a pure Bend 2 core directly from its checked Book
// (HTerm) into a standalone, statically typed Common Lisp file (.lisp).
//
// Pipeline: .bend -> Bend.book_load / Bend.book_valid (vendor/bend/bend2/bend.ts) -> HTerm -> .lisp

import { appendFileSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { C } from "./context.ts";
import { CL_FWD_RUNTIME, FWD_RUNTIME_SYMBOLS } from "./opt/forward-string.ts";
import { showDef } from "./codegen/print-def.ts";
import { tailsCl } from "./pass/tails.ts";
import { loopsCl } from "./pass/loops.ts";
import { reportNotes } from "./pass/values.ts";
import { unitCheck, unitReset } from "./lower/heads.ts";
import { reuseCells } from "./pass/reuse.ts";
import { bodyLowered, unreadOnSomePath } from "./pass/strict.ts";
import { LIMITS, decide } from "./pass/inline.ts";
import { STRICT_OPS } from "./pass/strict-ops.ts";
import { headOf, reachTy } from "./lower/heads.ts";
import { BEND_VERSION_FILE, CL_RUNTIME_SYMBOLS, DEBUG_MARK, HUGE_UNIT_DEFS, POLICY, POLICY_DEBUG, NAMES_FILE, fnSym, imageDef, namesLoad, imageFlat, imageNew, isBaseData, keyModule, clExactSym, clPublicSym, clRuntime, clSlotSym, ctorName, isBuiltinCtr, js_tag, name_id, runtimeFile, typeName } from "./codegen/naming.ts";
import type { Names } from "./codegen/naming.ts";
import { imageLoad, manifestRead } from "./frontend/load.ts";
import type { Manifest } from "./frontend/load.ts";
import { DEFPARAMS } from "./frontend/file.ts";
import { file_book, loop_of } from "./frontend/reach.ts";
import { ctr_live, done_live, fun_of, fun_runs, intr_of, isIOType, term_any, tld_of } from "./frontend/terms.ts";
import { arenaBar, clSlotDefault } from "./lower/arena.ts";
import { products } from "./pass/products.ts";
import { cursors } from "./pass/cursor.ts";
import { mergeLoop } from "./pass/merge.ts";
import { sinkCalls } from "./pass/sink.ts";
import { sums } from "./pass/sums.ts";
import { bounded, BOUNDED_SUFFIX } from "./pass/bounded.ts";
import { size } from "./pass/inline.ts";
import { bare } from "./lower/to-values.ts";
import { slotDeclared } from "./codegen/naming.ts";
import { TWINS } from "./lower/heads.ts";
import { BINDING_MATCH_ENDS, children, mapEnds } from "./ir/node.ts";
import type { Node } from "./ir/node.ts";
import type { InlineIn } from "./pass/inline.ts";
import { headTwin } from "./lower/heads.ts";
import { suffix } from "./pass/sig.ts";
import type { Sig } from "./pass/sig.ts";
import { P } from "./lower/to-values.ts";
import { CL_LOCKED_SYMBOLS, cl_def, dup_check, f32Entry, f32Work, host_in, host_out, valuesOf } from "./lower/dup-check.ts";
import { clTypeOf } from "./lower/emit.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./lower/intrinsics.ts";
import { REPORT_PASSES, REPORT_REF, file_new, report, reportLocal, reportPicks, reportRef } from "./report.ts";
export { TUPLE, clSlotSym, ctorName, isBuiltinCtr, js_tag, name_id, typeName } from "./codegen/naming.ts";
export type { PairParts, ProdKind } from "./codegen/naming.ts";
export { describe } from "./frontend/describe.ts";
export type { AdtD, CtorD, FnD, Ty } from "./frontend/describe.ts";
export { ctr_live, fun_of, tld_of, ty_adt } from "./frontend/terms.ts";
export { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./lower/intrinsics.ts";
export { REPORT_PASSES, report, reportDefSyms, reportLocal, reportParam, reportRef } from "./report.ts";
export type { ReportRec } from "./report.ts";
export { C };
export type { file_new };

export type HTerm = Bend.HTerm;
export type Name = Bend.Name;
export type Of<K> = Extract<HTerm, { $: K }>;
export type Dom = [Bend.Quant, Name, HTerm];
export type Row = [HTerm, number, number, number];
export type Open = { ps: Of<"Var">[]; b: HTerm };
export type Native = Record<Name, { intr: string; elim?: string[]; cond?: string }>;

export interface Spine {
  h: HTerm;
  t: HTerm;
  all: HTerm[];
  args: HTerm[];
  live: boolean[];
  tld: Bend.TLD | undefined;
  k: Name | null;
  xs: HTerm[];
  b?: boolean;
}

export interface Fun {
  n: number;
  h: HTerm | null;
  live: Dom[];
  ret: HTerm;
}

export interface Scope {
  def: Name;
  fresh: Map<string, number>;
  binds: [string, string][];
}

export const CLO_APPLY = "Clo~apply";
export const FV0 = new Set<number>();
export const PROBES: Of<"Var">[] = [];

export function probe(k: Name): Of<"Var"> {
  const p = Bend.Var(k, PROBES.length) as Of<"Var">;
  PROBES.push(p);
  return p;
}

export const DUMMY = probe("~");

export function die(m: string): never {
  throw new Error("bend-emit-cl: " + m);
}

export function memo<K, V>(
  m: { get(k: K): V | undefined; set(k: K, v: V): void },
  k: K,
  f: (k: K) => V,
): V {
  let v = m.get(k);
  if (v === undefined) {
    m.set(k, (v = f(k)));
  }
  return v;
}

export function tpl(t: string, xs: string[]): string {
  return t.replace(/\$(\d)/g, (_, i) => xs[Number(i)]);
}

// ---- Public Entry Point ----

/** For a caller in the same process: the packages and the interface directory the command line's options name. */
// ---- Origins: the Bend def each emitted function comes from ----
// Every defun emitted from a Bend def has, on the line before it,
//   ;; bend: <def> <file>:<line>[, <variant>]
// and an entry under its symbol's name in <stem>.map.json beside the .lisp. <def> is
// the name as the def's file writes it, <line> the line of its `def` header there,
// <file> relative to the root file's directory when under it, else absolute. The
// checker keeps no position for a def, so the line is found by reading the file the
// def's module was loaded from; a def found there not exactly once stops the emit.
// The variant names a generated version of the def: one piece per suffix of its
// symbol ($s.., $mv.., $r, $cur..), "public entry" for a public wrapper. The
// runtime's functions come from no def and have neither.
export type Origin = { def: string; file: string; line: number; variant: string | null };

const ORIGIN_SUFFIXES: [RegExp, string | ((twin: string) => string)][] = [
  [/^t(?:p\d+)*(?:r\d+)*$/, "sum as tag and fields"],
  [/^st$/, "recursion on the machine stack"],
  [
    /^s\d+(?:[fsx]|r\d+)*(?:_\d+(?:[fsx]|r\d+)*)*$/,
    (twin) => {
      const k = C.PAIR_TWIN_KINDS.get(twin);
      return k?.rec ? (k.pair ? "pair and record parameters split" : "record parameters split") : "pair parameters split";
    },
  ],
  [
    /^mv(?:[fsx]|r\d+)*$/,
    (twin) => {
      const k = C.PAIR_TWIN_KINDS.get(twin);
      return k?.rec ? (k.pair ? "pair and record result in values" : "record result in values") : "pair result in two values";
    },
  ],
  [/^r$/, "fills in a given record"],
  [/^suf\d+$/, "gives the rest of its string as an index"],
  [/^peel$/, "string slice read in place"],
  [/^cur\d+(?:_\d+)*$/, "string taken as a cursor"],
];
const ORIGIN_PUBLIC = "public entry";
const ORIGIN_INSTANCE = "template instance";

// For a defun's name, its origin. seen: the files Bend loaded, by real path, with
// the module each was loaded as; pubs: the public wrappers' names with their defs.
function originResolver(seen: Map<string, string | null>, pubs: Map<string, Name>): (name: string) => Origin {
  const nsFile = new Map<string, string>();
  for (const [file, ns] of seen) if (file !== Bend.BASE_BEND && ns !== null) nsFile.set(ns, file);
  const symDef = new Map<string, Name>();
  for (const [key, id] of C.FL.ids) {
    if (key.startsWith("$") && tld_of(key.slice(1))?.$ === "Def") symDef.set(id, key.slice(1));
  }
  const rootReal = fs.realpathSync(C.ROOT_DIR);
  // For each file, its lines, and the lines of each def by the name that follows `def`.
  const texts = new Map<string, { lines: string[]; defs: Map<string, number[]> }>();
  const fail = (name: string, why: string): never => die(`no Bend origin for the emitted function ${name}: ${why}`);
  const ofDef = (name: string, k: Name, variants: string[]): Origin => {
    const tilde = k.indexOf("~");
    const src = tilde < 0 ? k : k.slice(0, tilde);
    if (tilde >= 0) variants.unshift(ORIGIN_INSTANCE);
    const t = tld_of(src);
    if (t?.$ !== "Def") return fail(name, `${src} is not a def`);
    const ns = t.b ? "" : (t.m ?? "");
    const file = t.b ? Bend.BASE_BEND : nsFile.get(ns);
    if (file === undefined) return fail(name, `no file was loaded as module "${ns}"`);
    const def = ns !== "" && src.startsWith(ns + ":") ? src.slice(ns.length + 1) : src;
    let text = texts.get(file);
    if (!text) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const defs = new Map<string, number[]>();
      lines.forEach((l, i) => {
        const m = /^\s*(?:@unsafe\s+)?def\s+([\w.]*)/.exec(l);
        if (m) defs.set(m[1]!, [...(defs.get(m[1]!) ?? []), i + 1]);
      });
      texts.set(file, (text = { lines, defs }));
    }
    // a name of letters, digits, _ and . is the whole run of them after `def`; any other name is looked for line by line
    const re = new RegExp(`^\\s*(?:@unsafe\\s+)?def\\s+${def.replace(/[.]/g, "\\.")}(?![\\w.])`);
    const at = /^[\w.]+$/.test(def) ? (text.defs.get(def) ?? []) : text.lines.flatMap((l, i) => (re.test(l) ? [i + 1] : []));
    if (at.length !== 1) return fail(name, `def ${def} is in ${file} ${at.length} times`);
    const rel = path.relative(rootReal, file);
    const shown = rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
    return { def, file: shown, line: at[0], variant: variants.length ? variants.join(", ") : null };
  };
  return (name) => {
    const pub = pubs.get(name);
    if (pub !== undefined) return ofDef(name, pub, [ORIGIN_PUBLIC]);
    const cut = name.indexOf("$", 1);
    const k = name.startsWith("$") ? symDef.get(cut < 0 ? name : name.slice(0, cut)) : undefined;
    if (k === undefined) return fail(name, "its name is no def's");
    // end: where the piece at hand ends in name
    let end = cut;
    const variants = (cut < 0 ? [] : name.slice(cut + 1).split("$")).map((s) => {
      end += 1 + s.length;
      const v = ORIGIN_SUFFIXES.find(([re]) => re.test(s));
      if (!v) return fail(name, `unknown suffix $${s}`);
      return typeof v[1] === "string" ? v[1] : v[1](name.slice(0, end));
    });
    return ofDef(name, k, variants);
  };
}

// texts with the origin line put before each defun; each defun's origin goes into out
// under the name SBCL prints for its symbol.
function originLines(texts: string[], origin: (name: string) => Origin, out: Map<string, Origin>): string[] {
  return texts.map((t) =>
    t.replace(/^\(defun (\S+)/gm, (m, name: string) => {
      const o = origin(name);
      const sym = name.toUpperCase();
      if (out.has(sym)) die(`two defuns of ${name}`);
      out.set(sym, o);
      return `;; bend: ${o.def} ${o.file}:${o.line}${o.variant ? ", " + o.variant : ""}\n${m}`;
    }),
  );
}

function writeOriginMap(lispPath: string, pkg: string, fns: Map<string, Origin>): void {
  const map = { package: pkg, functions: Object.fromEntries(fns) };
  fs.writeFileSync(lispPath.replace(/\.lisp$/, ".map.json"), JSON.stringify(map, null, 1) + "\n");
}

// The image runtime's policy does not reach the module file. With --debug,
// refuse a runtime whose functions keep no frames and check nothing.
function debugRuntimeCheck(pkg: string): string[] {
  if (!C.DEBUG) return [POLICY, ``];
  const rt = C.RUNTIME_PKG!.toUpperCase();
  return [
    POLICY_DEBUG,
    `(eval-when (:compile-toplevel :load-toplevel :execute)`,
    `  (unless (find-symbol "${DEBUG_MARK.toUpperCase()}" "${rt}")`,
    `    (error "bend: ${pkg} was emitted with --debug and its runtime ${C.RUNTIME_PKG} was not: the image (or the core) and its runtime were not emitted together with --debug; emit them again with --debug")))`,
    ``,
  ];
}

export { NAMES_FILE, type Names } from "./codegen/naming.ts";

export function configure(o: { names?: string }): void {
  C.RUNTIME_PKG = null;
  C.NAMES = null;
  if (o.names) namesLoad(o.names);
}

// The @unsafe defs of Base that run as a template:
// Array.get_unchecked: its elements are Data (-T: Data), and the template gives the array back
// and reads one element of it; @unsafe is for the index, which the caller promises is in range.
const UNSAFE_TEMPLATES = new Set(["Array.get_unchecked"]);

export async function emitCl(
  corePath: string,
  outDir: string,
  pkgOverride?: string,
  opts?: { arena?: boolean; report?: readonly string[]; debug?: boolean; image?: Manifest; pruneBase?: boolean },
): Promise<{ lispPath: string; exports: string[]; pub: Record<Name, string>; report: string[] }> {
  C.ARENA = Boolean(opts?.arena);
  C.DEBUG = Boolean(opts?.debug);
  C.ARENA_REPORT = [];
  const wanted = opts?.report ?? [];
  for (const p of wanted) if (!(REPORT_PASSES as readonly string[]).includes(p)) die(`unknown pass for the report: ${p} (known: ${REPORT_PASSES.join(", ")})`);
  C.REPORT = [];
  C.REPORTING = wanted.length > 0;
  const fullPath = path.resolve(corePath);
  // an image: the modules of a manifest, each into its own file (emitImage)
  const image = opts?.image ?? null;
  const pruneBase = Boolean(image && (opts?.pruneBase || image.base.prune));
  C.ROOT_DIR = path.dirname(fullPath);
  C.ROOT_FILE = fullPath;
  const book = Bend.book_nil();
  const seen = new Map<string, string | null>();
  try {
    if (image) await imageLoad(book, image, seen);
    else await Bend.book_load(book, fullPath, "", seen);
    Bend.book_valid(book, 0);
  } catch (e: unknown) {
    if (e && typeof e === "object" && (e as { $?: string }).$ === "Err") {
      throw new Error(Bend.err_show(e as Bend.Err));
    }
    throw e;
  }
  if (book.hols > 0) {
    die(`${book.hols} TODO(s) found in ${corePath}`);
  }

  C.FL = file_new(book);
  DEFPARAMS.clear();
  C.IMAGE = image ? imageNew(image.base.package, image.modules) : null;

  // Collect all public non-IO, non-Base definitions
  const outs = [...new Set(C.FL.book.order)].filter((k) => {
    const t = tld_of(k);
    if (!done_live(t) || t.b || t.x !== 0) return false;
    if (isIOType(t.T)) return false;
    return true;
  });
  if (image && !pruneBase) {
    // Base is the image's first module: its data types, and every function of it that runs and the runtime does not have
    const base: Name[] = [];
    for (const k of Object.keys(C.FL.book.tlds)) {
      const t = C.FL.book.tlds[k];
      if (t?.$ === "ADT" && t.c.length > 0 && isBaseData(k, "type")) C.FL.usedAdts.add(k);
      if (t?.b && fun_runs(t) && t.x === 0 && !intr_of(k) && !isIOType(t.T)) base.push(k);
    }
    outs.unshift(...base);
  }

  // Also include all constructors of public ADTs declared in the root module
  for (const k of C.FL.book.order) {
    const t = tld_of(k);
    if (t?.$ === "ADT" && !t.b && (image || !k.includes(":"))) {
      for (const c of t.c) {
        if (!CL_OPTIMIZED[k] && !WORDS[k]) {
          C.FL.usedCtrs.add(c.k);
        }
      }
    }
  }

  // Standalone, the file carries only what the entry module's public functions reach.
  file_book(image ? outs : outs.filter((k) => !k.includes(":")));

  // Emit all reachable defs in topological post-order (callees before callers)
  // so SBCL can inline `(declaim (inline ...))` leaf helpers into loops.
  // Visit dependencies of an entire mutual tail-loop SCC together so none of
  // its helpers are defined after a member of the SCC that inlines it.
  const visitedTopo = new Set<Name>();
  const topoOrder: Name[] = [];
  // the root whose traversal is under way, and for each def the root whose traversal met it first
  let seed: Name = "";
  const metFrom = new Map<Name, Name>();
  const visitTopo = (k: Name) => {
    if (visitedTopo.has(k) || !C.FL.srcs.has(k)) return;
    const loop = loop_of(k);
    const scc = loop.length > 1 ? loop : [k];
    for (const m of scc) visitedTopo.add(m);
    for (const m of scc) {
      const tld = tld_of(m);
      if (fun_runs(tld)) {
        term_any(fun_of(m).h!, (s) => {
          if (s.$ === "Ref" && !intr_of(s.k)) visitTopo(s.k);
          return false;
        });
      }
    }
    for (const m of scc) {
      if (C.FL.srcs.has(m)) {
        topoOrder.push(m);
        metFrom.set(m, seed);
      }
    }
  };
  // When Base is pruned in an image, its reachable non-template defs were discovered from modules
  // rather than seeded ahead of them: visit them first so any template instance Base calls stays in Base.
  const topoSeeds =
    C.IMAGE && pruneBase
      ? [
          ...[...C.FL.srcs].filter((k) => !k.includes(":") && !k.includes("~")),
          ...[...C.FL.srcs].filter((k) => k.includes(":") || k.includes("~")),
        ]
      : C.FL.srcs;
  for (const k of topoSeeds) {
    seed = k;
    visitTopo(k);
  }
  if (C.IMAGE) {
    // A def is its key's module's. An instance of a template is the module's whose defs reach it first: the roots
    // are in load order, Base's first, so that module has every type the instance was made for. The defs of a
    // module are put together, each module's in the order the traversal gave them.
    const im = C.IMAGE;
    const at = new Map([...im.mods.keys()].map((id, i) => [id, i]));
    const modOf = (k: Name): string => keyModule(k.includes("~") && metFrom.get(k) !== k ? metFrom.get(k)! : k);
    for (const k of topoOrder) if (!at.has(modOf(k))) die(`bend-emit-cl: ${k} is of no module of the image`);
    const grouped = topoOrder
      .map((k, i) => [k, i] as const)
      .sort((a, b) => at.get(modOf(a[0]))! - at.get(modOf(b[0]))! || a[1] - b[1])
      .map(([k]) => k);
    topoOrder.splice(0, topoOrder.length, ...grouped);
    for (const k of topoOrder) if (fun_runs(tld_of(k))) imageDef(k, modOf(k));
  }

  const reachableDefs = topoOrder
    .map((k) => [k, tld_of(k)] as [Name, Bend.Def])
    .filter(([, d]) => fun_runs(d));

  // An @unsafe def that may use a non-Data value twice is refused; one of Base's
  // is emitted as a function that signals, so Base still builds.
  C.DUP_STUBS = new Map();
  // An @unsafe def of Base that runs as a template of the emitter is not among the defs, so it is
  // neither checked nor a reason to turn cell reuse off: its template is what runs, and it is
  // listed in UNSAFE_TEMPLATES with why that template uses no non-Data value twice.
  for (const k of Object.keys(C.FL.book.tlds)) {
    const t = C.FL.book.tlds[k];
    if (t?.$ === "Def" && t.u === true && intr_of(k) && !UNSAFE_TEMPLATES.has(Bend.name_key(k)))
      die(`@unsafe def ${Bend.name_key(k)} has a template, and nothing says that the template uses no non-Data value twice (UNSAFE_TEMPLATES)`);
  }
  for (const [k, d] of reachableDefs) {
    if (d.u !== true || intr_of(k)) continue;
    const why = dup_check(k);
    if (why === null) continue;
    if (d.b === true) C.DUP_STUBS.set(k, why);
    else die(why);
  }

  C.F32_WORK = f32Work(reachableDefs.map(([k]) => k));

  const defPos = new Map<Name, number>(reachableDefs.map(([k], i) => [k, i]));
  C.NO_INLINE = new Set<Name>();
  unitReset();
  const refCount = new Map<Name, number>();
  const lastCaller = new Map<Name, Name>();
  for (let i = 0; i < reachableDefs.length; i++) {
    const [caller] = reachableDefs[i];
    term_any(fun_of(caller).h!, (s) => {
      if (s.$ === "Ref" && !intr_of(s.k)) {
        const j = defPos.get(s.k);
        if (j !== undefined) {
          refCount.set(s.k, (refCount.get(s.k) ?? 0) + 1);
          lastCaller.set(s.k, caller);
          if (j >= i) C.NO_INLINE.add(s.k);
        }
      }
      return false;
    });
  }
  // what the value phase saw of Bool.pick: a def's value-phase body is made once, before the first round
  C.PICK_SEEN = new Map();
  const TWINS_OF = new Map<Name, Name[]>();
  C.PASS_NOTES = new Map();
  // A loop of several defs that one of them can run alone is that def's loop from here on (pass/merge.ts); the
  // others are defs that call it. The one is the def some body calls; with none called, the first that can.
  {
    const whole = (k: Name) => !intr_of(k) && bodyLowered((d) => C.DUP_STUBS.has(d), k, loop_of(k));
    const groups = new Map<Name, Name[]>();
    for (const [k] of reachableDefs) {
      const g = loop_of(k);
      if (g.length > 1 && !groups.has(g[0]!) && g.every((m) => defPos.has(m) && !intr_of(m) && !C.DUP_STUBS.has(m))) groups.set(g[0]!, g);
    }
    if (groups.size > 0) {
      const called = new Set<Name>();
      const see = (n: Node): void => {
        if (n.$ === "Call") called.add(n.def);
        children(n).forEach(see);
      };
      for (const [k] of reachableDefs) if (whole(k)) see(valuesOf(k));
      for (const g of groups.values()) {
        const ins = g.map((m) => ({ id: m, params: headOf(m).params.map((p) => p.v), body: valuesOf(m) }));
        const kept = g.filter((m) => called.has(m));
        if (kept.length > 1) {
          for (const m of g) report("loop", name_id("$", m), "declined: bodies call more than one def of its loop");
          continue;
        }
        let one: Name | null = null;
        for (const e of kept.length === 1 ? kept : g) {
          const body = mergeLoop(C.UNIT, ins, g.indexOf(e), { pick: (n) => n.$ === "Prim" && n.op === P.if });
          if (body === null) continue;
          headOf(e).values = body;
          one = e;
          break;
        }
        if (one === null) {
          const why = kept.length === 1 ? `the one def of its loop that bodies call, ${reportRef(name_id("$", kept[0]!))}, cannot run the loop alone` : "no def of its loop can run the loop alone";
          for (const m of g) report("loop", name_id("$", m), "declined: " + why);
          continue;
        }
        for (const m of g) {
          const h = headOf(m);
          h.loop = m === one ? [m] : [];
          C.FL.loops.set(m, h.loop);
          if (m === one) continue;
          // the def's body again, now that a call of a def of the old loop is a call
          delete h.values;
          C.PASS_NOTES.delete(m);
          valuesOf(m);
        }
        const rest = g.filter((m) => m !== one).map((m) => reportRef(name_id("$", m)));
        report("loop", name_id("$", one), `applied, it runs alone the loop it was in with ${rest.join(", ")}`);
      }
    }
  }
  const paramCount = reachableDefs.reduce((n, [k]) => n + fun_of(k).live.length, 0);
  const maxRounds = Math.max(100, (reachableDefs.length + 2 * paramCount) * 2 + 20);
  // A small def's body at a call that passes a computed argument to a parameter not every path reads, the
  // argument where the body reads it (pass/sink.ts). A call of the def itself that a path now ends in is a Jump.
  if (process.env.BEND_EMIT_SINK !== "0") {
    const ins = reachableDefs.flatMap(([k]) => {
      if (intr_of(k) || !bodyLowered((d) => C.DUP_STUBS.has(d), k, loop_of(k))) return [];
      const h = headOf(k);
      return [{ id: k, params: h.params.map((q) => q.v), body: valuesOf(k), loop: h.loop }];
    });
    const unread = unreadOnSomePath(ins, STRICT_OPS, maxRounds);
    const byId = new Map(ins.map((d) => [d.id, d]));
    const pick = (n: Node) => n.$ === "Prim" && n.op === P.if;
    for (const d of ins) {
      const r = sinkCalls(C.UNIT, d, byId, (x) => unread.get(x) ?? [], { pick, constant: (n) => n.$ !== "Var" && bare(n), size });
      if (r === null) continue;
      const h = headOf(d.id);
      const at = h.loop.indexOf(d.id);
      let jumps = 0;
      // or and and give their second operand's value when they evaluate it: a call of the def there ends the path too
      const bool = (value: boolean): Node => ({ $: "Make", ctor: value ? "True" : "False", args: [], ty: { k: "bool" } });
      const ends = (n: Node): Node =>
        mapEnds(
          n,
          (t) => {
            if (t.$ === "Call" && t.def === d.id && !t.declared) return jumps++, { $: "Jump", to: Math.max(at, 0), args: t.args, ty: t.ty };
            if (t.$ !== "Prim" || (t.op !== P.or && t.op !== P.and) || t.args.length !== 2) return t;
            const before = jumps;
            const rest = ends(t.args[1]!);
            if (jumps === before) return t;
            return { $: "Prim", op: P.if, args: t.op === P.or ? [t.args[0]!, bool(true), rest] : [t.args[0]!, rest, bool(false)], ty: t.ty };
          },
          { ...BINDING_MATCH_ENDS, choice: pick },
        );
      h.values = ends(r.body);
      if (jumps > 0 && at < 0) {
        h.loop = [d.id];
        C.FL.loops.set(d.id, h.loop);
      }
      report("sink", name_id("$", d.id), `applied, in place of a call: the body of ${r.took.map((e) => reportRef(name_id("$", e))).join(", ")}` + (jumps > 0 && at < 0 ? "; a call of itself now ends a path, so it is a loop" : ""));
    }
  }
  {
    const ins = reachableDefs.flatMap(([k]) => {
      if (intr_of(k) || !bodyLowered((d) => C.DUP_STUBS.has(d), k, loop_of(k))) return [];
      const h = headOf(k);
      const body = valuesOf(k);
      return [{ id: k, params: h.params.map((q) => q.v), body, loop: h.loop }];
    });
    const PAIR_PRIMS = new Set(["array_get", "array_get_unchecked", "array_swap", "nat_divmod"]);
    const pr = products(
      C.UNIT,
      ins.map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
      { pairPrim: (n) => n.$ === "Prim" && PAIR_PRIMS.has(n.op), pick: (n) => n.$ === "Prim" && n.op === P.if, fn: (d, sig) => name_id("$", d) + (sig ? suffix(sig) : ""), local: (v) => reportLocal(v.hint) },
    );
    if (C.REPORTING) for (const x of pr.notes) report("pairs", name_id("$", x.def), x.text);
    for (const d of ins) {
      d.body = pr.bodies.get(d.id)!;
      headOf(d.id).values = d.body;
    }
    // what each twin takes apart, for its origin line
    const holds = (r: Sig["params"][number] | Sig["ret"], rec: boolean): boolean => r.k === "prod" && ((r.kind !== "pair") === rec || r.parts.some((x) => holds(x, rec)));
    const kindsOf = (rs: (Sig["params"][number] | Sig["ret"])[]) => ({ rec: rs.some((x) => holds(x, true)), pair: rs.some((x) => holds(x, false)) });
    C.PAIR_TWIN_KINDS = new Map();
    C.PAIRS_REPORT = [];
    for (const t of pr.twins.values()) {
      const h = headOf(t.of);
      const fname = name_id("$", t.of) + suffix(t.sig);
      const mv = t.sig.ret.k === "prod";
      if (t.sig.params.some((r) => r.k === "prod")) C.PAIR_TWIN_KINDS.set(mv ? fname.slice(0, fname.lastIndexOf("$mv")) : fname, kindsOf(t.sig.params));
      if (mv) C.PAIR_TWIN_KINDS.set(fname, kindsOf([t.sig.ret]));
      C.PAIRS_REPORT.push(fname);
      C.FL.ids.set("$" + t.id, fname);
      C.FL.taken.add(fname);
      headTwin({ id: t.id, module: h.module, params: t.params.map((v) => ({ v })), ret: t.ret, body: null, values: t.body, loop: h.loop.length > 0 ? [t.id] : [], inline: "no", origin: { ...h.origin, variant: suffix(t.sig) } }, fname, t.of);
      (TWINS_OF.get(t.of) ?? TWINS_OF.set(t.of, []).get(t.of)!).push(t.id);
    }
    const twinIns = [...pr.twins.values()].map((t) => ({ id: t.id, params: t.params, body: t.body, loop: headOf(t.id).loop }));
    const rootOf = new Map<Name, Name>([...pr.twins.values()].map((t) => [t.id, t.of]));
    const cr = cursors(
      C.UNIT,
      [
        ...ins.map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
        ...[...pr.twins.values()].map((t) => ({ id: t.id, params: t.params, ret: t.ret, body: t.body, loop: headOf(t.id).loop })),
      ],
      { span: P.curSpan, end: P.idxEnd, head: P.curHead, next: P.idxNext, slice: P.curSlice, len: "string_length", curLen: P.curLen, pick: P.if, fn: (d, sig) => name_id("$", d) + (sig ? suffix(sig) : ""), local: (v) => reportLocal(v.hint), ...(process.env.BEND_EMIT_CUR_LOG ? { log: (l: string) => appendFileSync(process.env.BEND_EMIT_CUR_LOG!, l + "\n") } : {}) },
    );
    if (C.REPORTING) for (const x of cr.notes) report("peel", name_id("$", x.def), x.text);
    const twinInOf = new Map(twinIns.map((t) => [t.id, t]));
    const wasLoop = new Map([...cr.twins.values()].map((t) => [t.of, headOf(t.of).loop.length > 0]));
    for (const [id, body] of cr.bodies) {
      // an entry: it takes the string apart and calls its twin, which is the loop now
      const h = headOf(id);
      h.values = body;
      h.loop = [];
      const d = ins.find((x) => x.id === id) ?? twinInOf.get(id)!;
      d.body = body;
      d.loop = [];
    }
    for (const t of cr.twins.values()) {
      const h = headOf(t.of);
      const fname = name_id("$", t.of) + suffix(t.sig);
      C.FL.ids.set("$" + t.id, fname);
      C.FL.taken.add(fname);
      const loops = wasLoop.get(t.of)!;
      headTwin({ id: t.id, module: h.module, params: t.params.map((v) => ({ v })), ret: t.ret, body: null, values: t.body, loop: loops ? [t.id] : [], inline: "no", origin: { ...h.origin, variant: (h.origin.variant ?? "") + suffix(t.sig) } }, fname, t.of);
      const root = rootOf.get(t.of) ?? t.of;
      (TWINS_OF.get(root) ?? TWINS_OF.set(root, []).get(root)!).push(t.id);
      rootOf.set(t.id, root);
      twinIns.push({ id: t.id, params: t.params, body: t.body, loop: loops ? [t.id] : [] });
    }
    // a loop whose state is a sum: the tag and the fields as values
    if (process.env.BEND_EMIT_SUMS !== "0") {
      const sr = sums(
        C.UNIT,
        [...ins, ...twinIns].map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
        { pick: (n) => n.$ === "Prim" && n.op === P.if, skip: (t) => t === "Maybe", fn: (d) => name_id("$", d), ...(process.env.BEND_EMIT_SUMS_LOG ? { log: (l: string) => appendFileSync(process.env.BEND_EMIT_SUMS_LOG!, l + "\n") } : {}) },
      );
      if (C.REPORTING) for (const x of sr.notes) report("sums", name_id("$", x.def), x.text);
      const wasLoopS = new Map([...sr.twins.values()].map((t) => [t.of, headOf(t.of).loop.length > 0]));
      for (const [id, body] of sr.bodies) {
        const h = headOf(id);
        h.values = body;
        h.loop = [];
        const d = ins.find((x) => x.id === id) ?? twinIns.find((x) => x.id === id)!;
        d.body = body;
        d.loop = [];
      }
      for (const t of sr.twins.values()) {
        const h = headOf(t.of);
        const fname = name_id("$", t.of) + t.suffix;
        C.FL.ids.set("$" + t.id, fname);
        C.FL.taken.add(fname);
        const loops = wasLoopS.get(t.of)!;
        headTwin({ id: t.id, module: h.module, params: t.params.map((v) => ({ v })), ret: t.ret, body: null, values: t.body, loop: loops ? [t.id] : [], inline: "no", origin: { ...h.origin, variant: (h.origin.variant ?? "") + t.suffix } }, fname, t.of);
        const root = rootOf.get(t.of) ?? t.of;
        (TWINS_OF.get(root) ?? TWINS_OF.set(root, []).get(root)!).push(t.id);
        rootOf.set(t.id, root);
        twinIns.push({ id: t.id, params: t.params, body: t.body, loop: loops ? [t.id] : [] });
      }
    }
    // a call that names a small fuel: the twin that calls itself on the machine stack
    C.ON_STACK = new Set();
    if (process.env.BEND_EMIT_BOUNDED !== "0") {
      const br = bounded(
        C.UNIT,
        [...ins, ...twinIns].map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
      );
      for (const [id, body] of br.bodies) {
        headOf(id).values = body;
        (ins.find((x) => x.id === id) ?? twinIns.find((x) => x.id === id)!).body = body;
      }
      for (const t of br.twins) {
        const h = headOf(t.of);
        const fname = name_id("$", t.of) + BOUNDED_SUFFIX;
        C.FL.ids.set("$" + t.id, fname);
        C.FL.taken.add(fname);
        headTwin({ id: t.id, module: h.module, params: t.params.map((v) => ({ v })), ret: t.ret, body: null, values: t.body, loop: [], inline: "no", origin: { ...h.origin, variant: (h.origin.variant ?? "") + BOUNDED_SUFFIX } }, fname, t.of);
        const root = rootOf.get(t.of) ?? t.of;
        (TWINS_OF.get(root) ?? TWINS_OF.set(root, []).get(root)!).push(t.id);
        rootOf.set(t.id, root);
        twinIns.push({ id: t.id, params: t.params, body: t.body, loop: [] });
        C.ON_STACK.add(t.id);
        if (C.REPORTING) report("frames", name_id("$", t.of), `applied, ${t.calls} call${t.calls === 1 ? "" : "s"} that name${t.calls === 1 ? "s" : ""} its depth: a twin that calls itself on the machine stack`);
      }
    }
    // a twin is declared inline as a def is, by its body's weight: it is given after its def, so a call of it from
    // a def given later can be inlined
    const at = new Map<Name, number>();
    for (const [k] of reachableDefs) for (const d of [k, ...(TWINS_OF.get(k) ?? [])]) at.set(d, at.size);
    const refs = new Map<Name, number>();
    const caller = new Map<Name, Name>();
    const forward = new Set<Name>();
    const calls = (from: Name, n: Node): void => {
      if (n.$ === "Call" && TWINS.has(n.def)) {
        refs.set(n.def, (refs.get(n.def) ?? 0) + 1);
        caller.set(n.def, from);
        if ((at.get(n.def) ?? 0) >= (at.get(from) ?? 0)) forward.add(n.def);
      }
      children(n).forEach((c) => calls(from, c));
    };
    for (const d of [...ins, ...twinIns]) calls(d.id, d.body);
    const twinInline: InlineIn[] = twinIns.map((t) => ({ id: t.id, body: t.body, loop: t.loop, refs: refs.get(t.id) ?? 0, forward: forward.has(t.id), ...(C.ON_STACK.has(t.id) ? { stack: true } : {}), ...(caller.has(t.id) ? { caller: caller.get(t.id)! } : {}) }));
    // which defs are declared inline, on the same bodies
    C.INLINE = decide(
      [...ins.map((d): InlineIn => ({ id: d.id, body: d.body, loop: d.loop, refs: refCount.get(d.id) ?? 0, forward: C.NO_INLINE.has(d.id), ...(lastCaller.has(d.id) ? { caller: lastCaller.get(d.id)! } : {}) })), ...twinInline].sort(
        (a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0),
      ),
      // a module of an image is counted as the unit it is when it is emitted alone
      C.IMAGE ? (d: Name) => (C.IMAGE!.mods.get(C.IMAGE!.owner.get(d) ?? "")?.defs ?? 0) > HUGE_UNIT_DEFS : reachableDefs.length > HUGE_UNIT_DEFS,
      LIMITS,
      { pick: (n) => n.$ === "Prim" && n.op === P.if, first: (n) => n.$ === "Prim" && (n.op === P.and || n.op === P.or) },
    );
    if (process.env.BEND_EMIT_INLINE_LOG) appendFileSync(process.env.BEND_EMIT_INLINE_LOG, twinInline.map((d) => [name_id("$", d.id), C.INLINE.size.get(d.id), C.INLINE.exp.get(d.id), C.INLINE.inline.has(d.id), C.INLINE.single.has(d.id), d.forward, d.loop.length, d.refs, C.INLINE.kept.has(d.id) ? "kept" : "", (C.INLINE.takes.get(d.id) ?? []).map((k) => name_id("$", k)).join(",")].join("\t") + "\n").join(""));
    if (process.env.BEND_EMIT_INLINE_LOG) appendFileSync(process.env.BEND_EMIT_INLINE_LOG, [...C.INLINE.full].map(([k, w]) => `full\t${name_id("$", k)}\t${w}\t${C.INLINE.takes.get(k)!.length}\n`).join(""));
    if (process.env.BEND_EMIT_INLINE_LOG)
      appendFileSync(process.env.BEND_EMIT_INLINE_LOG, ins.map((d) => [name_id("$", d.id), C.INLINE.size.get(d.id), C.INLINE.exp.get(d.id), C.INLINE.inline.has(d.id), C.INLINE.single.has(d.id), C.NO_INLINE.has(d.id), d.loop.length].join("\t") + "\n").join(""));
  }
  // lower every def before turning recursive calls into loops
  C.INLINE_FNS = new Set();
  C.INLINE_ALL = new Set([...C.INLINE.inline, ...C.INLINE.kept].map((k) => name_id("$", k)));
  C.LITS_TABLES = new Map();
  const rawDefKeys: Name[] = [];
  for (const [k] of reachableDefs) {
    for (const d of [k, ...(TWINS_OF.get(k) ?? [])]) {
      // a def is lowered for the module it is written in: the lowering keeps the text of what it binds
      if (C.IMAGE) C.IMAGE.at = C.IMAGE.owner.get(d)!;
      if (cl_def(d)) rawDefKeys.push(d);
    }
  }
  if (C.IMAGE) C.IMAGE.at = null;
  reportPicks(reachableDefs.map(([k]) => k));
  reportNotes(reachableDefs.flatMap(([k]) => (C.PASS_NOTES.has(k) ? [[name_id("$", k), C.PASS_NOTES.get(k)]] : [])));
  // each def's body is the machine-phase node of the last round
  C.UNIT.phase = "machine";
  unitCheck();
  loopsCl(rawDefKeys);
  // An image has every def of Base, called or not: what counts for the pass is what a module's defs can reach.
  const reached = new Set<Name>();
  if (C.IMAGE) {
    const reach = (k: Name): void => {
      if (reached.has(k) || !C.FL.srcs.has(k)) return;
      reached.add(k);
      const tld = tld_of(k);
      if (fun_runs(tld)) term_any(fun_of(k).h!, (s) => (s.$ === "Ref" && !intr_of(s.k) && reach(s.k), false));
    };
    for (const k of C.FL.srcs) if (k.includes(":")) reach(k);
  }
  const reuseTwins = reuseCells(rawDefKeys, reachableDefs.map(([k]) => k).filter((k) => !C.IMAGE || reached.has(k)));
  tailsCl([...rawDefKeys, ...reuseTwins.values()].map(headOf));
  const textMods: string[] = []; // in an image, the module of each text
  const rawDefTexts = rawDefKeys.flatMap((k) => {
    if (C.IMAGE) C.IMAGE.at = C.IMAGE.owner.get(k)!;
    const texts = [showDef(headOf(k))];
    const twin = reuseTwins.get(k);
    if (twin !== undefined) texts.push(showDef(headOf(twin)));
    // A maker and its twin see the same earlier inline defs.
    if ((C.INLINE.inline.has(k) || C.INLINE.kept.has(k)) && !C.DUP_STUBS.has(k)) C.INLINE_FNS.add(name_id("$", k));
    if (twin !== undefined && C.INLINE.inline.has(twin)) C.INLINE_FNS.add(name_id("$", twin));
    for (let i = 0; i < texts.length; i++) textMods.push(C.IMAGE?.at ?? "");
    return texts;
  });
  if (C.IMAGE) C.IMAGE.at = null;
  const defTexts = rawDefTexts;
  const stem = path.basename(corePath, ".bend");

  // One file: a package, its data types, its defs and its public entries. An image has one for each module (at: the
  // module, adts: its own data types); a program has one (at: null).
  const writeUnit = (u: { at: string | null; rootOuts: Name[]; defTexts: string[]; pkgName: string; lispPath: string; header: string; adts: Name[] }) => {
  if (C.IMAGE) C.IMAGE.at = u.at;

  // Also ensure any ADT referenced in public wrapper signatures is emitted.
  // (Base has no public functions: a core calls Base's by their own symbols)
  const rootOuts = u.rootOuts;
  for (const k of rootOuts) {
    const { live, ret } = fun_of(k);
    live.forEach(([, , A]) => clTypeOf(A, true));
    clTypeOf(ret, true);
  }

  // Emit defstructs and sum-type deftypes for all used non-native ADTs
  const structLines: string[] = [];
  const deftypeLines: string[] = [];
  const exportSyms = new Set<string>();
  const shadowSyms = new Set<string>();
  const emittedTags = new Set<string>();
  const usedAdts = new Set<Name>(u.at === null ? C.FL.usedAdts : u.adts);

  // Symbols in the function namespace (runtime, constructors, predicates,
  // accessors, public defuns): a public function must not take one of these.
  const funSyms = new Set<string>([...CL_RUNTIME_SYMBOLS, ...FWD_RUNTIME_SYMBOLS]);
  const registerFun = (s: string) => {
    funSyms.add(s);
    registerSym(s);
  };
  const registerSym = (s: string) => {
    if (CL_LOCKED_SYMBOLS.has(s)) {
      shadowSyms.add(s);
    } else {
      exportSyms.add(s);
    }
  };

  // First pass over used constructors: collect all parent ADTs so all their
  // constructors are emitted before `(deftype <adt> '(or ...))`.
  for (const ck of u.at === null ? C.FL.usedCtrs : []) {
    const ctr = C.FL.book.ctrs[ck];
    if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f] && !RUNTIME_BUILTINS.has(ctr.f)) {
      usedAdts.add(ctr.f);
    }
  }
  // The types a host needs for the arguments and results of the public functions, after those the code uses.
  // With interfaces each module defines its own types, and a type of another module is not looked up for this.
  for (const k of u.at !== null ? [] : rootOuts) {
    const h = headOf(k);
    for (const p of h.params) reachTy(p.v.ty);
    reachTy(h.ret);
  }
  if (u.at === null) for (const k of C.FL.usedAdts) usedAdts.add(k);
  const ctrs = u.at === null ? C.FL.usedCtrs : new Set<Name>();
  for (const adtName of usedAdts) {
    const adt = tld_of(adtName);
    if (adt?.$ === "ADT") {
      for (const c of adt.c) ctrs.add(c.k);
    }
  }

  for (const ck of ctrs) {
    if (isBuiltinCtr(ck) || emittedTags.has(ck)) continue;
    emittedTags.add(ck);

    const ctr = C.FL.book.ctrs[ck];
    const flds = ctr_live(ctr);
    const sym = ctorName(ck);
    const slots = flds.map(([, f, A]) => ({
      name: clSlotSym(f),
      ty: clTypeOf(A, false),
    }));


    if (slots.length === 0) {
      structLines.push(
        `(defstruct (${sym} (:constructor make-${sym} ()) (:copier nil)))`,
        `(declaim (type ${sym} +${sym}+))`,
        `(defparameter +${sym}+ (make-${sym}))`,
      );
      registerSym(sym);
      registerFun(`make-${sym}`);
      registerFun(`${sym}-p`);
      registerSym(`+${sym}+`);
    } else {

      const slotNames = slots.map((s) => s.name);
      const twice = slotNames.findIndex((s, i) => slotNames.indexOf(s) !== i);
      if (twice >= 0) {
        const same = flds.filter(([, f]) => clSlotSym(f) === slotNames[twice]).map(([, f]) => f);
        die(`constructor ${ck}: fields ${same.join(" and ")} get one slot name, ${slotNames[twice]} (a Lisp symbol does not tell upper case from lower); rename one`);
      }
      const slotDefs = slots
        .map((s) => {
          // Only attach :type when the default initform satisfies the type or when
          // the type is a built-in scalar/list/string type.
          const init = clSlotDefault(s.ty);
          const typeSpec = slotDeclared(s.ty) ? ` :type ${s.ty}` : "";
          return `  (${s.name} ${init}${typeSpec}${C.REUSED.has(ck) ? "" : " :read-only t"})`;
        })
        .join("\n");
      // SBCL calls a structure's constructor out of line unless it is declared inline.
      structLines.push(
        `(declaim (inline make-${sym}))`,
        `(defstruct (${sym} (:constructor make-${sym} (${slotNames.join(" ")})) (:copier nil))\n${slotDefs})`,
      );
      registerSym(sym);
      registerFun(`make-${sym}`);
      registerFun(`${sym}-p`);
      for (const s of slots) registerFun(`${sym}-${s.name}`);
    }
  }

  for (const adtName of usedAdts) {
    const adt = tld_of(adtName);
    if (adt?.$ !== "ADT" || adt.c.length === 0) continue;
    const adtSym = typeName(adtName);
    const ctrSyms = adt.c.map((c) => ctorName(c.k));
    if (!ctrSyms.includes(adtSym)) {
      deftypeLines.push(`(deftype ${adtSym} () '(or ${ctrSyms.join(" ")}))`);
      registerSym(adtSym);
    }
  }

  // Emit public wrapper functions for root-module defs (no ":" namespace)
  const pubLines: string[] = [];
  const pubName: Record<Name, string> = {};
  const pubDef = new Map<string, Name>();
  for (const k of rootOuts) {
    const { live, ret } = fun_of(k);
    const ps = live.map((_, i) => `a${i}`);
    const pubParamTypes = live.map(([, , A]) => clTypeOf(A, true));
    const pubRetType = clTypeOf(ret, true);
    const ins = live.map(([, , A], i) => host_in(A, ps[i]));
    const internal = fnSym(k);
    const bare = k.slice(k.indexOf(":") + 1); // the def's name in its module
    const call = ins.length === 0 ? `(${internal})` : `(${internal} ${ins.join(" ")})`;
    let body = host_out(ret, call);
    if (C.ARENA) {
      let why: string | null = null;
      for (const [, n, A] of live) {
        const w: string | null = why ? null : arenaBar(A, true);
        if (w) why = `parameter ${n} holds ${w}`;
      }
      if (!why) {
        const w = arenaBar(ret, false);
        if (w) why = `the result holds ${w}`;
      }
      C.ARENA_REPORT.push([k, why]);
      if (!why) {
        // The arguments are checked and converted before the arena is entered: a
        // call that ends in an error there costs no arena. arena-call hands back
        // strings flat, so the arena's arm needs no host_out.
        const xs = ins.map((e, i) => (e === ps[i] ? e : `x${i}`));
        const binds = ins.flatMap((e, i) => (e === ps[i] ? [] : [`(x${i} ${e})`]));
        const inner = `(${[internal, ...xs].join(" ")})`;
        const arms = [
          "(if (arena-idle-p)",
          `      (flet ((run () ${inner}))`,
          "        (declare (dynamic-extent #'run))",
          "        (arena-call #'run))",
          `      ${host_out(ret, inner)})`,
        ].join("\n");
        body = binds.length ? `(let (${binds.join(" ")})\n    ${arms})` : arms;
      }
    }
    body = f32Entry(k, body);

    const taken = (s: string) => funSyms.has(s) || CL_LOCKED_SYMBOLS.has(s);
    // Avoid shadowing CL symbols or clobbering runtime/struct functions:
    // try kebab, exact, raw Bend name, then bend-prefixed variants.
    const baseCands = [clPublicSym(bare), clExactSym(bare), bare.toLowerCase()];
    const cands = [...baseCands, ...baseCands.map((s) => `bend-${s}`)];
    let kebab = cands.find((s) => !taken(s));
    if (!kebab) {
      const stem = `bend-${clPublicSym(bare)}`;
      for (let i = 2; !kebab; i++) {
        const cand = `${stem}-${i}`;
        if (!taken(cand)) kebab = cand;
      }
    }
    const exact = taken(clExactSym(bare)) ? kebab : clExactSym(bare);
    pubName[k] = kebab;
    pubDef.set(kebab, k).set(exact, k);
    const ftypeSpec = `(function (${pubParamTypes.join(" ")}) (values ${pubRetType} &optional))`;
    pubLines.push(
      `(declaim (ftype ${ftypeSpec} ${kebab}))`,
      `(defun ${kebab} (${ps.join(" ")})\n  ${body})\n`,
    );
    registerFun(kebab);
    if (exact !== kebab) {
      pubLines.push(
        `(declaim (ftype ${ftypeSpec} ${exact}))`,
        `(defun ${exact} (${ps.join(" ")})\n  (${kebab} ${ps.join(" ")}))\n`,
      );
      registerFun(exact);
    }
  }

  const pkgName = u.pkgName;
  const exportsList = [...exportSyms].sort().map((s) => `   #:${s}`).join("\n");
  const defpkgClauses = [
    C.RUNTIME_PKG ? `  (:use #:cl #:${C.RUNTIME_PKG})` : `  (:use #:cl)`,
    ...(shadowSyms.size > 0 ? [`  (:shadow ${[...shadowSyms].sort().map((s) => `#:${s}`).join(" ")})`] : []),
    ...(exportSyms.size > 0 ? [`  (:export`, exportsList, `   )`] : []),
  ];
  defpkgClauses[defpkgClauses.length - 1] += ")";

  // in an image a defun has its name in its module: the origin is its flat name's
  const resolve = originResolver(seen, pubDef);
  const origin = u.at === null ? resolve : (name: string) => resolve(imageFlat(name));
  const origins = new Map<string, Origin>();
  // a table is a global of the file whose defs read it
  const tables = [...C.LITS_TABLES].filter(([name]) => u.at === null || u.defTexts.some((t) => t.includes(name))).map(([, t]) => t);

  const lisp = [
    u.header,
    `(defpackage #:${pkgName}`,
    ...defpkgClauses,
    ``,
    `(in-package #:${pkgName})`,
    ``,
    ...(C.RUNTIME_PKG ? debugRuntimeCheck(pkgName) : [`; ---- Runtime ----`, clRuntime(), ...(C.FWD_USED ? [``, CL_FWD_RUNTIME] : []), ``]),
    `; ---- Data Structures ----`,
    ...structLines,
    ...deftypeLines,
    ``,
    ...(tables.length > 0 ? [`; ---- Tables ----`, ...tables] : []),
    `; ---- Compiled Definitions ----`,
    ...originLines(u.defTexts, origin, origins),
    `; ---- Public Exports ----`,
    ...originLines(pubLines, origin, origins),
  ].join("\n");

  const lispPath = u.lispPath;
  fs.mkdirSync(path.dirname(lispPath), { recursive: true });
  fs.writeFileSync(lispPath, lisp);
  writeOriginMap(lispPath, pkgName, origins);
  return { lispPath, exportSyms, pubName, emittedTags, usedAdts, origin: resolve };
  };
  const BASE_HEADER = pruneBase
    ? `;;;; Generated by bend-emit-cl: Base's data types and functions reached by this image. Do not edit; rebuild.`
    : `;;;; Generated by bend-emit-cl: Base's data types and functions, the same to every emitted core. Do not edit; rebuild.`;
  let out: ReturnType<typeof writeUnit> | null = null;
  const names: Names = { runtime: { package: C.RUNTIME_PKG!, file: "runtime.lisp" }, modules: [] };
  if (image) {
    const im = C.IMAGE!;
    const files = new Map<string, string>([["", image.base.file.replace(/\.lisp$/, "")], ...image.modules.map((m): [string, string] => [m.id, m.id])]);
    const sources = new Map(image.modules.map((m) => [m.id, m.source]));
    if (pruneBase) {
      // Collect every Base ADT needed by compiled defs, public module signatures,
      // emitted module ADTs, and transitively by their constructor fields and type arguments.
      for (const ck of C.FL.usedCtrs) {
        const ctr = C.FL.book.ctrs[ck];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f] && !RUNTIME_BUILTINS.has(ctr.f)) {
          C.FL.usedAdts.add(ctr.f);
        }
      }
      for (const k of outs) {
        if (tld_of(k)?.b || k.includes("~")) continue;
        const h = headOf(k);
        for (const p of h.params) reachTy(p.v.ty);
        reachTy(h.ret);
        const { live, ret } = fun_of(k);
        live.forEach(([, , A]) => clTypeOf(A, true));
        clTypeOf(ret, true);
      }
      for (const k of Object.keys(C.FL.book.tlds)) {
        const t = C.FL.book.tlds[k];
        if (t?.$ === "ADT" && !t.b && t.c.length > 0 && !CL_OPTIMIZED[k] && !WORDS[k]) {
          reachTy({ k: "adt", id: k, args: [] });
        }
      }
      for (const adt of [...C.FL.usedAdts]) {
        reachTy({ k: "adt", id: adt, args: [] });
      }
    }
    for (const [id, mod] of im.mods) {
      const adts = Object.keys(C.FL.book.tlds).filter((k) => {
        const t = C.FL.book.tlds[k];
        return t?.$ === "ADT" && t.c.length > 0 && !CL_OPTIMIZED[k] && !WORDS[k] && (id === "" ? isBaseData(k, "type") && (!pruneBase || C.FL.usedAdts.has(k)) : !t.b && keyModule(k) === id);
      });
      out = writeUnit({
        at: id,
        rootOuts: id === "" ? [] : outs.filter((k) => !tld_of(k)?.b && !k.includes("~") && keyModule(k) === id),
        defTexts: rawDefTexts.filter((_, i) => textMods[i] === id),
        pkgName: mod.pkg,
        lispPath: path.join(path.resolve(outDir), `${files.get(id)!}.lisp`),
        header: id === "" ? BASE_HEADER : `;;;; Generated by bend-emit-cl from ${path.basename(sources.get(id)!)}. Do not edit; rebuild.`,
        adts,
      });
      // the names of this module, as its own file writes them
      const bare = (k: Name): string => (k.includes(":") ? k.slice(k.indexOf(":") + 1) : k);
      const table = (keys: Iterable<Name>, sym: (k: Name) => string) => Object.fromEntries([...keys].sort().map((k) => [bare(k), sym(k)]));
      names.modules.push({
        id: id === "" ? "base" : id,
        file: `${files.get(id)!}.lisp`,
        package: mod.pkg,
        source: id === "" ? "Base" : sources.get(id)!,
        pubs: table(Object.keys(out.pubName), (k) => out!.pubName[k]!),
        ctors: table(out.emittedTags, (k) => ctorName(k)),
        types: table([...out.usedAdts].filter((k) => { const adt = tld_of(k); return adt?.$ === "ADT" && adt.c.length > 0; }), (k) => typeName(k)),
      });
    }
    im.at = null;
    fs.writeFileSync(path.join(path.resolve(outDir), NAMES_FILE), JSON.stringify(names, null, 1) + "\n");
  } else {
    out = writeUnit({
      at: null,
      rootOuts: outs.filter((k) => !k.includes(":")),
      defTexts,
      pkgName: pkgOverride ?? `bend.${stem === "core" ? path.basename(path.dirname(fullPath)) : stem}`,
      lispPath: path.join(path.resolve(outDir), `${stem}.lisp`),
      header: `;;;; Generated by bend-emit-cl from ${path.basename(corePath)}. Do not edit; rebuild.`,
      adts: [],
    });
  }
  const { exportSyms, pubName, origin } = out!;
  const lispPath = image ? path.resolve(outDir) : out!.lispPath;
  const reportOut = reportLines(wanted, origin);
  C.REPORT = [];
  C.REPORTING = false;
  return { lispPath, exports: image ? [] : [...exportSyms].sort(), pub: image ? {} : pubName, report: reportOut };
}

/** Emit every module of the manifest into its own file under outDir, <id>.lisp, and Base into the file the manifest names. */
export async function emitImage(manifestFile: string, outDir: string, opts?: { report?: readonly string[]; debug?: boolean; arena?: boolean; pruneBase?: boolean }): Promise<{ dir: string; files: number; report: string[] }> {
  const image = manifestRead(manifestFile);
  const was = C.RUNTIME_PKG;
  C.RUNTIME_PKG = image.runtime;
  try {
    const res = await emitCl(manifestFile, outDir, undefined, { ...opts, image });
    // the runtime, which every file of the image uses
    const runtime = path.join(res.lispPath, "runtime.lisp");
    fs.writeFileSync(runtime, runtimeFile(image.runtime));
    writeOriginMap(runtime, image.runtime, new Map());
    return { dir: res.lispPath, files: image.modules.length + 2, report: res.report };
  } finally {
    C.RUNTIME_PKG = was;
    C.IMAGE = null;
  }
}

// The report's lines for the passes asked for, in REPORT_PASSES order, each pass's lines in
// the order it recorded them. A reference to a defun becomes its Bend def; a name that is
// no defun's stays as it is.
function reportLines(passes: readonly string[], origin: (name: string) => Origin): string[] {
  const def = (name: string): string => {
    try {
      return origin(name).def;
    } catch {
      return name;
    }
  };
  const refs = (t: string): string => t.replace(new RegExp(`${REPORT_REF}([^${REPORT_REF}]*)${REPORT_REF}`, "g"), (_, n: string) => def(n));
  return REPORT_PASSES.filter((p) => passes.includes(p)).flatMap((p) =>
    C.REPORT.filter((r) => r.pass === p).map((r) => `${p} ${def(r.fn)} [${r.fn}]: ${refs(r.text)}`),
  );
}

// ---- Command Line ----

function cliHelp(): string {
  return [
    "usage: bend-emit-cl <core.bend> <outdir> [options]",
    "       bend-emit-cl --image <manifest> <outdir> [--prune-base] [--report [<passes>]] [--arena] [--debug]",
    "",
    "Compile a pure Bend 2 core into a standalone, typed Common Lisp file.",
    "",
    "Options:",
    "  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)",
    "  --image <manifest>      Emit every module the manifest names in one run, each into <outdir>/<id>.lisp in its own",
    "                          package, with Base, the runtime (runtime.lisp) and the names of it all (NAMES.json)",
    "  --prune-base            With --image, emit into Base only the data types and functions reached by the",
    "                          manifest's modules (or set base.prune in the manifest)",
    "  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;",
    "                          default: all of pairs, reuse, build, fwd, rebuild, frames, pick, peel, loop, sink):",
    "                          whether the pass applied, or what stopped it",
    "  --arena                 Run each public function in an arena (SBCL), where its types allow it",
    "  --debug                 Compile for tracing a failure back to Bend: safety 3, debug 2, speed 1, every",
    "                          pass as without it",
    "  -V, --version           Print tool and pinned Bend version",
    "  -h, --help              Show this help text",
    "",
    "Environment:",
    "  BEND_LIB                BendHub package cache directory (default ~/.bend/lib)",
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let pkg: string | undefined;
  let reportPasses: string[] | null = null;
  // a word after --report taken for the core or the output directory
  let afterReport: string | null = null;
  // A report's pass list: a usage error, exit 2, when it names a pass the report does not know.
  const passList = (s: string): string[] => {
    const ps = s.split(",");
    const bad = ps.filter((p) => !(REPORT_PASSES as readonly string[]).includes(p));
    if (bad.length > 0) {
      console.error(`--report: unknown pass ${bad.join(", ")} (known: ${REPORT_PASSES.join(", ")})`);
      process.exit(2);
    }
    return ps;
  };
  let arena = false;
  let debug = false;
  let pruneBase = false;
  let imageFile: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      console.log(cliHelp());
      process.exit(0);
    } else if (a === "-V" || a === "--version") {
      const pkgJsonPath = new URL("../package.json", import.meta.url);
      const version = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")).version;
      const bendVer = fs.readFileSync(BEND_VERSION_FILE, "utf8").trim();
      console.log(`bend-emit-cl ${version} (bend ${bendVer})`);
      process.exit(0);
    } else if (a === "--package") {
      if (i + 1 >= args.length) die("--package requires an argument");
      pkg = args[++i];
    } else if (a === "--image") {
      if (i + 1 >= args.length) die("--image requires a manifest file");
      imageFile = args[++i];
    } else if (a === "--prune-base") {
      pruneBase = true;
    } else if (a === "--report") {
      // the next argument is the pass list when it is one: names joined by commas, at
      // least one known or more than one; else the core or the output directory
      const next = args[i + 1];
      const names = next !== undefined && /^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$/.test(next) ? next.split(",") : [];
      if (names.length > 1 || names.some((p) => (REPORT_PASSES as readonly string[]).includes(p))) reportPasses = passList(args[++i]);
      else {
        reportPasses = [...REPORT_PASSES];
        if (names.length === 1) afterReport = next;
      }
    } else if (a.startsWith("--report=")) {
      reportPasses = passList(a.slice("--report=".length));
    } else if (a === "--arena") {
      arena = true;
    } else if (a === "--debug") {
      debug = true;
    } else if (a.startsWith("-")) {
      die(`unknown option: ${a}`);
    } else {
      pos.push(a);
    }
  }
  if (imageFile !== undefined) {
    if (pos.length !== 1 || pkg !== undefined) die("--image <manifest> takes an output directory, and no core or --package");
    try {
      const res = await emitImage(imageFile, pos[0]!, { debug, arena, pruneBase, report: reportPasses ?? [] });
      console.log(`wrote ${res.files} files to ${res.dir}`);
      if (arena) {
        console.log(`arena: ${C.ARENA_REPORT.filter(([, why]) => !why).length} of ${C.ARENA_REPORT.length} public functions`);
        for (const [k, why] of C.ARENA_REPORT) if (why) console.log(`arena: ${k} stays on the heap: ${why}`);
      }
      for (const l of res.report) console.log(l);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    process.exit(0);
  }
  if (pruneBase) die("--prune-base is only for --image (a standalone core already emits only what it reaches)");
  const [core, out] = pos;
  // one argument too many, the word after --report among them: a pass name misspelt
  if (pos.length === 3 && afterReport !== null && pos.includes(afterReport)) passList(afterReport);
  if (!core || !out || pos.length > 2) {
    console.error("usage: bend-emit-cl <core.bend> <outdir> [--package <pkg>] [--report [<passes>]] [--arena] [--debug]");
    process.exit(2);
  }
  try {
    const res = await emitCl(core, out, pkg, { arena, report: reportPasses ?? [], debug });
    console.log(`wrote ${res.lispPath} (${res.exports.length} exported symbols)`);
    if (arena) {
      console.log(`arena: ${C.ARENA_REPORT.filter(([, why]) => !why).length} of ${C.ARENA_REPORT.length} public functions`);
      for (const [k, why] of C.ARENA_REPORT) if (why) console.log(`arena: ${k} stays on the heap: ${why}`);
    }
    for (const l of res.report) console.log(l);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
