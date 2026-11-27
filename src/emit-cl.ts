#!/usr/bin/env bun
// bend-emit-cl: compile a pure Bend 2 core directly from its checked Book
// (HTerm) into a standalone, statically typed Common Lisp file (.lisp).
//
// Pipeline: .bend -> Bend.book_load / Bend.book_valid (vendor/bend/bend2/bend.ts) -> HTerm -> .lisp

import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { C } from "./context.ts";
import { CL_FWD_RUNTIME, FWD_RUNTIME_SYMBOLS } from "./codegen/forward-string-runtime.ts";
import { BEND_VERSION_FILE, CL_RUNTIME_SYMBOLS, DEBUG_MARK, POLICY, POLICY_DEBUG, NAMES_FILE, fnSym, namesLoad, imageFlat, imageNew, isBaseData, keyModule, clExactSym, clPublicSym, clRuntime, clSlotSym, ctorName, isBuiltinCtr, name_id, runtimeFile, typeName } from "./codegen/naming.ts";
import type { Names } from "./codegen/naming.ts";
import { imageLoad, manifestRead } from "./frontend/load.ts";
import type { Manifest } from "./frontend/load.ts";
import { file_book } from "./frontend/reach.ts";
import { ctr_live, done_live, fun_of, fun_runs, intr_of, isIOType, tld_of } from "./frontend/terms.ts";
import { arenaBar, clSlotDefault } from "./lower/arena.ts";
import { slotDeclared } from "./codegen/naming.ts";
import { f32Entry } from "./codegen/f32-entry.ts";
import { host_in, host_out } from "./codegen/host-conversions.ts";
import { CL_LOCKED_SYMBOLS } from "./codegen/locked-symbols.ts";
import { clTypeOf } from "./lower/emit.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./lower/intrinsics.ts";
import { REPORT_PASSES, REPORT_REF, file_new } from "./report.ts";
import { headOf, reachTy } from "./lower/heads.ts";
import { PIPELINE, preparePipeline } from "./pipeline.ts";
export { clSlotSym, ctorName, isBuiltinCtr, name_id, typeName } from "./codegen/naming.ts";
export { describe } from "./frontend/describe.ts";
export type { AdtD, CtorD, FnD, Ty } from "./frontend/describe.ts";
export { ctr_live, fun_of, tld_of } from "./frontend/terms.ts";
export { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./lower/intrinsics.ts";
export { REPORT_PASSES, report, reportLocal, reportRef } from "./report.ts";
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

  const state = preparePipeline(pruneBase);
  for (const stage of PIPELINE) {
    if (stage.off !== undefined && process.env[stage.off] === "0") continue;
    stage.run(state);
  }
  const { rawDefTexts, textMods } = state;
  return writeOutput({ corePath, fullPath, outDir, pkgOverride, image, pruneBase, seen, outs, wanted, rawDefTexts, textMods });
}

// One file: a package, its data types, its defs and its public entries. An image has one for each module (at: the
// module, adts: its own data types); a program has one (at: null).
function writeUnit(u: { at: string | null; rootOuts: Name[]; defTexts: string[]; pkgName: string; lispPath: string; header: string; adts: Name[] }, seen: Map<string, string | null>) {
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
  const tables = [...C.UNIT.litsTables].filter(([name]) => u.at === null || u.defTexts.some((t) => t.includes(name))).map(([, t]) => t);

  const lisp = [
    u.header,
    `(defpackage #:${pkgName}`,
    ...defpkgClauses,
    ``,
    `(in-package #:${pkgName})`,
    ``,
    ...(C.RUNTIME_PKG ? debugRuntimeCheck(pkgName) : [`; ---- Runtime ----`, clRuntime(), ...(C.UNIT.fwdUsed ? [``, CL_FWD_RUNTIME] : []), ``]),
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
}

function writeOutput(args: {
  corePath: string;
  fullPath: string;
  outDir: string;
  pkgOverride?: string;
  image: Manifest | null;
  pruneBase: boolean;
  seen: Map<string, string | null>;
  outs: Name[];
  wanted: readonly string[];
  rawDefTexts: string[];
  textMods: string[];
}) {
  const { corePath, fullPath, outDir, pkgOverride, image, pruneBase, seen, outs, wanted, rawDefTexts, textMods } = args;
  const stem = path.basename(corePath, ".bend");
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
      }, seen);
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
      defTexts: rawDefTexts,
      pkgName: pkgOverride ?? `bend.${stem === "core" ? path.basename(path.dirname(fullPath)) : stem}`,
      lispPath: path.join(path.resolve(outDir), `${stem}.lisp`),
      header: `;;;; Generated by bend-emit-cl from ${path.basename(corePath)}. Do not edit; rebuild.`,
      adts: [],
    }, seen);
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
