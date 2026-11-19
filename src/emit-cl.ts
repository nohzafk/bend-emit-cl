#!/usr/bin/env bun
// bend-emit-cl: compile a pure Bend 2 core directly from its checked Book
// (HTerm) into a standalone, statically typed Common Lisp file (.lisp).
//
// Pipeline: .bend -> Bend.book_load / Bend.book_valid (vendor/bend/bend2/bend.ts) -> HTerm -> .lisp

import * as crypto from "node:crypto";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { C } from "./context.ts";
import { CL_FWD_RUNTIME, FWD_RUNTIME_SYMBOLS, forceTypesCl, fwdCl, loopTypesCl } from "./opt/forward-string.ts";
import { peelCl, unwindCl } from "./opt/frames.ts";
import { pairCl, sh_flat } from "./opt/pairs.ts";
import { rebuildCl, rebuildCtors } from "./opt/rebuild.ts";
import { reuseCl, reuseTypes } from "./opt/reuse.ts";
import { sx_parse, sx_strict } from "./opt/strictness.ts";
import type { Sx } from "./opt/strictness.ts";
import { buildCl } from "./opt/string-builder.ts";
import { CL_RUNTIME } from "./runtime/runtime.ts";
export { CUR_VARIANTS } from "./opt/cursor.ts";
export { peelCl, unwindCl } from "./opt/frames.ts";
export { rebuildCl } from "./opt/rebuild.ts";
export type { RebuildCtor } from "./opt/rebuild.ts";

export { C };
export type { file_new };

export type HTerm = Bend.HTerm;
export type Name = Bend.Name;
type Of<K> = Extract<HTerm, { $: K }>;
type Dom = [Bend.Quant, Name, HTerm];
type Row = [HTerm, number, number, number];
type Open = { ps: Of<"Var">[]; b: HTerm };
type Native = Record<Name, { intr: string; elim?: string[]; cond?: string }>;

interface Spine {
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

interface Fun {
  n: number;
  h: HTerm | null;
  live: Dom[];
  ret: HTerm;
}

interface Scope {
  def: Name;
  fresh: Map<string, number>;
  binds: [string, string][];
}

const CLO_APPLY = "Clo~apply";
const FV0 = new Set<number>();
const PROBES: Of<"Var">[] = [];

function probe(k: Name): Of<"Var"> {
  const p = Bend.Var(k, PROBES.length) as Of<"Var">;
  PROBES.push(p);
  return p;
}

const DUMMY = probe("~");

function die(m: string): never {
  throw new Error("bend-emit-cl: " + m);
}

function memo<K, V>(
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

function graph_close<K>(set: Set<K>, edges: K[][]): Set<K> {
  const out = new Map<K, K[]>();
  edges.forEach(([a, b]) => memo(out, a, () => []).push(b));
  set.forEach((k) => out.get(k)?.forEach((b) => set.add(b)));
  return set;
}

function tpl(t: string, xs: string[]): string {
  return t.replace(/\$(\d)/g, (_, i) => xs[Number(i)]);
}

// ---- Common Lisp Intrinsics & Native Types ----

const CL_OPERATIONS: Record<string, string> = Object.setPrototypeOf(
  {
    u32_add: "(logand #xffffffff (+ $0 $1))",
    u32_sub: "(logand #xffffffff (- $0 $1))",
    u32_mul: "(logand #xffffffff (* $0 $1))",
    u32_and: "(logand $0 $1)",
    u32_or: "(logior $0 $1)",
    u32_xor: "(logxor $0 $1)",
    u32_is_eq: "(= $0 $1)",
    u32_is_ne: "(/= $0 $1)",
    u32_is_lt: "(< $0 $1)",
    u32_is_le: "(<= $0 $1)",
    u32_is_gt: "(> $0 $1)",
    u32_is_ge: "(>= $0 $1)",
    u32_div: "(if (= $1 0) 0 (values (truncate $0 $1)))",
    u32_mod: "(if (= $1 0) $0 (rem $0 $1))",
    u32_inc: "(logand #xffffffff (1+ $0))",
    u32_shl: "(logand #xffffffff (ash $0 1))",
    u32_shr: "(ash $0 -1)",
    u32_shln: "(if (>= $1 32) 0 (logand #xffffffff (ash $0 $1)))",
    u32_shrn: "(if (>= $1 32) 0 (ash $0 (- $1)))",
    u32_not: "(logand #xffffffff (lognot $0))",
    u32_is_zero: "(= $0 0)",
    u32_cmp: "(cmp-new $0 $1)",
    u32_to_f32: "(coerce $0 'single-float)",
    f32_from_nat: "(coerce $0 'single-float)",
    u32_to_nat: "$0",
    u32_from_nat: "(logand #xffffffff $0)",
    f32_add: "(f32-round (+ $0 $1))",
    f32_sub: "(f32-round (- $0 $1))",
    f32_mul: "(f32-round (* $0 $1))",
    f32_div: "(f32-round (f32-div $0 $1))",
    f32_neg: "(- $0)",
    f32_is_eq: "(f32-eq $0 $1)",
    f32_is_ne: "(f32-ne $0 $1)",
    f32_is_lt: "(f32-lt $0 $1)",
    f32_is_le: "(f32-le $0 $1)",
    f32_is_gt: "(f32-gt $0 $1)",
    f32_is_ge: "(f32-ge $0 $1)",
    f32_sqrt: "(f32-sqrt $0)",
    f32_exp: "(f32-round (exp $0))",
    f32_log: "(f32-log $0)",
    f32_log2: "(f32-log $0 2.0f0)",
    f32_log10: "(f32-log $0 10.0f0)",
    f32_sin: "(f32-round (sin $0))",
    f32_cos: "(f32-round (cos $0))",
    f32_tan: "(f32-round (tan $0))",
    f32_asin: "(f32-asin $0)",
    f32_acos: "(f32-acos $0)",
    f32_atan: "(f32-round (atan $0))",
    f32_sinh: "(f32-round (sinh $0))",
    f32_cosh: "(f32-round (cosh $0))",
    f32_tanh: "(f32-round (tanh $0))",
    f32_floor: "(f32-round (ffloor $0))",
    f32_ceil: "(f32-round (fceiling $0))",
    f32_trunc: "(f32-round (ftruncate $0))",
    f32_abs: "(abs $0)",
    f32_atan2: "(f32-round (atan $0 $1))",
    f32_pow: "(f32-pow $0 $1)",
    f32_mod: "(f32-mod $0 $1)",
    f32_to_u32: "(if (and (not (f32-nan-p $0)) (>= $0 1.0f0) (< $0 4294967296.0f0)) (values (floor $0)) 0)",
    f32_bits: "(f32-bits $0)",
    f32_show: "(f32-show $0)",
    f32_read: "__F32_READ__",
    nat_add: "(nat-chk (+ $0 $1))",
    nat_double: "(nat-chk (+ $0 $0))",
    nat_mul: "(nat-chk (* $0 $1))",
    nat_cmp: "(cmp-new $0 $1)",
    nat_sub: "(max 0 (- $0 $1))",
    nat_is_lt: "(< $0 $1)",
    nat_min: "(min $0 $1)",
    nat_max: "(max $0 $1)",
    nat_divmod: "(nat-divmod $0 $1)",
    bool_and: "(and $0 $1)",
    bool_or: "(or $0 $1)",
    bool_xor: "(if $0 (not $1) $1)",
    string_append: "(bstr-append $0 $1)",
    string_contains: "(bstr-contains $0 $1)",
    string_eq: "(bstr-eq $0 $1)",
    string_length: "(bstr-length $0)",
    char_to_u32: "$0",
    u32_to_char: "$0",
    list_reverse: "(reverse $0)",
    list_append: "(append $0 $1)",
    list_length: "(length $0)",
    array_new: "(array-new $0 $1)",
    array_set: "(array-set $0 $1 $2)",
    array_get: "(array-get $0 $1)",
    array_get_unchecked: "(make-tuple $0 (aref $0 $1))",
    array_swap: "(array-swap $0 $1 $2)",
    array_size: "(make-tuple $0 (length $0))",
    array_clone: "(make-tuple $0 (copy-seq $0))",
  },
  null,
);

export const CL_OPTIMIZED: Record<Name, Native> = Object.setPrototypeOf(
  {
    Bool: {
      False: { intr: "nil", cond: "(not $0)" },
      True: { intr: "t", cond: "$0" },
    },
    List: {
      Nil: { intr: "nil", cond: "(null $0)" },
      Con: {
        intr: "(cons $0 $1)",
        elim: ["(car $0)", "(cdr $0)"],
        cond: "(consp $0)",
      },
    },
    U32: { U32: { intr: "(word-to-u32 $0)" } },
    F32: { F32: { intr: "(f32-from-bits (word-to-u32 $0))" } },
    Char: { Chr: { intr: "$0", elim: ["$0"], cond: "t" } },
    Array: {
      ALeaf: {
        intr: "(vector $0)",
        elim: ["(aref $0 0)"],
        cond: "(= (length $0) 1)",
      },
      ANode: {
        intr: "(array-node $0 $1)",
        elim: [
          "(subseq $0 0 (ash (length $0) -1))",
          "(subseq $0 (ash (length $0) -1))",
        ],
        cond: "(/= (length $0) 1)",
      },
    },
    String: {
      SNil: { intr: '""', cond: "(bstr-empty-p $0)" },
      SCon: {
        intr: "(bstr-con $0 $1)",
        elim: ["(bstr-head $0)", "(bstr-tail $0)"],
        cond: "(not (bstr-empty-p $0))",
      },
    },
  } satisfies Record<Name, Native>,
  null,
);

export const WORDS: Record<string, boolean> = Object.setPrototypeOf(
  { U32: true, F32: true, Nat: true },
  null,
);

// ADTs whose structs and CL types are built into CL_RUNTIME (not emitted).
export const RUNTIME_BUILTINS = new Set(["Sigma", "Cmp", "Word.Nil", "Word.Con"]);

const RUNTIME_ADTS = [
  "Sigma",
  "String",
  "Word.Con",
  "IO.OP",
  "Result",
  "Poll",
  "Maybe",
  "Bool",
  "Unit",
];

const OWNED = ["IO", ...RUNTIME_ADTS, "Nat", ...Object.keys(CL_OPTIMIZED)];

// ---- Compiler State per File ----


function forceType(fname: string, p: string, A: HTerm | null): void {
  const ty = clTypeOf(A, false);
  const of = C.FORCE_TYPES.get(fname)!;
  of.set(p, of.has(p) && of.get(p) !== ty ? null : ty);
}
// The Lisp parameters of each def, as named in its own body.
const DEFPARAMS = new Map<Name, string[]>();
function openAbi(k: Name): boolean {
  return Boolean(C.IFACE_DIR) && (C.EXPORTED === null || C.EXPORTED.has(k));
}
function thunkFree(k: Name, i: number): boolean {
  return !openAbi(k) && (C.LAZY.get(k)?.[i] ?? false) && (C.THUNKFREE.get(k)?.[i] ?? true);
}
function markThunked(k: Name | null, i: number, why: () => string): void {
  if (k === null) return;
  const v = C.THUNKED.get(k) ?? [];
  v[i] = true;
  C.THUNKED.set(k, v);
  const w = C.THUNK_WHY.get(k) ?? [];
  w[i] ??= why();
  C.THUNK_WHY.set(k, w);
}

// ---- Report: what an optional pass did with each candidate ----
// --report prints, for each pass it names, one line per candidate: a def that had the
// shape the pass looks for, and whether the pass applied there or which check stopped it.
//   <pass> <Bend def> [<Lisp name>]: applied[, <detail>]
//   <pass> <Bend def> [<Lisp name>]: declined: <condition>
// A pass records its lines while it runs, under the Lisp name of the defun; a text may
// name another defun as reportRef(name), which becomes that defun's Bend def when the
// report is written (reportLines), once every name has its origin. Recording changes
// nothing emitted.
export const REPORT_PASSES = ["eager", "pairs", "reuse", "build", "fwd", "rebuild", "frames", "pick", "peel"] as const;
export type ReportRec = { pass: string; fn: string; text: string };
const REPORT_REF = "\u0000";
export function reportRef(lisp: string): string {
  return `${REPORT_REF}${lisp}${REPORT_REF}`;
}
export function report(pass: string, fn: string, text: string): void {
  C.REPORT.push({ pass, fn, text });
}
function pickSeen(def: Name, key: unknown, why: string | null): void {
  if (!C.REPORTING || def === "") return;
  const m = C.PICK_SEEN.get(def) ?? new Map<unknown, string | null>();
  m.set(key, why);
  C.PICK_SEEN.set(def, m);
}
function reportPicks(defs: Name[]): void {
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

function file_new(book: Bend.Book) {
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
    // the locals emit_hold made for a value the Bend source did not name (the report says so)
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

// ---- Naming Helpers (Case-Insensitive Safe for Common Lisp) ----

function name_clean(k: string): string {
  return k.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
}

function name_local(sc: Scope, k: Name): string {
  const base = (name_clean(k).replace(/^_+/, "") || "v").toLowerCase();
  const n = sc.fresh.get(base) ?? 0;
  sc.fresh.set(base, n + 1);
  const name = `_${base}_${n}`;
  C.FL.locals.set(name, k);
  return name;
}

export function name_id(pre: string, k: string): string {
  return memo(C.FL.ids, pre + k, () => {
    const base = (pre + name_clean(k)).toLowerCase();
    let id = base;
    for (let n = 1; C.FL.taken.has(id); n++) {
      id = base + "_" + n;
    }
    C.FL.taken.add(id);
    return id;
  });
}

export function js_tag(k: Name): string {
  return k.slice(k.indexOf(":") + 1);
}

function clCtorSym(tag: string): string {
  return tag.replace(/[_.]/g, "-").toLowerCase();
}

// With --iface <dir>, every Bend module is one Lisp package, emitted once. A
// core's imports are not emitted with it: each was emitted before, and left
// its interface in <dir>, one JSON file per package. An importer reads from
// there the package and the Lisp symbol of every function (with its lazy
// parameters), constructor and data type of the module, since a module
// chooses its symbols for itself. Bend keys a name from an imported module as
// "<module>:<name>", the module path relative to the root file without
// ".bend" ("../../route/adapt/core:Route"); an interface is found by the
// absolute path of that file. Base's data types and functions have the
// interface --base writes, under the source "Base".
interface Iface {
  package: string;
  source: string;
  fingerprint?: IfaceFingerprint; // absent in interfaces written before versioning
  // f32: whether the function can reach F32 work (see F32 Traps); an interface
  // without it is read as true
  // closed: the module was emitted with --exports and the function is not in its list; no other
  // module may refer to it
  fns: Record<string, { sym: string; lazy: boolean[]; f32?: boolean; closed?: boolean }>;
  ctors: Record<string, string>;
  types: Record<string, string>;
  pubs: Record<string, string>; // the public defun of each of the module's own functions
  uses: Record<string, string[]>; // by interface source, the functions of other modules this one refers to
}
const IFACE_SCHEMA = 2;

type IfaceOptions = {
  runtimePackage: string | null;
  basePackage: string | null;
  arena?: boolean;
};
type IfaceFingerprint = {
  schema: number;
  emitter: string;
  options: IfaceOptions;
  source: string;
  imports: { source: string; hash: string }[];
};
const IFACES = new Map<string, { iface: Iface; hash: string }>();

function contentHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const BEND_VERSION_FILE = new URL("../BEND_VERSION", import.meta.url);

// Hash every TypeScript source under src/ in path order, then the Bend checker and version file.
function emitterHash(): string {
  const src = fs.readdirSync(new URL("./", import.meta.url), { recursive: true, withFileTypes: true })
    .filter((p) => p.isFile() && p.name.endsWith(".ts"))
    .map((p) => path.join(p.parentPath, p.name))
    .sort();
  const files = [...src, new URL("../vendor/bend/bend2/bend.ts", import.meta.url), BEND_VERSION_FILE];
  return contentHash(Buffer.from(files.map((p) => contentHash(fs.readFileSync(p))).join("\n")));
}

function ifaceOptions(base: boolean): IfaceOptions {
  const options: IfaceOptions = { runtimePackage: C.RUNTIME_PKG, basePackage: C.BASE_PKG };
  // Reusing a caller's heap cell can store a pointer into its arena. Base has no
  // non-parameterized linear record eligible for reuse, so it serves either mode.
  if (!base) options.arena = C.ARENA;
  return options;
}

function sourceHash(source: string): string | undefined {
  try {
    return contentHash(fs.readFileSync(source === "Base" ? Bend.BASE_BEND : source));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function checkIface(it: Iface, emit: NonNullable<typeof C.IFACE_EMIT>): void {
  const show = (v: unknown) => JSON.stringify(v) ?? "missing";
  const same = (field: string, recorded: unknown, current: unknown) => {
    if (recorded !== current) {
      die(`stale interface for ${it.package} (${it.source}): ${field}: recorded ${show(recorded)}, current ${show(current)}; emit ${it.source} again`);
    }
  };
  const fp = it.fingerprint;
  if (!fp) {
    same("fingerprint", undefined, `schema ${IFACE_SCHEMA}`);
    return;
  }
  same("schema", fp.schema, IFACE_SCHEMA);
  same("emitter", fp.emitter, emit.emitter);
  const options = ifaceOptions(it.source === "Base");
  for (const key of ["runtimePackage", "basePackage", "arena"] as const) {
    same(`options.${key}`, fp.options?.[key], options[key]);
  }
  same("source", fp.source, sourceHash(it.source));
  for (const dep of fp.imports) {
    same(`imports[${dep.source}]`, dep.hash, IFACES.get(dep.source)?.hash);
  }
}

function ifaceDir(dir: string): void {
  C.IFACE_DIR = path.resolve(dir);
  fs.mkdirSync(C.IFACE_DIR, { recursive: true });
}

function ifaceLoad(): void {
  IFACES.clear();
  if (!C.IFACE_DIR) return;
  for (const name of fs.readdirSync(C.IFACE_DIR)) {
    if (!name.endsWith(".iface.json")) continue;
    const bytes = fs.readFileSync(path.join(C.IFACE_DIR, name));
    const iface = JSON.parse(bytes.toString("utf8")) as Iface;
    IFACES.set(iface.source, { iface, hash: contentHash(bytes) });
  }
}

// BendHub's package cache, where Bend reads a "0x<hash>/<path>" module from.
const BEND_LIB = path.resolve(process.env.BEND_LIB ?? path.join(os.homedir(), ".bend", "lib"));
// The file of a module key: a hub module ("0x<hash>/<path>") is in BEND_LIB, a local one
// is relative to the root file's directory.
function moduleFile(mod: string): string {
  return /^0x[0-9a-f]+\//.test(mod) ? path.join(BEND_LIB, mod + ".bend") : path.resolve(C.ROOT_DIR, mod + ".bend");
}

// The interface of the module a key names ("<module>:<name>"), or of Base for
// one of Base's shared data types or functions; null for a name this file emits itself.
// A key is asked about as what it names there: Bend keeps constructors apart from data types
// and definitions, so a core's own type can have the name of one of Base's constructors.
type Kind = "ctor" | "type" | "def";
function ifaceOf(k: Name, kind: Kind): Iface | null {
  if (!C.IFACE_DIR) return null;
  const i = k.indexOf(":");
  const source = i >= 0 ? moduleFile(k.slice(0, i)) : baseShared(k, kind) ? "Base" : null;
  if (source === null) return null;
  const it = IFACES.get(source);
  if (!it) die(`${source} is imported and has no interface in ${C.IFACE_DIR}: emit it first`);
  if (C.IFACE_EMIT && !C.IFACE_EMIT.imports.has(source)) {
    checkIface(it.iface, C.IFACE_EMIT);
    C.IFACE_EMIT.imports.set(source, it.hash);
  }
  return it.iface;
}

// A function of an imported module or of Base: its symbol in that package and its lazy parameters.
function externFn(k: Name): { sym: string; lazy: boolean[] } | null {
  const it = ifaceOf(k, "def");
  if (!it) return null;
  const name = k.slice(k.indexOf(":") + 1);
  const fn = it.fns[name];
  if (!fn) die(`${it.package} (${it.source}) does not emit ${name}, which this core calls`);
  if (fn.closed) die(`${it.package} (${it.source}) keeps ${name} to itself, and this core calls it: ${name} is not in the export table (--exports) ${it.source} was emitted with; make the table again and emit ${it.source} again`);
  if (C.IFACE_EMIT) {
    const used = C.IFACE_EMIT.uses.get(it.source) ?? new Set<string>();
    C.IFACE_EMIT.uses.set(it.source, used.add(name));
  }
  return { sym: `${it.package}::${fn.sym}`, lazy: fn.lazy };
}

// True for what --base-package shares of Base, when this file is not Base itself: a data type,
// a constructor of one, and, with --iface, a function that runs (the runtime has the others).
function baseShared(k: Name, kind: Kind): boolean {
  if (!C.BASE_PKG || C.BASE_SELF) return false;
  if (kind === "def") {
    if (!C.IFACE_DIR || k.includes(":")) return false;
    const t = C.FL.book.tlds[k];
    // A template (x > 0) is no function; an instance of one ("List.map~3", made at the
    // arguments of one call) is the caller's, and Bend does not mark it as Base's.
    return fun_runs(t) && t.x === 0 && Boolean(t.b) && !intr_of(k);
  }
  return baseData(k, kind);
}

// True for a data type of Base, or a constructor of one, that lives in the --base-package.
function baseData(k: Name, kind: "ctor" | "type"): boolean {
  if (!C.BASE_PKG) return false;
  const adt = kind === "ctor" ? C.FL.book.ctrs[k]?.f : k;
  if (adt === undefined) return false;
  const t = C.FL.book.tlds[adt];
  return Boolean(
    t?.$ === "ADT" && t.b && !CL_OPTIMIZED[adt] && !WORDS[adt] && !["Sigma", "String", "Word.Nil", "Word.Con", "IO.OP", "Cmp"].includes(adt),
  );
}


const POLICY = "(declaim (optimize (speed 3) (safety 1) (debug 0)))";
const POLICY_DEBUG = "(declaim (optimize (speed 1) (safety 3) (debug 2)))";
// a variable only a runtime written with --debug defines, which a debug core asks for
const DEBUG_MARK = "*debug-runtime*";
const policy = (): string => (C.DEBUG ? POLICY_DEBUG : POLICY);
// the declare of a body too big for the file's policy
const hugeDecl = (): string =>
  C.DEBUG
    ? "(declare (optimize (speed 1) (safety 3) (debug 2) (compilation-speed 2)))\n  "
    : "(declare (optimize (speed 1) (safety 1) (debug 0) (compilation-speed 2)))\n  ";
// CL_RUNTIME with the policy of this run
const clRuntime = (): string => CL_RUNTIME.replace(POLICY, policy());

// The runtime as a file of its own. It exports every name it defines (a
// function, a macro, a variable, a type), found by asking the image and not
// kept as a list here, and locks the package: a core that would define one of
// those names again fails to compile and cannot change the runtime of another.
function runtimeFile(pkg: string): string {
  return [
    ";;;; Generated by bend-emit-cl: the runtime every emitted core uses. Do not edit; rebuild.",
    `(eval-when (:compile-toplevel :load-toplevel :execute)`,
    `  (when (find-package '#:${pkg}) (sb-ext:unlock-package '#:${pkg})))`,
    `(defpackage #:${pkg}`,
    "  (:use #:cl))",
    "",
    `(in-package #:${pkg})`,
    "",
    clRuntime(),
    ...(C.DEBUG ? [`(defparameter ${DEBUG_MARK} t)`] : []),
    "",
    CL_FWD_RUNTIME,
    "",
    "(eval-when (:load-toplevel :execute)",
    "  (do-symbols (s *package*)",
    "    (when (and (eq (symbol-package s) *package*)",
    "               (or (fboundp s) (boundp s) (find-class s nil)",
    "                   ;; a DEFTYPE name; VALID-TYPE-SPECIFIER-P would have the compilation unit",
    "                   ;; report every other symbol as an undefined type",
    "                   (sb-int:info :type :kind s)))",
    "      (export s *package*)))",
    "  (sb-ext:lock-package *package*))",
    "",
  ].join("\n");
}

// Ownership follows from the name. Looking at an imported declaration while
// deciding what to emit does not need that module's interface.
export function isExtern(k: Name, kind: Kind): boolean {
  return k.includes(":") ? C.IFACE_DIR !== null : baseShared(k, kind);
}

// The symbol fmt makes of constructor or type k's name, in k's package.
// Lisp names for constructors and data types, chosen once per file. A struct
// and a deftype share one namespace, and Bend keeps a name per module, so:
//   - the root module's names come first and keep their plain symbol;
//   - an imported name that is taken gets its module's stem in front
//     ("../loop/core:Out" -> loop-out);
//   - a data type whose plain symbol is a constructor of it, when that is not
//     its only constructor, or of another type, becomes <sym>-type;
//   - a symbol of the COMMON-LISP package or CL_RUNTIME gets bend- in front,
//     never shadowed, since the runtime in the same package calls the CL function.
// Largest emitted body, in characters, that is declared inline.
export const INLINE_MAX = 400;

// Constructors of Base runtime ADTs defined by CL_RUNTIME itself.
// Largest transitive expanded body size (in characters) to declare inline.
export const INLINE_EXP_MAX = 1200;
const HUGE_BODY_LEN = 8000;
export const INLINE_CALLER_MAX = 30000;
// A unit with more reachable definitions than this inlines no function referenced
// fewer than twice (its single-call lookup-table nodes); SINGLE_CALL holds those.
const HUGE_UNIT_DEFS = 3000;
// A product kind: a pair, or a record the Pair Values Pass takes apart. type: its
// Lisp type; make: its maker; acc: its readers, in the order the maker takes the
// components; leaf: per component, the piece a leaf's name gets (v$f, v$hi);
// code: per component, the piece a twin's name gets (f, s; r0, r1, ...).
export type ProdKind = { type: string; make: string; acc: string[]; leaf: string[]; code: string[] };
export const TUPLE: ProdKind = { type: "tuple", make: "make-tuple", acc: ["tuple-fst", "tuple-snd"], leaf: ["f", "s"], code: ["f", "s"] };
export const PAIR_FLAT = sh_flat(TUPLE);
// For the report: what a product of kind k is called.
export const prodNoun = (k: ProdKind): string => (k === TUPLE ? "pair" : "record");
// Per emitted function: the kind and the Lisp types of the components of each
// parameter and of the result that is a product (null where it is none), for the
// twins of the Pair Values Pass, which take or return those components apart. A
// component that is itself a product has its own components in sub.
type PairPart = { t: string; sub: PairParts };
export type PairParts = { k: ProdKind; parts: PairPart[] } | null;
const BUILTIN_CTRS = new Set(["Tuple", "LT", "EQ", "GT", "WNil", "WCon"]);
const CL_RUNTIME_SYMBOLS = new Set([
  "bend-nat", "bend-u32", "bend-cmp", "bend-word", "bend-str", "bend-string-val",
  "tuple", "make-tuple", "tuple-p", "tuple-fst", "tuple-snd",
  "lt", "make-lt", "lt-p", "+lt+",
  "eq-cmp", "make-eq", "eq-cmp-p", "eq-p", "+eq+",
  "gt", "make-gt", "gt-p", "+gt+", "cmp-new",
  "wnil", "make-wnil", "wnil-p", "+wnil+",
  "wcon", "make-wcon", "wcon-p", "wcon-head", "wcon-tail",
  "word-to-u32", "u32-to-word",
  "nat-chk", "nat-in", "nat-divmod",
  "bthunk", "make-bthunk", "bthunk-p", "bthunk-fn", "bthunk-val", "bthunk-done",
  "bforce", "bpass", "beager", "bunwind",
  "f32-round", "f32-div", "f32-bits", "f32-from-bits", "f32-read-raw", "f32-show",
  "f32-eq", "f32-ne", "f32-lt", "f32-le", "f32-gt", "f32-ge", "f32-nan-p", "ieee-floats",
  "f32-nan", "f32-sqrt", "f32-log", "f32-asin", "f32-acos", "f32-pow", "f32-mod",
  "bstr-slice", "make-bstr-slice", "bstr-slice-p", "bstr-slice-str", "bstr-slice-pos", "bstr-slice-len",
  "bstr-cat", "make-bstr-cat", "bstr-cat-p", "bstr-cat-left", "bstr-cat-right", "bstr-cat-len", "bstr-cat-flat",
  "bstr-flatten", "bstr-norm", "+ascii-strings+", "+bstr-link-min+",
  "bchar", "str-in", "bstr-empty-p", "bstr-head", "bstr-tail", "bstr-slice-tail", "bstr->string", "bstr-span",
  "bstr-store", "bstr-length", "bstr-con", "bstr-append", "bstr-eq", "bstr-contains", "bsb-con", "bsb-done",
  "array-new", "array-node", "array-set", "array-get", "array-swap", "array-get-as", "array-swap-as",
  "*use-arena*", "*arena-size*", "*arena-growth*", "*arena-extensions*",
  "arena-idle-p", "arena-obj-p", "arena-out-string", "arena-out", "arena-call", "arena-reclaim",
]);
export function isBuiltinCtr(k: Name): boolean {
  const ctr = C.FL.book.ctrs[k];
  return !!ctr && RUNTIME_BUILTINS.has(ctr.f) && BUILTIN_CTRS.has(js_tag(k));
}
function symtab() {
  if (C.SYMTAB && C.SYMTAB.fl === C.FL) return C.SYMTAB;
  const ctor = new Map<Name, string>();
  const type = new Map<Name, string>();
  const used = new Set<string>([...CL_RUNTIME_SYMBOLS, ...FWD_RUNTIME_SYMBOLS]);
  const free = (s: string) => !used.has(s) && !CL_LOCKED_SYMBOLS.has(s);
  const pickWith = (base: string, stem: string | null, ok: (s: string) => boolean) => {
    let s = base;
    if (!ok(s) && stem) s = `${stem}-${base}`;
    if (!ok(s)) s = `bend-${s}`;
    for (let i = 2; !ok(s); i++) s = `${base}-${i}`;
    return s;
  };
  const pick = (base: string, stem: string | null) => {
    const s = pickWith(base, stem, free);
    used.add(s);
    return s;
  };
  const stemOf = (k: Name) => {
    const i = k.indexOf(":");
    if (i < 0) return null;
    const parts = k.slice(0, i).split("/").filter((p) => p && p !== "." && p !== "..");
    const last = parts.at(-1) === "core" ? parts.at(-2) : parts.at(-1);
    return clCtorSym(last ?? "mod");
  };
  const keys = Object.keys(C.FL.book.ctrs).filter((k) => !isExtern(k, "ctor") && !isBuiltinCtr(k));
  keys.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  for (const k of keys) {
    const ctr = C.FL.book.ctrs[k];
    const slots = ctr_live(ctr).map(([, f]) => clSlotSym(f));
    const nullary = slots.length === 0;
    const okCtr = (s: string) =>
      free(s) &&
      free(`make-${s}`) &&
      free(`${s}-p`) &&
      (!nullary || free(`+${s}+`)) &&
      slots.every((sl) => free(`${s}-${sl}`));
    const sym = pickWith(clCtorSym(js_tag(k)), stemOf(k), okCtr);
    used.add(sym);
    used.add(`make-${sym}`);
    used.add(`${sym}-p`);
    if (nullary) used.add(`+${sym}+`);
    for (const sl of slots) used.add(`${sym}-${sl}`);
    ctor.set(k, sym);
  }
  const adts = [...new Set(keys.map((k) => C.FL.book.ctrs[k].f as Name))];
  adts.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  for (const a of adts) {
    const tld = tld_of(a);
    const own = tld?.$ === "ADT" ? tld.c.map((c) => c.k) : [];
    const base = clCtorSym(js_tag(a));
    const same = own.find((c) => ctor.get(c) === base);
    if (same && own.length === 1) type.set(a, base);
    else type.set(a, pick(used.has(base) ? `${base}-type` : base, stemOf(a)));
  }
  C.SYMTAB = { fl: C.FL, ctor, type };
  return C.SYMTAB;
}

export function typeName(k: Name): string {
  const it = ifaceOf(k, "type");
  if (it) {
    const s = it.types[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the data type ${js_tag(k)}`);
    return `${it.package}::${s}`;
  }
  const s = symtab().type.get(k) ?? clCtorSym(js_tag(k));
  const pkg = baseShared(k, "type") ? C.BASE_PKG : null;
  return pkg ? `${pkg}::${s}` : s;
}

export function ctorName(k: Name, fmt: (s: string) => string = (s) => s): string {
  const it = ifaceOf(k, "ctor");
  if (it) {
    const s = it.ctors[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the constructor ${js_tag(k)}`);
    return `${it.package}::${fmt(s)}`;
  }
  const s = fmt(symtab().ctor.get(k) ?? clCtorSym(js_tag(k)));
  const pkg = baseShared(k, "ctor") ? C.BASE_PKG : null;
  return pkg ? `${pkg}::${s}` : s;
}

export function clSlotSym(field: string): string {
  const s = field.replace(/[_.]/g, "-").toLowerCase();
  // Avoid predicate collision (`<ctor>-p`) and CL constants/specials (`t`, `nil`, `pi`, ...).
  return s === "p" || CL_LOCKED_SYMBOLS.has(s) ? `${s}-slot` : s;
}

function clPublicSym(name: string): string {
  return name.replace(/[_.]/g, "-").toLowerCase();
}

function clExactSym(name: string): string {
  return name.replace(/\./g, "-").toLowerCase();
}

// ---- Term & Type Helpers (from comp.ts) ----

export function tld_of(k: Name): Bend.TLD {
  return C.FL.book.tlds[k];
}

function dom_live([q]: Dom): boolean {
  return q.$ !== "None";
}

function op_name(k: Name): string {
  return memo(C.FL.ops, k, () => k.toLowerCase().replace(/[./]/g, "_"));
}

function intr_of(k: Name): string | undefined {
  const tld = tld_of(k);
  const it =
    tld?.$ === "Def" &&
    tld.i === undefined &&
    tld.b &&
    CL_OPERATIONS[op_name(k)];
  return it || undefined;
}

function lit_call(s: Of<"Lit">): HTerm | null {
  return s.k === "Nat" && s.v > Bend.NAT_LITERAL_MAX
    ? Bend.App(Bend.Ref("U32.to_nat"), Bend.Lit("U32", s.v))
    : null;
}

function term_force(t: HTerm): HTerm {
  const s = Bend.term_force(t);
  return s.$ !== "Lit"
    ? s
    : memo(C.FL.steps, s.k + s.v, () => lit_call(s) ?? Bend.lit_step(s));
}

function term_strip(t: HTerm): HTerm {
  return term_force(Bend.term_strip(t));
}

function term_open(t: Of<"Lam"> | Of<"Let">): Open {
  return memo(C.FL.opens, t, () => {
    const ps = (t.$ === "Lam" ? [t.k] : t.k).map(probe);
    return { ps, b: t.$ === "Lam" ? t.f(ps[0]) : t.f(ps) };
  });
}

function let_live(t: Of<"Let">): boolean[] {
  const o = term_open(t);
  return o.ps.map((p) => rest_use([o.b], p) > 0);
}

function tele_unbind(T: HTerm) {
  return memo(C.FL.teles, T, () => Bend.tele_unbind(C.FL.book, T));
}

function tele_fill(T: HTerm, xs: HTerm[]): HTerm {
  return Bend.tele_fill(C.FL.book, T, xs, Bend.ctx_nil());
}

function ty_ann(t: HTerm): HTerm | null {
  const v = term_force(t);
  return v.$ === "Ann" ? v.T : null;
}

function ty_wnf(ty: HTerm | null): HTerm | null {
  const t = ty && Bend.term_wnf(C.FL.book, ty);
  return t?.$ === "Rwt" ? ty_wnf(t.f) : t;
}

function ty_all(ty: HTerm | null): Of<"All"> {
  return Bend.tele_open(C.FL.book, ty!)!;
}

function ty_peel(tm: HTerm, ty: HTerm | null): [HTerm, HTerm | null] {
  let x = term_force(tm);
  while (x.$ === "Ann" || x.$ === "Rwt") {
    ty = x.$ === "Ann" ? x.T : ty;
    x = term_force(x.$ === "Ann" ? x.x : x.f);
  }
  return [x, ty];
}

function ty_erased_wnf(A: HTerm | null): HTerm | null {
  let cur = A;
  for (let d = 0; d < 64 && cur; d++) {
    const t = ty_wnf(cur);
    if (!t || t.$ !== "All" || t.q.$ !== "None") return t;
    cur = t.B(DUMMY);
  }
  return null;
}

export function ty_adt(A: HTerm | null): Of<"ADT"> | null {
  const t = ty_erased_wnf(A);
  return t?.$ === "ADT" ? t : null;
}

function adt_of(A: HTerm | null): Of<"ADT"> {
  return ty_adt(A)!;
}

function ctr_tail(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  const doms = (
    xs
      ? Bend.tele_unbind(C.FL.book, tele_fill(ctr.T, xs))
      : tele_unbind(ctr.T)
  ).doms;
  return doms.slice(doms.length - ctr.n);
}

export function ctr_live(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  return ctr_tail(ctr, xs).filter(dom_live);
}

function ctr_doms(ctr: Bend.Ctr, xs?: HTerm[]): HTerm[] {
  return ctr_live(ctr, xs).map(([, , A]) => A);
}

function ctr_flds(x: Of<"Ctr">): HTerm[] {
  const ds = ctr_tail(C.FL.book.ctrs[x.k]);
  return x.x.filter((_, j) => !ds[j] || dom_live(ds[j]));
}

function ctr_adt(x: Of<"Ctr">, ty: HTerm | null): [Of<"ADT">, number | null] {
  const f = C.FL.book.ctrs[x.k].f;
  if (!ty && tld_of(f).n) die("a constructor outside a datatype");
  const adt = adt_of(ty ?? Bend.ADT(f, []));
  return [
    adt,
    adt.k === "U32" || adt.k === "F32" ? Bend.u32_from_term(x, adt.k) : null,
  ];
}

function nat_peel(t: HTerm): [HTerm | null, number] {
  let s = Bend.term_strip(t);
  let n = 0;
  for (; s.$ === "Ctr" && s.k === "Succ"; n++) {
    s = Bend.term_strip(s.x.at(-1)!);
  }
  return s.$ === "Lit"
    ? [null, n + Number(s.v)]
    : s.$ === "Ctr"
      ? [null, n]
      : [s, n];
}

function term_const(t: HTerm): boolean {
  const s = Bend.term_strip(t);
  return s.$ === "Lit"
    ? lit_call(s) === null
    : s.$ === "Ctr" && memo(C.FL.ground, s, () => s.x.every(term_const));
}

function term_kids(t: HTerm): HTerm[] {
  if (t.$ === "Let") {
    const on = let_live(t);
    return [...t.v.filter((_, j) => on[j]), term_open(t).b];
  }
  if (t.$ === "App") {
    const m = term_spine(t);
    return [m.h, ...m.args];
  }
  return t.$ === "Ann"
    ? [t.x]
    : t.$ === "Lam"
      ? [term_open(t).b]
      : t.$ === "Ctr" && !term_const(t)
        ? ctr_flds(t)
        : t.$ === "Mat"
          ? [t.h, t.m]
          : t.$ === "Rwt"
            ? [t.f]
            : [];
}

function term_any(
  t: HTerm,
  p: (s: HTerm, tail: boolean) => boolean,
  tail = true,
): boolean {
  const s = term_force(t);
  if (p(s, tail)) {
    return true;
  }
  const kids = term_kids(s);
  return kids.some((x, i) =>
    term_any(
      x,
      p,
      tail &&
        (s.$ === "Let"
          ? i === kids.length - 1
          : "Ann Lam Mat Rwt".includes(s.$)),
    ),
  );
}

function term_uses(tm: HTerm): Set<number> {
  return memo(C.FL.uses, tm, () => {
    const t = term_force(tm);
    const u = new Set<number>();
    if (t.$ === "Var") u.add(t.i);
    for (const k of term_kids(t)) {
      for (const v of term_uses(k)) u.add(v);
    }
    if (t.$ === "Lam" || t.$ === "Let") {
      for (const p of term_open(t).ps) u.delete(p.i);
    }
    return u.size === 0 ? FV0 : u;
  });
}

function rest_use(rest: HTerm[], p: Of<"Var">): number {
  return rest.some((r) => term_uses(r).has(p.i)) ? 1 : 0;
}

function mat_head(t: HTerm): boolean {
  return t.$ === "Mat" || t.$ === "Efq";
}

function fun_live(x: HTerm, ty: HTerm | null): boolean {
  return mat_head(x) || (x.$ === "Lam" && ty_all(ty).q.$ !== "None");
}

function def_foreign(tld?: Bend.TLD): tld is Bend.Def & { i: string[] } {
  return tld?.$ === "Def" && tld.i !== undefined;
}

function done_live(tld?: Bend.TLD): tld is Bend.Def {
  return tld?.$ === "Def" && tld.v !== null;
}

function fun_runs(tld?: Bend.TLD): tld is Bend.Def {
  return done_live(tld) && !def_foreign(tld) && Boolean(tld.e);
}

function isIOType(ty: HTerm | null): boolean {
  let cur = ty;
  for (let d = 0; d < 64 && cur; d++) {
    const s = Bend.term_strip(cur);
    const [h] = Bend.term_unapply(s);
    if (h.$ === "Ref" && h.k === "IO") return true;
    const w = Bend.term_wnf(C.FL.book, s);
    const [wh] = Bend.term_unapply(w);
    if (wh.$ === "Ref" && wh.k === "IO") return true;
    if (wh.$ === "ADT" && wh.k === "IO.OP") return true;
    if (w.$ === "All") {
      cur = w.B(DUMMY);
      continue;
    }
    return false;
  }
  return false;
}

function def_raise(t: HTerm, left: number): number {
  const s = term_strip(t);
  if (s.$ === "Lam") {
    const b = term_open(s).b;
    return left > 0 ? def_raise(b, left - 1) : 1 + def_raise(b, 0);
  }
  if (s.$ === "Mat") {
    return Math.min(
      def_raise(s.h, left - 1 + C.FL.book.ctrs[s.k].n),
      def_raise(s.m, left),
    );
  }
  return s.$ === "Efq" ? Infinity : 0;
}

export function fun_of(k: Name): Fun {
  return memo(C.FL.funs, k, () => {
    const tld = tld_of(k);
    if (tld?.$ !== "Def") {
      return { n: 0, h: null, live: [], ret: DUMMY };
    }
    const doms = tele_unbind(tld.T).doms;
    const h = tld.e ? Bend.term_higher(tld.e) : null;
    const n =
      tld.n +
      (h === null ? 0 : Math.min(def_raise(h, tld.n), doms.length - tld.n));
    const live = doms.slice(0, n).filter(dom_live);
    const ret = tele_fill(tld.T, Array(n).fill(DUMMY));
    return { n, h, live, ret };
  });
}

function term_spine(tm: HTerm): Spine {
  return memo(C.FL.spines, tm, () => {
    const apps: Of<"App">[] = [];
    let h = tm;
    let c = term_force(tm);
    while (c.$ === "Ann" || c.$ === "App") {
      if (c.$ === "App") {
        apps.unshift(c);
        h = c.f;
      }
      c = term_force(c.$ === "App" ? c.f : c.x);
    }
    const tld = c.$ === "Ref" ? tld_of(c.k) : undefined;
    const T = tld?.$ === "Def" ? tld.T : ty_ann(h);
    const qs = T === null || apps.length === 0 ? [] : tele_unbind(T).doms;
    const live = apps.map((_, i) => i >= qs.length || dom_live(qs[i]));
    const all = apps.map((a) => a.x);
    const args = all.filter((_, i) => live[i]);
    const def = c.$ === "Ref" && !intr_of(c.k) && fun_runs(tld) ? c.k : null;
    const need = def === null ? 0 : fun_of(def).live.length;
    const m: Spine = { h, t: c, all, args, live, tld, k: null, xs: args };
    const a = apps[live.lastIndexOf(true)];
    return def !== null && args.length === need
      ? { ...m, k: def, b: (c as Of<"Ref">).b }
      : args.length > need && (def !== null || c.$ !== "Ref")
        ? { ...m, k: CLO_APPLY, xs: [a.f, a.x] }
        : m;
  });
}

function term_eta(t: HTerm, T: HTerm, n: number): HTerm {
  return n === 0
    ? t
    : Bend.Ann(
        Bend.Lam("x", 0, (y: HTerm) =>
          term_eta(Bend.App(t, y), ty_all(T).B(y), n - 1),
        ),
        T,
      );
}

function call_eta(t: HTerm): HTerm | null {
  const m = term_spine(t);
  const f = m.t.$ === "Ref" && fun_of(m.t.k);
  return !f || m.args.length >= f.live.length
    ? null
    : term_eta(t, tele_fill(m.tld!.T, m.all), f.n - m.all.length);
}

// ---- Pattern Match Compilation (from comp.ts) ----

function term_same(a: HTerm, b: HTerm, d = 1 << 29): boolean {
  const x = Bend.term_strip(a);
  const y = Bend.term_strip(b) as any;
  const key = (t: HTerm) =>
    JSON.stringify(Bend.term_lower(t, d), (k, v) =>
      k === "s" ? undefined : v?.$ === "Ann" ? Bend.term_strip(v) : v,
    );
  if (x === y || x.$ !== y.$) {
    return x === y;
  }
  if (x.$ === "Lam") {
    const v: HTerm = Bend.Var(x.k, d);
    return (
      x.k === y.k && x.q?.$ === y.q?.$ && term_same(x.f(v), y.f(v), d + 1)
    );
  }
  return x.$ === "App"
    ? term_same(x.f, y.f, d) && term_same(x.x, y.x, d)
    : x.$ === "Ctr"
      ? x.k === y.k &&
        x.x.length === y.x.length &&
        x.x.every((t, i) => term_same(t, y.x[i], d))
      : x.$ === "Mat"
        ? x.k === y.k && term_same(x.h, y.h, d) && term_same(x.m, y.m, d)
        : key(x) === key(y);
}

function mat_arms(t: HTerm) {
  const arms: [Name, HTerm][] = [];
  let end = t;
  for (let m = term_strip(end); m.$ === "Mat"; m = term_strip(end)) {
    arms.push([m.k, m.h]);
    end = m.m;
  }
  return { arms, end };
}

function arm_self(
  arm: HTerm,
  n: number,
  self: HTerm,
  back: (ps: HTerm[]) => HTerm,
): [HTerm, number] {
  const ps: Of<"Var">[] = [];
  const seen = new Map<HTerm, HTerm>();
  let tgt: HTerm | null = null;
  let tgtLen = -1;
  const target = () => {
    if (tgtLen !== ps.length) {
      tgtLen = ps.length;
      tgt = back(ps);
    }
    return tgt!;
  };
  const step = (t: HTerm, top: boolean): HTerm => {
    const s = Bend.term_force(t);
    const lam = s.$ === "Lam";
    const hd = top && lam && ps.length < n;
    if (term_const(s)) {
      return s;
    }
    if (!top && (ps.length === 0 || !ps.some((p) => term_uses(s).has(p.i)))) {
      return s;
    }
    if (s.$ === "Ctr" && ps.length) {
      const tg = target();
      if ((tg.$ !== "Ctr" || s.k === tg.k) && term_same(s, tg)) {
        return self;
      }
    }
    if (lam || s.$ === "Let") {
      const o = term_open(s);
      if (hd) ps.push(o.ps[0]);
      const b = go(o.b, hd);
      const vs = lam ? [] : s.v.map((v) => go(v, false));
      if (b === o.b && (lam || vs.every((v, j) => v === (s as Of<"Let">).v[j]))) {
        return s;
      }
      const l = (
        lam
          ? Bend.Lam(s.k, s.i, (y: HTerm) => go(s.f(y), false), s.s, s.q)
          : Bend.Let(
              s.k,
              s.i,
              vs,
              (ys: HTerm[]) => go(s.f(ys), false),
              s.s,
              s.q,
            )
      ) as Of<"Lam"> | Of<"Let">;
      C.FL.opens.set(l, { ps: o.ps, b });
      return l;
    }
    const re = (ys: HTerm[], mk: (xs: HTerm[]) => HTerm) => {
      const xs = ys.map((y) => go(y, top && s.$ === "Ann"));
      return xs.every((x, j) => x === ys[j]) ? s : mk(xs);
    };
    return s.$ === "Ann"
      ? re([s.x], ([x]) => Bend.Ann(x, s.T, s.s))
      : s.$ === "App"
        ? re([s.f, s.x], ([f, x]) => Bend.App(f, x, s.s))
        : s.$ === "Ctr"
          ? re(s.x, (xs) => Bend.Ctr(s.k, xs, s.s))
          : s.$ === "Mat"
            ? re([s.h, s.m], ([h, m]) => Bend.Mat(s.k, h, m, s.s))
            : s.$ === "Rwt"
              ? re([s.f], ([f]) => Bend.Rwt(s.e, s.p, f, s.s))
              : s;
  };
  const go = (t: HTerm, top: boolean): HTerm => {
    if (!top) {
      const c = seen.get(t);
      if (c !== undefined) return c;
    }
    const res = step(t, top);
    if (!top) seen.set(t, res);
    return res;
  };
  const out = go(arm, true);
  const b = ps.reduce(
    (t) => term_open(Bend.term_strip(t) as Of<"Lam">).b,
    out,
  );
  return ps.length < n || ps.some((p) => rest_use([b], p) > 0)
    ? [out, n]
    : [b, 0];
}

function mat_lits(x: HTerm, k: Name, self: HTerm): Row[] {
  const ws: Row[] = [];
  const back = (bits: number, val: number) => (ps: HTerm[]) => {
    let w = ps.length === 2 ? Bend.Ctr("WCon", ps) : ps[0];
    for (let i = bits - 1; i >= 0; i--) {
      w = Bend.Ctr("WCon", [
        Bend.Ctr((val >>> i) & 1 ? "True" : "False", []),
        w,
      ]);
    }
    return Bend.Ctr(k, [w]);
  };
  const walk = (
    t: HTerm,
    bits: number,
    val: number,
    cov: ((w: HTerm) => HTerm) | null,
  ) => {
    const h = mat_arms(t).arms[0]?.[1];
    if (h && bits === 32) {
      ws.push([h, bits, val, 0]);
      return;
    }
    const { arms, end } = mat_arms(h ?? t);
    const inst = (w: HTerm) =>
      (h ? (w as Of<"Ctr">).x : [w]).reduce(
        (f, a) => Bend.term_apply(f, a),
        end,
      );
    const w =
      arms.length < 2 &&
      cov &&
      (Bend.Ctr("WCon", [probe("b"), probe("t")]) as HTerm);
    const own = arms.length < 2 && !(w && term_same(cov!(w), inst(w)));
    const sub = own ? inst : cov;
    for (const [c, a] of arms) {
      walk(
        a,
        bits + 1,
        val + (c === "True" ? 2 ** bits : 0),
        sub &&
          ((v) => sub(Bend.Ctr("WCon", [Bend.Ctr(c, []), v]))),
      );
    }
    if (own) {
      const [arm, flds] = arm_self(end, h ? 2 : 1, self, back(bits, val));
      ws.push([arm, bits, val, flds]);
    }
  };
  walk(mat_arms(x).arms[0][1], 0, 0, null);
  return ws;
}

function mat_rows(x: HTerm, ty: HTerm | null, self: HTerm) {
  const all = ty_all(ty);
  const adt = adt_of(all.A);
  const ret = all.B(DUMMY);
  if (adt.k === "Nat") {
    const rows: Row[] = [];
    const nat = (h: HTerm, bits: number, val: number): Row => {
      const [arm, flds] = arm_self(h, 1, self, ([p]) =>
        [...Array(val)].reduce((t: HTerm) => Bend.Ctr("Succ", [t]), p),
      );
      return [arm, bits, val, flds];
    };
    for (let m = x, n = 0; ; n++) {
      const { arms, end } = mat_arms(m);
      const { Zero, Succ } = Object.fromEntries(arms);
      rows.push(Zero ? [Zero, 64, n, 0] : nat(end, 64, n));
      m = term_strip(Succ ?? end);
      if (!Succ || m.$ !== "Mat") {
        rows.push(nat(Succ ?? end, 0, Succ ? n + 1 : n));
        return { adt, ret, rows };
      }
    }
  }
  const rows =
    adt.k === "U32" || adt.k === "F32" ? mat_lits(x, adt.k, self) : null;
  return { adt, ret, rows };
}

function mat_ctrs(x: HTerm, adt: Of<"ADT">): [Name, HTerm][] {
  const { arms, end } = mat_arms(x);
  return arms.length < Bend.book_adt(C.FL.book, adt, Bend.Emp()).c.length
    ? [...arms, ["", end]]
    : arms;
}

function cl_lits_cond(w: string, bits: number, val: number): string {
  return bits >= 32
    ? `(= ${w} ${val})`
    : `(= (logand ${w} ${2 ** bits - 1}) ${val})`;
}

// The rows of a literal match that can leave. Bend checks a word a bit at a time, so
// mat_lits gives, beside the row of each literal, a row for each place the bits stop
// short of one: (= (logand w 255) 128) after (= w 128), with the default arm. SBCL
// compiles a chain of (= w k) into one table lookup, and a masked test in the chain
// keeps it a chain. A masked row leaves when its arm is the last row's (`same`) and
// no later row that stays takes a word it takes: those words then reach the last row.
function lits_spare(rows: Row[], same: (i: number) => boolean): Set<number> {
  const spare = new Set<number>();
  const under = new Set<string>();
  const stay = new Set<string>();
  const key = (bits: number, val: number) => `${bits}:${val % 2 ** bits}`;
  for (let i = rows.length - 2; i >= 0; i--) {
    const [, bits, val] = rows[i];
    const met = () => under.has(key(bits, val)) || [...Array(bits).keys()].some((b) => stay.has(key(b, val)));
    if (bits < 32 && same(i) && !met()) {
      spare.add(i);
      continue;
    }
    stay.add(key(bits, val));
    for (let b = 0; b <= bits; b++) under.add(key(b, val));
  }
  return spare;
}

// A literal match as a read of a constant vector. When the rows that stay are the
// literals 0 to n-1, each with a constant arm, the match is (aref table w) for w < n
// and the last row's arm otherwise: a body small enough to be inline, where a cond of
// n arms is not. A literal that is missing reads the last row's arm, when that arm is
// a constant and at least half of 0 to n-1 is there. The vector is a global of the
// file, named by its contents: defglobal sets a name once in an image, so a core
// emitted again and loaded over itself must not give other contents the same name.
const LITS_TABLE_MIN = 8;
const lits_const = (a: string): boolean => /^\d+$/.test(a) && Number(a) < 2 ** 32;
function lits_table(vals: string[]): string {
  const max = vals.reduce((m, v) => Math.max(m, Number(v)), 0);
  const width = max < 2 ** 8 ? 8 : max < 2 ** 16 ? 16 : 32;
  const hash = crypto.createHash("sha256").update(`${width} ${vals.join(" ")}`).digest("hex").slice(0, 16);
  const name = `**lits-${hash}**`;
  const lines: string[] = [];
  for (let i = 0; i < vals.length; i += 8) lines.push(vals.slice(i, i + 8).join(" "));
  C.LITS_TABLES.set(
    name,
    `(sb-ext:defglobal ${name}\n  (make-array ${vals.length} :element-type '(unsigned-byte ${width}) :initial-contents\n    '(${lines.join("\n      ")})))\n` +
      `(declaim (type (simple-array (unsigned-byte ${width}) (${vals.length})) ${name}))\n`,
  );
  return name;
}

// ---- Reachability & Tail-Loop Analysis ----

function loop_of(k: Name): Name[] {
  const stack: Name[] = [];
  const visit = (d: Name): number => {
    const id = stack.push(d) - 1;
    let low = id;
    let self = false;
    if (fun_runs(tld_of(d))) {
      term_any(fun_of(d).h!, (s, tail) => {
        const cal = tail ? term_spine(s).k : null;
        if (cal !== null && cal !== CLO_APPLY) {
          const at = stack.indexOf(cal);
          self ||= cal === d;
          low = Math.min(
            low,
            at >= 0 ? at : C.FL.loops.has(cal) ? low : visit(cal),
          );
        }
        return false;
      });
    }
    if (low === id) {
      const all = stack.splice(id);
      all.forEach((fn) =>
        C.FL.loops.set(fn, all.length > 1 || self ? all : []),
      );
    }
    return low;
  };
  return memo(C.FL.loops, k, () => (visit(k), C.FL.loops.get(k)!));
}

function file_book(roots: Name[]): void {
  for (const k of OWNED) {
    if (tld_of(k) && !tld_of(k).b) {
      die(
        `${Bend.name_key(k)} is a name the compiler encodes itself: name yours apart`,
      );
    }
  }
  roots.forEach((r) => C.FL.srcs.add(r));
  for (const d of C.FL.srcs) {
    const tld = tld_of(d);
    if (!fun_runs(tld)) continue;
    term_any(fun_of(d).h!, (s) => {
      if (s.$ === "Ref") {
        if (op_name(s.k) === "f32_read") {
          C.FL.usedCtrs.add("None");
          C.FL.usedCtrs.add("Some");
        }
        // a def of an imported module that has its own package is called there, not emitted here
        if (!intr_of(s.k) && !isExtern(s.k, "def")) {
          C.FL.srcs.add(s.k);
        }
      }
      if (s.$ === "Ctr") {
        const ctr = C.FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          C.FL.usedCtrs.add(s.k);
        }
      }
      if (s.$ === "Mat" && s.k) {
        const ctr = C.FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          C.FL.usedCtrs.add(s.k);
        }
      }
      return false;
    });
  }
}

// ---- Common Lisp Code Generation ----

function scope_new(def = ""): Scope {
  return { def, fresh: new Map(), binds: [] };
}

function identSet(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z0-9_$+-]+/g) ?? []);
}

function ignorableBinds(binds: [string, string][], body: string, indent: string): string {
  const used = identSet(body);
  const unused: string[] = [];
  for (let i = binds.length - 1; i >= 0; i--) {
    const [v, e] = binds[i];
    if (!used.has(v)) unused.push(v);
    for (const tok of e.match(/[A-Za-z0-9_$+-]+/g) ?? []) used.add(tok);
  }
  return unused.length > 0 ? `${indent}(declare (ignorable ${unused.reverse().join(" ")}))\n` : "";
}

function withScope(sc: Scope, fn: (inner: Scope) => string): string {
  const inner: Scope = { def: sc.def, fresh: sc.fresh, binds: [] };
  const body = fn(inner);
  if (inner.binds.length === 0) return body;
  const bindings = inner.binds.map(([v, e]) => `(${v} ${e})`).join("\n        ");
  const ig = ignorableBinds(inner.binds, body, "    ");
  return `(let* (${bindings})\n${ig}    ${body})`;
}

// The type of a term, where the term says it: an annotation, a literal, a
// constructor of a type without parameters, or a full call of a def.
function term_ty(tm: HTerm): HTerm | "data" | null {
  const x = term_force(tm);
  if (x.$ === "Ann") return x.T;
  if (x.$ === "Lit") return "data";
  if (x.$ === "Ctr") {
    const f = C.FL.book.ctrs[x.k]?.f;
    const t = f ? tld_of(f) : undefined;
    return t?.$ === "ADT" && t.n === 0 ? { $: "ADT", k: f!, x: [], r: [] } : null;
  }
  const sp = term_spine(tm);
  if (sp.tld?.$ !== "Def" || sp.t.$ !== "Ref") return null;
  if (tele_unbind(sp.tld.T).doms.length !== sp.all.length) return null;
  try {
    return tele_fill(sp.tld.T, sp.all);
  } catch {
    return null;
  }
}

// A type whose values Bend may copy (`is Data`): never updated in place.
// Arrays and `is Type` records may be (Array.set, the Cell Reuse Pass).
function ty_data(A: HTerm | "data" | null): boolean {
  if (A === "data") return true;
  const t = ty_erased_wnf(A);
  if (t?.$ !== "ADT") return false;
  const tld = tld_of(t.k);
  if (tld?.$ !== "ADT") return false;
  try {
    const K = ty_wnf(tele_fill(tld.T, t.x));
    const g = K?.$ === "Typ" ? ty_wnf(K.g) : null;
    return g?.$ === "Qua" && g.q.$ === "Many";
  } catch {
    return false;
  }
}

// named: k is the name the Bend source gave the value; else the local is the emitter's own.
function emit_hold(sc: Scope, exprs: string[], k: string, terms?: HTerm[], named = false): string[] {
  return exprs.map((ex, i) => {
    // Bend is pure and every local name is unique in its function, so a form
    // already bound in this scope is the same value: bind it once.
    // (pow2(p) + pow2(p) is otherwise 2^p calls; bend's runtime shares them.)
    // Only a Data value: two arrays or two `is Type` records with the same
    // text are two values, each of which may be updated in place. A variable
    // or a forced variable is the one value it names either way.
    const prior = sc.binds.find(([, e]) => e === ex);
    if (prior && (/^[^()\s]+$/.test(ex) || /^\(bforce [^()\s]+\)$/.test(ex) || (terms?.[i] !== undefined && ty_data(term_ty(terms[i]))))) return prior[0];
    const al = name_local(sc, k);
    if (!named) C.FL.held.add(al);
    sc.binds.push([al, ex]);
    return al;
  });
}

function emit_alias(sc: Scope, e: string, k: string): string {
  return C.FL.locals.has(e) ? e : emit_hold(sc, [e], k)[0];
}

function op_bare(t: HTerm): boolean {
  const s = term_strip(t);
  return s.$ === "Var" || term_const(s);
}

function char_new_str(c: number): string {
  return c >= 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff)
    ? String.fromCodePoint(c)
    : "\uFFFD";
}

function js_text(t: HTerm): string {
  const s = Bend.term_strip(t);
  return s.$ === "Lit"
    ? String(s.v)
    : s.$ !== "Ctr" || s.k === "SNil"
      ? ""
      : s.k === "Chr"
        ? char_new_str(Bend.u32_from_term(s.x[0])!)
        : js_text(s.x[0]) + js_text(s.x[1]);
}

function clQuoteString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "\\") out += "\\" + ch;
    else out += ch;
  }
  out += '"';
  return out;
}

function cl_word(k: Name, u: number): string {
  if (k !== "F32") return String(u);
  const v = Bend.f32_from_bits(u);
  if (Number.isNaN(v)) return "(f32-from-bits " + u + ")";
  if (!Number.isFinite(v)) return `(f32-from-bits ${u})`;
  if (Object.is(v, -0)) return "-0.0f0";
  const str = String(v);
  return str.includes("e") || str.includes("E")
    ? str.replace(/[eE]/, "f")
    : str.includes(".")
      ? str + "f0"
      : str + ".0f0";
}

function cl_open(sc: Scope, x: Of<"Let">): HTerm {
  const o = term_open(x);
  let_live(x).forEach((on, j) =>
    C.FL.names.set(
      o.ps[j].i,
      !on ? "nil" : emit_hold(sc, [cl_expr(sc, x.v[j])], x.k[j], [x.v[j]], true)[0],
    ),
  );
  return o.b;
}

// The Lisp type every element of an Array<T> holds, where T is the type
// argument all[0] of an Array operation and the emitter declares values of T
// with a type of their own: U32 and Char as bend-u32, F32 as single-float.
// Every write into an array (Array.new's initial value, set, swap, ALeaf) is
// a T by Bend's typing, evaluated before it is stored.
function arrayElemType(all: HTerm[] | undefined, live: boolean[] | undefined): string | null {
  if (!all || !live || all.length === 0 || live[0]) return null;
  switch (ty_adt(all[0])?.k) {
    case "U32":
    case "Char":
      return "bend-u32";
    case "F32":
      return "single-float";
    default:
      return null;
  }
}

function cl_call(sc: Scope, k: Name, args: HTerm[], all?: HTerm[], live?: boolean[]): string {
  const tld = tld_of(k);
  if (tld?.$ === "ADT") {
    return "nil";
  }
  const intr0 = intr_of(k);
  if (intr0 && (op_name(k) === "bool_and" || op_name(k) === "bool_or")) {
    // The second operand runs only when the first does not decide: its own
    // scope, so nothing it binds is computed before the test.
    const a = cl_expr(sc, args[0]);
    const b = withScope(sc, (inner) => cl_expr(inner, args[1]));
    return `(${op_name(k) === "bool_and" ? "and" : "or"} ${a} ${b})`;
  }
  if (k === "Bool.pick" && C.REPORTING)
    pickSeen(
      sc.def,
      args[0] ?? args,
      args.length !== 3
        ? `it has ${args.length} arguments, not a test and two values`
        : tld?.$ !== "Def"
          ? "Bool.pick is not a def here"
          : def_foreign(tld)
            ? "Bool.pick is another package's (--iface), so the call goes there"
            : !fun_runs(tld)
              ? "Bool.pick has no body here to run"
              : null,
    );
  if (k === "Bool.pick" && args.length === 3 && tld?.$ === "Def" && !def_foreign(tld) && fun_runs(tld)) {
    // Base's Bool.pick forces exactly one of its last two arguments, the one
    // the test selects: an if does the same without a thunk for each. Each
    // arm has its own scope, so nothing it binds is computed before the test.
    const c = cl_expr(sc, args[0]);
    const a = withScope(sc, (inner) => cl_expr(inner, args[1]));
    const b = withScope(sc, (inner) => cl_expr(inner, args[2]));
    const ty = polyRetType(k, all);
    const form = `(if ${c} ${a} ${b})`;
    return ty ? `(the ${ty} ${form})` : form;
  }
  const ext = intr0 || k === CLO_APPLY ? null : externFn(k);
  const lz = intr0 || k === CLO_APPLY ? [] : (ext?.lazy ?? C.LAZY.get(k) ?? []);
  const local = ext || intr0 || k === CLO_APPLY ? null : k;
  const exprs = args.map((x, i) => (lz[i] ? lazy_arg(sc, x, null, local, i) : cl_expr(sc, x)));
  if (k === CLO_APPLY) {
    const [f, x] = exprs;
    return `(funcall ${f} ${x})`;
  }
  const intr = intr_of(k);
  if (intr) {
    const held = exprs.map((e, i) => (op_bare(args[i]) ? e : emit_hold(sc, [e], "x", [args[i]])[0]));
    if (op_name(k) === "f32_read") {
      C.FL.usedCtrs.add("None");
      C.FL.usedCtrs.add("Some");
      const v = name_local(sc, "v");
      const ok = name_local(sc, "ok");
      const someMake = ctorName("Some", (s) => `make-${s}`);
      const noneVal = ctorName("None", (s) => `+${s}+`);
      return `(multiple-value-bind (${v} ${ok}) (f32-read-raw (bstr->string ${held[0]})) (if ${ok} (${someMake} ${v}) ${noneVal}))`;
    }
    const elem = arrayElemType(all, live);
    if (elem) {
      switch (op_name(k)) {
        case "array_get":
          return tpl(`(array-get-as ${elem} $0 $1)`, held);
        case "array_get_unchecked":
          return tpl(`(make-tuple $0 (the ${elem} (aref $0 $1)))`, held);
        case "array_swap":
          return tpl(`(array-swap-as ${elem} $0 $1 $2)`, held);
      }
    }
    return tpl(intr, held);
  }
  if (!fun_runs(tld)) {
    die(
      (def_foreign(tld) ? "a live call into foreign def " : "a live call into the law ") +
        Bend.name_key(k),
    );
  }
  const f = ext?.sym ?? name_id("$", k);
  const call = exprs.length === 0 ? `(${f})` : `(${f} ${exprs.join(" ")})`;
  const ty = ext ? null : polyRetType(k, all);
  return ty ? `(the ${ty} ${call})` : call;
}

// The Lisp type of a call's value where the callee's own return type is a type
// parameter: Bool.pick(U32, c, a, b) is declared to return t, so its value goes
// on as t into every use, which then takes generic arithmetic. The type filled
// in from the call's type arguments, when it is a scalar; else null. Only
// scalars, so no form the later passes match (a pair, a slice) gains a wrapper.
const POLY_RET_TYPES = new Set(["bend-u32", "bend-nat", "boolean", "single-float"]);
function polyRetType(k: Name, all: HTerm[] | undefined): string | null {
  const tld = tld_of(k);
  const fn = fun_of(k);
  if (!all || tld?.$ !== "Def" || all.length !== fn.n || clTypeOf(fn.ret, false) !== "t") return null;
  const t = clTypeOf(tele_fill(tld.T, all), false);
  return POLY_RET_TYPES.has(t) ? t : null;
}

// An argument for a lazy parameter: a constant as it is; a variable marked
// with bpass (a thunk it holds passes on unforced); anything else a thunk
// whose body has its own scope. An accumulator is computed now instead: the
// argument, at a tail call of the def to itself (a loop round), for a
// parameter it reads itself (acc, the caller's own Lisp parameter in that
// place). Kept lazy, each round would wrap the last round's thunk, and forcing
// the chain at the end recurses once per round (csv's rows, 39k rounds deep).
// A call that is not a tail call is left lazy: its chain is no deeper than the
// recursion that built it, which the stack already held.
//
// An argument that is cheap and total (cheapSx) is computed before the call,
// marked with beager so the strictness pass reads it as no use: if the callee
// does not need it, a few operations are lost instead of a thunk made. CALLEE
// and AT name the parameter, for THUNKFREE; null when it is not a def of this
// unit.
function lazy_arg(sc: Scope, x: HTerm, acc: string | null = null, callee: Name | null = null, at = 0): string {
  if (acc && term_strip(x).$ !== "Var" && !term_const(term_strip(x))) {
    const peek = withScope(sc, (inner) => cl_expr(inner, x));
    if (peek.includes(`(bforce ${acc})`)) return cl_expr(sc, x);
  }
  // the call site, for the report
  const site = (): string => `argument for ${fun_of(callee!).live[at]?.[1] ?? `parameter ${at + 1}`} at the call in ${reportRef(name_id("$", sc.def))}`;
  const s = term_strip(x);
  if (s.$ === "Var") {
    const nm = C.FL.names.get(s.i) ?? name_clean(s.k);
    if (nm === "nil") return nm;
    const m = nm.match(/^\(bforce (\S+)\)$/);
    if (m) markThunked(callee, at, () => `${site()} is ${reportLocal(m[1])}, which may hold a thunk`);
    return `(bpass ${m ? m[1] : nm})`;
  }
  if (term_const(s)) return cl_expr(sc, x);
  const body = withScope(sc, (inner) => cl_expr(inner, x));
  const budget: CheapBudget = { n: CHEAP_MAX };
  if (cheapSx(sx_parse(body)[0] ?? "nil", budget)) return `(beager ${body})`;
  markThunked(callee, at, () =>
    `${site()} is not cheap: ${budget.why ?? "it is not cheap and total"}`,
  );
  return `(make-bthunk (lambda () ${body}))`;
}

// Cheap and total: an expression that always ends, without an error, in a
// few operations. Constants and variables (a lazy parameter that may hold a
// thunk is read as (bforce p) or (bpass p), so a plain symbol is a value);
// U32 and Bool operations, U32 comparisons, conditionals and lets of such; a
// constructor, a field read or a test of a data type; a closure, which is made
// and not run. No call of a def, no Nat arithmetic (it fails on overflow), no
// division, no F32 work (a comparison with a NaN signals), no string work,
// nothing that forces a thunk. At most CHEAP_MAX
// forms, so computing one that is not needed costs about as much as the thunk.
const CHEAP_MAX = 64;
const CHEAP_OPS = new Set([
  "+", "-", "*", "logand", "logior", "logxor", "lognot", "ash", "<", "<=", ">", ">=", "=", "/=",
  "eql", "eq", "not", "null", "and", "or", "if", "when", "unless", "cond", "progn", "values",
  "1+", "1-", "min", "max", "zerop", "bpass", "beager",
  "make-tuple", "tuple-fst", "tuple-snd", "cons", "car", "cdr", "eq-p", "lt-p", "gt-p", "cmp-new",
  "u32-to-word", "word-to-u32",
  // Every array has 2^d >= 1 slots and the index is masked, so a read ends without an error.
  "array-get", "array-get-as",
]);
const NOT_CHEAP_MAKERS = new Set(["make-string", "make-array", "make-list", "make-sequence", "make-hash-table"]);
function accessorSyms(): Set<string> {
  const memo = C.ACCESSORS;
  if (memo && memo.book === C.FL.book) return memo.set;
  const set = new Set<string>();
  for (const ck of Object.keys(C.FL.book.ctrs)) {
    if (isBuiltinCtr(ck)) continue;
    let sym: string;
    try { sym = ctorName(ck); } catch { continue; }
    set.add(`${sym}-p`);
    for (const [, f] of ctr_live(C.FL.book.ctrs[ck])) set.add(`${sym}-${clSlotSym(f)}`);
  }
  C.ACCESSORS = { book: C.FL.book, set };
  return set;
}
// why: for the report, the first check that failed, in words.
type CheapBudget = { n: number; why?: string };
function cheapNo(budget: CheapBudget, why: string): false {
  budget.why ??= why;
  return false;
}
function cheapSx(e: Sx, budget: CheapBudget): boolean {
  if (--budget.n < 0) return cheapNo(budget, `it takes more than ${CHEAP_MAX} operations, counting the bodies of the defs it calls`);
  if (typeof e === "string") return true;
  if (e.length === 0) return true;
  const [h0, ...xs] = e;
  if (typeof h0 !== "string") return cheapNo(budget, "it calls a function it computes");
  const h = h0.startsWith("cl:") ? h0.slice(3) : h0;
  switch (h) {
    case "lambda": case "function": case "quote":
      return true;
    case "the":
      return cheapSx(xs[1] ?? "nil", budget);
    case "let": case "let*": {
      const binds = (xs[0] as Sx[]) ?? [];
      if (!Array.isArray(binds)) return false;
      for (const b of binds) {
        if (Array.isArray(b) && b.length > 1 && !cheapSx(b[1], budget)) return false;
      }
      return xs.slice(1).every((y) => (Array.isArray(y) && y[0] === "declare") || cheapSx(y, budget));
    }
    case "cond":
      return xs.every((cl) => Array.isArray(cl) && cl.every((y) => cheapSx(y, budget)));
  }
  // a read of a literal match's table: the if around it tests the index against its length
  if (h === "aref" && typeof xs[0] === "string" && xs[0].startsWith("**lits-")) return cheapSx(xs[1] ?? "nil", budget);
  const callCost = C.CHEAP_DEFS.get(h0);
  if (callCost !== undefined) {
    budget.n -= callCost;
    if (budget.n < 0) return cheapNo(budget, `it takes more than ${CHEAP_MAX} operations, counting the bodies of the defs it calls`);
  }
  const ok = callCost !== undefined || CHEAP_OPS.has(h) || (h.startsWith("make-") && !NOT_CHEAP_MAKERS.has(h)) || accessorSyms().has(h0);
  if (!ok) return cheapNo(budget, cheapWhy(h0));
  return xs.every((y) => cheapSx(y, budget));
}
// In words, why a form with head h is not cheap and total. A def of this unit is named
// as reportRef: the report writes its Bend name.
function cheapWhy(h0: string): string {
  const h = h0.startsWith("cl:") ? h0.slice(3) : h0;
  if (h0.startsWith("$")) return `it calls ${reportRef(h0)}`;
  if (h === "bforce") return "it forces a value that may be a thunk";
  if (h === "funcall" || h === "apply") return "it calls a closure";
  if (h.startsWith("nat-") || h === "the-nat") return "it does Nat arithmetic, which can fail on overflow";
  if (["floor", "truncate", "mod", "rem", "/", "ceiling", "round"].includes(h)) return "it divides";
  if (h.startsWith("bstr-") || h.includes("string") || h.includes("char")) return "it works on a string";
  if (h.startsWith("f32-") || h.includes("float")) return "it does F32 work, which can signal on a NaN";
  if (NOT_CHEAP_MAKERS.has(h) || h === "array-new") return "it makes an array";
  return `it uses ${h}, which the pass does not count as cheap and total`;
}

function cl_expr(sc: Scope, tm: HTerm, ty0: HTerm | null = null): string {
  const [x, ty] = ty_peel(tm, ty0);
  switch (x.$) {
    case "Var": {
      return C.FL.names.get(x.i) ?? name_clean(x.k);
    }
    case "Ref":
    case "App": {
      const m = term_spine(x);
      if (m.k !== null) {
        return cl_call(sc, m.k, m.xs, m.all);
      }
      const y = call_eta(x) ?? (m.t.$ !== "Ref" ? m.h : null);
      if (y !== null) {
        return cl_expr(sc, y, ty);
      }
      return cl_call(sc, (m.t as Of<"Ref">).k, m.args, m.all, m.live);
    }
    case "Ctr": {
      const [adt, u] = ctr_adt(x, ty);
      if (u !== null) {
        return cl_word(adt.k, u);
      }
      if (adt.k === "Char" && term_const(x)) {
        return String(Bend.u32_from_term(x.x[0])!);
      }
      if (adt.k === "String" && term_const(x)) {
        return clQuoteString(js_text(x));
      }
      if (adt.k === "Nat") {
        const [b, n] = nat_peel(x);
        return b === null
          ? String(n)
          : `(nat-chk (+ ${cl_expr(sc, b, adt)} ${n}))`;
      }
      const flds = ctr_flds(x);
      const doms = ctr_doms(C.FL.book.ctrs[x.k], adt.x);
      const exprs = flds.map((f, j) => {
        const e = cl_expr(sc, f, doms[j] ?? null);
        // A slice stored into a List<String> or a field is copied out (bstr-store)
        return ty_adt(doms[j] ?? null)?.k === "String" ? `(bstr-store ${e})` : e;
      });
      const native = CL_OPTIMIZED[adt.k];
      if (native) {
        return tpl(native[x.k].intr, exprs);
      }
      C.FL.usedCtrs.add(x.k);
      return exprs.length === 0
        ? ctorName(x.k, (s) => `+${s}+`)
        : `(${ctorName(x.k, (s) => `make-${s}`)} ${exprs.join(" ")})`;
    }
    case "Let": {
      return cl_expr(sc, cl_open(sc, x), ty);
    }
    case "Lam":
    case "Mat":
    case "Efq": {
      if (x.$ === "Lam" && !fun_live(x, ty)) {
        const o = term_open(x);
        C.FL.names.set(o.ps[0].i, "nil");
        return cl_expr(sc, o.b, ty_all(ty).B(DUMMY));
      }
      const arg = name_local(sc, "x");
      const lamBody = withScope(sc, (inner) =>
        cl_func(inner, x, ty, [arg], false),
      );
      const ig = identSet(lamBody).has(arg) ? "" : `(declare (ignorable ${arg})) `;
      return `(lambda (${arg}) ${ig}${lamBody})`;
    }
    default: {
      return "nil";
    }
  }
}

function cl_func(
  sc: Scope,
  tm: HTerm,
  ty0: HTerm | null,
  args: string[],
  inLoop: boolean,
): string {
  const [x, ty] = ty_peel(tm, ty0);
  if (args.length === 0 && fun_live(x, ty)) {
    const e = cl_expr(sc, x, ty);
    return inLoop ? `(cl:return ${e})` : e;
  }
  if (x.$ === "Lam") {
    const all = ty_all(ty);
    const [e, ...rest] = all.q.$ !== "None" ? args : ["nil", ...args];
    const {
      ps: [v],
      b,
    } = term_open(x);
    const k = e === "nil" || C.FL.locals.has(e) ? e : name_local(sc, x.k);
    C.FL.names.set(v.i, C.LAZYSYM.has(k) ? `(bforce ${k})` : k);
    if (k !== e && rest_use([b], v) > 0) {
      sc.binds.push([k, e]);
    }
    return cl_func(sc, b, all.B(v), rest, inLoop);
  }
  if (mat_head(x)) {
    return cl_match(sc, x, ty, args, inLoop);
  }
  if (x.$ === "Let" || args.length > 0) {
    return cl_func(
      sc,
      x.$ === "Let" ? cl_open(sc, x) : term_eta(x, ty!, 1),
      ty,
      args,
      inLoop,
    );
  }
  const ck = term_spine(x);
  const loop = loop_of(sc.def);
  const at = loop.indexOf(ck.k ?? "");
  if (at >= 0) {
    const lz = C.LAZY.get(ck.k!) ?? [];
    const own = ck.k === sc.def ? (DEFPARAMS.get(sc.def) ?? []) : [];
    const nexts = ck.xs.map((a, i) => `$${i} ${lz[i] ? lazy_arg(sc, a, own[i] ?? null, ck.k!, i) : cl_expr(sc, a)}`);
    if (loop.length > 1) {
      nexts.push(`$pc ${at}`);
    }
    return `(cl:progn (cl:psetq ${nexts.join(" ")}) (cl:go :loop))`;
  }
  const res =
    ck.k === null ? cl_expr(sc, x, ty) : cl_call(sc, ck.k, ck.xs, ck.all);
  return inLoop ? `(cl:return ${res})` : res;
}

function cl_match(
  sc: Scope,
  x: HTerm,
  ty: HTerm | null,
  args: string[],
  inLoop: boolean,
): string {
  if (x.$ === "Efq") {
    return `(error "bend: runtime fail-stop")`;
  }
  const s = C.LAZYSYM.has(args[0])
    ? emit_hold(sc, [`(bforce ${args[0]})`], "t")[0]
    : emit_alias(sc, args[0], "t");
  const { adt, rows, self } = memo(C.FL.rows, x, () => {
    const selfVar = probe("~self");
    const r = mat_rows(x, ty, selfVar);
    return { adt: r.adt, rows: r.rows, self: selfVar };
  });
  const bits = adt.k === "F32" ? `(f32-bits ${s})` : s;
  const wd = (j: number) => {
    let acc = `(u32-to-word ${bits})`;
    for (let i = 0; i < j; i++) acc = `(wcon-tail ${acc})`;
    return acc;
  };
  const native = CL_OPTIMIZED[adt.k];
  const is = (c: Name) => {
    C.FL.usedCtrs.add(c);
    return `(${ctorName(c, (n) => `${n}-p`)} ${s})`;
  };
  const prevSelf = C.FL.names.get(self.i);
  C.FL.names.set(self.i, s);
  try {
    const lv: [string, HTerm, string[]][] =
      rows !== null
        ? rows.map(([a, b, v, f]) => [
            cl_lits_cond(bits, b, v),
            a,
            adt.k === "Nat"
              ? [`(- ${s} ${v})`].slice(0, f)
              : f === 1
                ? [wd(b)]
                : [`(wcon-head ${wd(b)})`, wd(b + 1)].slice(0, f),
          ])
        : mat_ctrs(x, adt).map(([k, h]) => {
            if (k === "" || k === "_") {
              return ["t", h, [s]];
            }
            if (!native) {
              C.FL.usedCtrs.add(k);
              return [
                is(k),
                h,
                ctr_live(C.FL.book.ctrs[k]).map(
                  ([, f]) => `(${ctorName(k, (n) => `${n}-${clSlotSym(f)}`)} ${s})`,
                ),
              ];
            }
            const [arm, n] =
              k === "Chr"
                ? arm_self(h, 1, self, ([p]) => Bend.Ctr("Chr", [p]))
                : [h, Infinity];
            return [
              tpl(native[k].cond ?? "t", [s]),
              arm,
              (native[k].elim ?? []).slice(0, n).map((e) => tpl(e, [s])),
            ];
          });

    const arms = lv.map(([, h, fs]) =>
      withScope(sc, (inner) =>
        cl_func(inner, h, null, [...fs, ...args.slice(1)], inLoop),
      ),
    );
    const last = lv.length - 1;
    const spare =
      rows !== null && adt.k !== "Nat" && lv[last][2].length === 0
        ? lits_spare(rows, (i) => lv[i][2].length === 0 && arms[i] === arms[last])
        : new Set<number>();
    const kept = lv.map((_, i) => i).filter((i) => i !== last && !spare.has(i));
    if (
      rows !== null &&
      adt.k === "U32" &&
      kept.length >= LITS_TABLE_MIN &&
      lv[last][2].length === 0 &&
      kept.every((i) => rows[i][1] >= 32 && lv[i][2].length === 0 && lits_const(arms[i]))
    ) {
      const at = new Map<number, string>();
      for (const i of kept) if (!at.has(rows[i][2])) at.set(rows[i][2], arms[i]);
      const n = Math.max(...at.keys()) + 1;
      if (at.size === n || (lits_const(arms[last]) && n <= 2 * at.size)) {
        const vals = Array.from({ length: n }, (_, k) => at.get(k) ?? arms[last]);
        return `(if (< ${s} ${n}) (aref ${lits_table(vals)} ${s}) ${arms[last]})`;
      }
    }
    const clauses = lv.flatMap(([c], i) =>
      spare.has(i) ? [] : [`    (${i === last ? "t" : c}\n     ${arms[i]})`],
    );
    return clauses.length === 1 ? arms[last] : `(cond\n${clauses.join("\n")})`;
  } finally {
    if (prevSelf === undefined) C.FL.names.delete(self.i);
    else C.FL.names.set(self.i, prevSelf);
  }
}

function clTypeOf(A: HTerm | null, publicBoundary: boolean): string {
  if (A === null) return "t";
  const adt = ty_adt(A);
  if (adt) {
    switch (adt.k) {
      case "Nat":
        return "bend-nat";
      case "U32":
      case "Char":
        return "bend-u32";
      case "F32":
        return "single-float";
      case "Bool":
        return "boolean";
      case "List":
        return "list";
      case "String":
        return publicBoundary ? "string" : "bend-string-val";
      case "Array":
        return "simple-vector";
      case "Sigma":
        return "tuple";
      case "Cmp":
        return "bend-cmp";
      case "Word":
        return "bend-word";
      case "Word.Nil":
        return "wnil";
      case "Word.Con":
        return "wcon";
      default: {
        const tld = tld_of(adt.k);
        if (!CL_OPTIMIZED[adt.k] && !WORDS[adt.k] && !RUNTIME_BUILTINS.has(adt.k) && tld?.$ === "ADT" && tld.c.length > 0) {
          if (!isExtern(adt.k, "type")) C.FL.usedAdts.add(adt.k);
          return typeName(adt.k);
        }
        return "t";
      }
    }
  }
  const wnf = ty_erased_wnf(A);
  if (wnf?.$ === "All") return "function";
  return "t";
}

// ---- Arena ----
// With --arena a public function runs in an arena (see Arena in the runtime):
// what the call allocates is dropped whole when it returns, after the result is
// copied to the heap. That is sound only while the call writes no pointer to
// arena memory into an object that outlives it, and returns nothing the copy
// cannot take. arenaBar names what in a type breaks that, or null:
//   - a function: as a parameter it may hold a delayed value, which the call
//     forces and which then keeps a value made in the arena; as a result it is
//     a closure, which is not copied;
//   - an Array parameter is updated in place, so its elements must be numbers;
//   - a type the emitter cannot see through (a type variable) may be either.
// Everything else is data the call only reads. One exception: a concatenation
// keeps its flat string at the first read, and bstr-flatten sees to that.
const ARENA_SCALARS = new Set(["Nat", "U32", "Char", "F32", "Bool", "Cmp"]);
function arenaKey(A: HTerm | null, depth = 0): string {
  const adt = depth > 20 ? null : ty_adt(A);
  return adt ? `${adt.k}<${adt.x.map((x) => arenaKey(x, depth + 1)).join(",")}>` : "?";
}
function arenaBar(A: HTerm | null, param: boolean, seen = new Set<string>(), depth = 0): string | null {
  if (depth > 20) return "a type too deep to check";
  const adt = ty_adt(A);
  if (!adt) return ty_erased_wnf(A)?.$ === "All" ? "a function" : "a type the emitter cannot see through";
  if (ARENA_SCALARS.has(adt.k) || ["String", "Word", "Word.Nil", "Word.Con"].includes(adt.k)) return null;
  const xs = adt.x.filter((x) => Bend.term_wnf(C.FL.book, x).$ !== "Qua");
  if (adt.k === "List") return arenaBar(xs.at(-1) ?? null, param, seen, depth + 1);
  if (adt.k === "Array") {
    const e = xs.at(-1) ?? null;
    if (!param) return arenaBar(e, param, seen, depth + 1);
    return ARENA_SCALARS.has(ty_adt(e)?.k ?? "") ? null : "an Array whose elements are not numbers";
  }
  const tld = tld_of(adt.k);
  if (tld?.$ !== "ADT") return `the type ${adt.k}`;
  const key = arenaKey(A);
  if (seen.has(key)) return null;
  seen.add(key);
  for (const c of tld.c) {
    if (adt.r.includes(c.k)) continue;
    for (const [, , T] of ctr_live(c, adt.x)) {
      const why = arenaBar(T, param, seen, depth + 1);
      if (why) return why;
    }
  }
  return null;
}

// The kind of a record type the Pair Values Pass takes apart: an `is Data` type
// with one constructor, emitted as a struct with at least one field. A Data record
// is never written into and has no identity, so its fields kept in values are the
// record. An `is Type` record stays whole: the Cell Reuse Pass fills it in place.
function recordKind(A: HTerm | null, k: Name): ProdKind | null {
  if (!ty_data(A)) return null;
  const hit = C.RECORD_KINDS.get(k);
  if (hit !== undefined) return hit;
  let out: ProdKind | null = null;
  const tld = tld_of(k);
  if (tld?.$ === "ADT" && tld.c.length === 1 && !CL_OPTIMIZED[k] && !WORDS[k] && !RUNTIME_BUILTINS.has(k)) {
    const ck = tld.c[0].k;
    const ctr = C.FL.book.ctrs[ck];
    const flds = ctr && !isBuiltinCtr(ck) ? ctr_live(ctr) : [];
    if (flds.length > 0) {
      try {
        // the names cl_expr makes it with and cl_match reads it with
        out = {
          type: typeName(k),
          make: ctorName(ck, (s) => `make-${s}`),
          acc: flds.map(([, f]) => ctorName(ck, (s) => `${s}-${clSlotSym(f)}`)),
          leaf: flds.map(([, f]) => clSlotSym(f)),
          code: flds.map((_, i) => `r${i}`),
        };
      } catch {
        // a type of another package that does not emit it: never made here
      }
    }
  }
  C.RECORD_KINDS.set(k, out);
  return out;
}

// The components of a product type, all of its fields live: for a pair, the
// types of Tuple's fields filled with the pair type's arguments; for a record,
// the types of its constructor's fields. A snd type that depends on fst is
// stuck there and is no ADT, so it stays t. A component's Lisp type is one the
// emitter declares without emitting a definition for it, else t. A component
// that is a product has its components too, to a depth of PAIR_PART_DEPTH.
const PAIR_PART_TYPES = new Set(["bend-u32", "bend-nat", "single-float", "boolean", "simple-vector", "list", "tuple"]);
const PAIR_PART_DEPTH = 8;
function pairParts(A: HTerm | null, depth = 1): PairParts {
  const adt = ty_adt(A);
  const tld = adt ? tld_of(adt.k) : undefined;
  const ctr = tld?.$ === "ADT" && tld.c.length === 1 ? C.FL.book.ctrs[tld.c[0].k] : undefined;
  if (!adt || !ctr) return null;
  const k = adt.k === "Sigma" ? TUPLE : recordKind(A, adt.k);
  if (!k) return null;
  const doms = ctr_doms(ctr, adt.x);
  if (doms.length !== k.acc.length) return null;
  const part = (T: HTerm): PairPart => {
    const t = clTypeOf(T, false);
    return { t: PAIR_PART_TYPES.has(t) ? t : "t", sub: depth < PAIR_PART_DEPTH ? pairParts(T, depth + 1) : null };
  };
  return { k, parts: doms.map(part) };
}

function inlineCallsIn(body: string): { cost: number; callees: string[] } {
  let cost = 0;
  const seen = new Set<string>();
  const callees: string[] = [];
  for (const m of body.matchAll(/\((\$[a-z0-9_]+)(?=[\s)])/g)) {
    const c = C.INLINE_COST.get(m[1]);
    if (c !== undefined) {
      cost += c;
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        callees.push(m[1]);
      }
    }
  }
  return { cost, callees };
}

function clSlotDefault(ty: string): string {
  switch (ty) {
    case "bend-nat":
    case "bend-u32":
      return "0";
    case "single-float":
      return "0.0f0";
    case "string":
    case "bend-str":
    case "bend-string-val":
      return '""';
    default:
      return "nil";
  }
}

// ---- @unsafe Duplication Check ----
// Bend lets an @unsafe def use a value of any kind more than once: its +
// binders form at any kind. The emitter updates a linear value in place
// (Array.set; the Cell Reuse Pass, here and in every module compiled apart with
// --iface), so a second use of a non-Data value could read what the first use
// wrote. An @unsafe def that may use a non-Data variable more than once on one
// path is refused; a def of Base that does is emitted as a function that
// signals (DUP_STUBS), so --base still builds.
// A use is an occurrence of the variable, a match on it, or, in a match arm,
// the variable rebuilt from the fields the arm bound: Bend's parser writes a
// later mention of a matched variable that way, a constructor whose span is
// that mention's. Uses add along a path and take the larger across the arms of
// a match and the two arms of Bool.pick, of which one runs. A use inside a
// lambda counts once: the closure that holds the value is linear itself, so
// using the closure twice is caught on the closure's own variable.
// A type is Data-kinded when the emitter's ty_data says so (an `is Data`
// datatype, scalars included) or Bend's kinding checks it at Kind(&2) (a type
// parameter declared Data, a meet, ...); any other type is not.


type DupUses = Map<number, number>;
type DupPos = { id: number; used: boolean };
type DupArm = { k: Name; scrut: number; n: number; fields: number[] };
type DupBnd = { id: number; k: Name; q: Bend.Quant; A: HTerm | null; ctx: Bend.Ctx; file?: Bend.File };

function dup_add(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.min(2, (o.get(i) ?? 0) + n));
  return o;
}

function dup_join(a: DupUses, b: DupUses): DupUses {
  const o = new Map(a);
  for (const [i, n] of b) o.set(i, Math.max(o.get(i) ?? 0, n));
  return o;
}

function dup_same(a?: Bend.Span, b?: Bend.Span): boolean {
  return a !== undefined && b !== undefined && a.file === b.file && a.beg === b.beg && a.end === b.end;
}

// True for a type Bend may copy, in the context ctx at depth d.
function dup_data(A: HTerm | null, ctx: Bend.Ctx, d: number, def: Name): boolean {
  if (A === null) return false;
  if (ty_data(A)) return true;
  try {
    Bend.term_check(C.FL.book, { t: Bend.Ref(def), n: 0, def, qs: [] }, A, Bend.None(), Bend.Typ(Bend.Qua(Bend.Many())), ctx, d);
    return true;
  } catch {
    return false;
  }
}

function dup_tele(ty: HTerm | null): Of<"All"> | null {
  if (ty === null) return null;
  try {
    return Bend.tele_open(C.FL.book, ty);
  } catch {
    return null;
  }
}

// Why the @unsafe def k may not be emitted: a non-Data variable it may use
// more than once on one path; null when there is none.
function dup_check(k: Name): string | null {
  const h = fun_of(k).h;
  if (h === null) return null;
  let next = 0;
  const bnds: DupBnd[] = [];
  const names: Name[] = [];
  const alias = new Map<number, number>();
  // "<ctor>|<field binders>" -> the binder the arm that bound those fields matched
  const arms = new Map<string, number>();
  const id = (i: number) => alias.get(i) ?? i;
  const one = (i: number): DupUses => new Map([[id(i), 1]]);
  const none = (): DupUses => new Map();
  const bind = (x: Name, q: Bend.Quant, A: HTerm | null, ctx: Bend.Ctx, s?: Bend.Span): [HTerm, Bend.Ctx, number] => {
    const i = next++;
    names[i] = x;
    bnds.push({ id: i, k: x, q, A, ctx, file: s?.file });
    return [Bend.Var(x, i), A === null ? ctx : Bend.ctx_bind(ctx, i, q, x, A), i];
  };
  // a new binder fills the first arm still binding fields, innermost first
  const fill = (pend: DupArm[], i: number): DupArm[] => {
    const j = pend.findIndex((a) => a.fields.length < a.n);
    if (j < 0) return pend;
    const a = { ...pend[j], fields: [...pend[j].fields, i] };
    if (a.fields.length === a.n) arms.set(a.k + "|" + a.fields.join(","), a.scrut);
    return pend.map((b, m) => (m === j ? a : b));
  };
  // the binder whose rebuilt value t is (every node spanning the mention s), or null
  const rebuilt = (t: HTerm, s: Bend.Span): number | null => {
    const x = term_strip(t);
    if (x.$ === "Var") return dup_same(x.s, s) && names[x.i] !== undefined ? id(x.i) : null;
    if (x.$ !== "Ctr" || !dup_same(x.s, s)) return null;
    const ids = x.x.map((y) => rebuilt(y, s));
    if (ids.some((i) => i === null)) return null;
    return arms.get(x.k + "|" + ids.join(",")) ?? null;
  };
  const walk = (t0: HTerm, ty: HTerm | null, ctx: Bend.Ctx, pos: DupPos | null, pend: DupArm[]): DupUses => {
    let t = term_force(t0);
    while (t.$ === "Ann" || t.$ === "Rwt") {
      if (t.$ === "Ann") ty = t.T;
      t = term_force(t.$ === "Ann" ? t.x : t.f);
    }
    // a term other than a lambda or a match, put where a binder is taken, is applied to it
    const at = (u: DupUses) => (pos === null ? u : dup_add(u, one(pos.id)));
    switch (t.$) {
      case "Var":
        return at(t.i >= 0 && names[t.i] !== undefined ? one(t.i) : none());
      case "Lam": {
        const all = dup_tele(ty);
        const [x, c, i] = bind(t.k, all?.q ?? t.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
        if (pos !== null) alias.set(i, id(pos.id));
        return walk(t.f(x), all ? all.B(x) : null, c, null, pos === null ? fill(pend, i) : pend);
      }
      case "Mat": {
        let s: number;
        let c = ctx;
        let p = pend;
        let u = none();
        if (pos !== null) {
          s = id(pos.id);
          if (!pos.used) u = one(s);
        } else {
          const all = dup_tele(ty);
          [, c, s] = bind(all?.k ?? "_", all?.q ?? Bend.Lone(), all?.A ?? null, ctx, t.s);
          p = fill(pend, s);
          u = one(s);
        }
        const n = C.FL.book.ctrs[t.k]?.n ?? 0;
        if (n === 0) arms.set(t.k + "|", s);
        const hu = walk(t.h, null, c, null, [{ k: t.k, scrut: s, n, fields: [] }, ...p]);
        const mu = walk(t.m, null, c, { id: s, used: true }, p);
        return dup_add(u, dup_join(hu, mu));
      }
      case "Efq":
        return pos !== null && !pos.used ? one(pos.id) : none();
      case "Let": {
        let u = none();
        let c = ctx;
        const xs = t.k.map((x, j) => {
          u = dup_add(u, walk(t.v[j], null, ctx, null, pend));
          const [v, c2] = bind(x, t.q[j], ty_ann(t.v[j]), c, t.s);
          c = c2;
          return v;
        });
        return at(dup_add(u, walk(t.f(xs), ty, c, null, pend)));
      }
      case "App": {
        const m = term_spine(t);
        const args = m.all.filter((_, j) => m.live[j]);
        if (m.t.$ === "Ref" && m.t.k === "Bool.pick" && args.length === 3) {
          const [c, a, b] = args.map((x) => walk(x, null, ctx, null, pend));
          return at(dup_add(c, dup_join(a, b)));
        }
        return at(args.reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), walk(m.h, null, ctx, null, pend)));
      }
      case "Ctr": {
        const r = t.s === undefined ? null : rebuilt(t, t.s);
        if (r !== null) return at(one(r));
        return at(ctr_flds(t).reduce((u, x) => dup_add(u, walk(x, null, ctx, null, pend)), none()));
      }
      default:
        return at(none());
    }
  };
  const uses = walk(h, tld_of(k).T, Bend.ctx_nil(), null, []);
  for (const b of bnds) {
    if (b.q.$ === "None" || (uses.get(b.id) ?? 0) < 2 || dup_data(b.A, b.ctx, next, k)) continue;
    const ns = Array.from({ length: next }, (_, i) => names[i] ?? "_");
    const T = b.A === null ? "unknown type" : Bend.term_show(Bend.term_lower(b.A, next), -1, ns, b.file);
    return `@unsafe def ${Bend.name_key(k)} uses ${b.k} (${T}) more than once: duplicating a non-Data value is not supported`;
  }
  return null;
}

function cl_def(k: Name): string {
  if (intr_of(k)) return "";
  const sc = scope_new(k);
  const { live, ret, h } = fun_of(k);
  const loop = loop_of(k);
  const fname = name_id("$", k);
  const lzk = C.LAZY.get(k) ?? [];
  const paramTypes = live.map(([, , A], i) => (lzk[i] && !thunkFree(k, i) ? "t" : clTypeOf(A, false)));
  const retType = clTypeOf(ret, false);
  C.LAZYSYM = new Set();
  C.FORCE_TYPES.set(fname, new Map());
  const ftypeDecl = `(declaim (ftype (function (${paramTypes.join(" ")}) (values ${retType} &optional)) ${fname}))\n`;
  C.PAIR_PARTS.set(fname, { params: live.map(([, , A]) => pairParts(A)), ret: pairParts(ret) });

  const stub = C.DUP_STUBS.get(k);
  if (stub !== undefined) {
    const params = live.map(([, x]) => name_local(sc, x));
    DEFPARAMS.set(k, params);
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))\n  ` : "";
    return `${ftypeDecl}(defun ${fname} (${params.join(" ")})\n  ${ig}(error ${clQuoteString("bend: " + stub)}))\n`;
  }

  if (loop.length === 0) {
    const params = live.map(([, x]) => name_local(sc, x));
    params.forEach((p, i) => lzk[i] && !thunkFree(k, i) && (C.LAZYSYM.add(p), forceType(fname, p, live[i][2])));
    DEFPARAMS.set(k, params);
    const body = withScope(sc, (inner) =>
      cl_func(inner, h!, tld_of(k).T, params, false),
    );
    C.ANALYSIS.set(k, { params, body });
    const { cost: addedCost, callees } = inlineCallsIn(body);
    const expCost = body.length + addedCost;
    // Never inline functions with forward/self callers (prevents style warnings
    // and non-tail mutual inline cycles), single-call lookup-table nodes in huge
    // units, or functions whose expanded body grows past INLINE_EXP_MAX.
    const ruled = !C.NO_INLINE.has(k);
    const doInline = ruled && !C.SINGLE_CALL.has(k) && body.length <= INLINE_MAX && expCost <= INLINE_EXP_MAX;
    if (doInline) C.INLINE_COST.set(fname, expCost);
    if (ruled && C.SINGLE_CALL.has(k)) C.TWIN_INLINE.add(fname);
    C.EXP_COST.set(fname, expCost);
    const inlineDecl = doInline ? `(declaim (inline ${fname}))\n` : "";
    const suppressInline = expCost > INLINE_CALLER_MAX && callees.length > 0;
    const huge = body.length > HUGE_BODY_LEN || expCost > INLINE_CALLER_MAX;

    const optDecl = huge ? hugeDecl() : "";
    const noInlineDecl = suppressInline ? `(declare (notinline ${callees.join(" ")}))\n  ` : "";
    const used = identSet(body);
    const unused = params.filter((p) => !used.has(p));
    const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))\n  ` : "";
    return `${ftypeDecl}${inlineDecl}(defun ${fname} (${params.join(" ")})\n  ${optDecl}${noInlineDecl}${ig}${body})\n`;
  }

  const myArity = fun_of(k).live.length;
  const maxArity = Math.max(...loop.map((d) => fun_of(d).live.length));
  const entryParams = [...Array(myArity).keys()].map((i) => `$${i}`);
  const extraBinds = [...Array(Math.max(0, maxArity - myArity)).keys()].map(
    (j) => `($${myArity + j} nil)`,
  );
  const pc = loop.length > 1;

  const arms = loop.map((d, i) => {
    C.LAZYSYM = new Set();
    const fx: Scope = { def: d, fresh: new Map(), binds: [] };
    const ps = fun_of(d).live.map(([, x]) => name_local(fx, x));
    ps.forEach((p, j) => fx.binds.push([p, `$${j}`]));
    const lzd = C.LAZY.get(d) ?? [];
    ps.forEach((p, j) => lzd[j] && !thunkFree(d, j) && (C.LAZYSYM.add(p), forceType(fname, p, fun_of(d).live[j][2])));
    DEFPARAMS.set(d, ps);
    const innerBody = cl_func(fx, fun_of(d).h!, tld_of(d).T, ps, true);
    const bindings = fx.binds.map(([v, e]) => `(${v} ${e})`).join("\n          ");
    const ig = ignorableBinds(fx.binds, innerBody, "        ");
    const letForm =
      fx.binds.length === 0
        ? innerBody
        : `(let* (${bindings})\n${ig}        ${innerBody})`;
    C.ANALYSIS.set(d, { params: ps, body: letForm });
    return pc ? `      (${i}\n       ${letForm})` : `    ${letForm}`;
  });

  const letVars = [`($pc ${loop.indexOf(k)})`, ...extraBinds].join(" ");
  const loopBody = pc
    ? `(let (${letVars})\n    (cl:prog ()\n     :loop\n      (cl:ecase $pc\n${arms.join("\n")})))`
    : `(cl:prog ()\n   :loop\n${arms[0]})`;

  const { cost: addedCost, callees } = inlineCallsIn(loopBody);
  const loopExpCost = loopBody.length + addedCost;
  C.EXP_COST.set(fname, loopExpCost);
  const suppressInline = loopExpCost > INLINE_CALLER_MAX && callees.length > 0;
  // A loop is where the time goes, and SBCL with compilation-speed above speed skips copy
  // propagation, local inlining and full constraint propagation, so a loop keeps the file's
  // policy up to INLINE_CALLER_MAX; HUGE_BODY_LEN is for generated tables, which run once.
  const huge = loopExpCost > INLINE_CALLER_MAX;
  const optDecl = huge ? hugeDecl() : "";
  const noInlineDecl = suppressInline ? `(declare (notinline ${callees.join(" ")}))\n  ` : "";

  return `${pc ? "" : ftypeDecl}(defun ${fname} (${entryParams.join(" ")})\n  ${optDecl}${noInlineDecl}${loopBody})\n`;
}

// ANSI Common Lisp external symbols (package-locked in SBCL)
const CL_LOCKED_SYMBOLS = new Set([
  "abort", "abs", "acons", "acos", "acosh", "add-method", "adjoin", "adjust-array",
  "adjustable-array-p", "allocate-instance", "alpha-char-p", "alphanumericp", "and",
  "append", "apply", "apropos", "apropos-list", "aref", "arithmetic-error",
  "arithmetic-error-operands", "arithmetic-error-operation", "array", "array-dimension",
  "array-dimension-limit", "array-dimensions", "array-displacement", "array-element-type",
  "array-has-fill-pointer-p", "array-in-bounds-p", "array-rank", "array-rank-limit",
  "array-row-major-index", "array-total-size", "array-total-size-limit", "arrayp",

  "ash", "asin", "asinh", "assert", "assoc", "assoc-if", "assoc-if-not", "atan", "atanh",
  "atom", "base-char", "base-string", "bignum", "bit", "bit-and", "bit-andc1", "bit-andc2",
  "bit-eqv", "bit-ior", "bit-nand", "bit-nor", "bit-not", "bit-orc1", "bit-orc2",
  "bit-vector", "bit-vector-p", "bit-xor", "block", "boole", "boole-1", "boole-2",
  "boole-and", "boole-andc1", "boole-andc2", "boole-b", "boole-c1", "boole-c2",
  "boole-clr", "boole-eqv", "boole-ior", "boole-nand", "boole-nor", "boole-orc1",
  "boole-orc2", "boole-set", "boole-xor", "boolean", "both-case-p", "boundp", "break",
  "broadcast-stream", "broadcast-stream-streams", "built-in-class", "butlast", "byte",
  "byte-position", "byte-size", "caaaar", "caaadr", "caaar", "caadar", "caaddr", "caadr",
  "caar", "cadaar", "cadadr", "cadar", "caddar", "cadddr", "caddr", "cadr",
  "call-arguments-limit", "call-method", "call-next-method", "car", "case", "catch",
  "ccase", "cdaaar", "cdaadr", "cdaar", "cdadar", "cdaddr", "cdadr", "cdar", "cddaar",
  "cddadr", "cddar", "cdddar", "cddddr", "cdddr", "cddr", "cdr", "ceiling", "cell-error",
  "cell-error-name", "cerror", "change-class", "char", "char-code", "char-code-limit",
  "char-downcase", "char-equal", "char-greaterp", "char-int", "char-lessp", "char-name",
  "char-not-equal", "char-not-greaterp", "char-not-lessp", "char-upcase", "char/=",
  "char<", "char<=", "char=", "char>", "char>=", "character", "characterp", "check-type",
  "cis", "class", "class-name", "class-of", "clear-input", "clear-output", "close",
  "clrhash", "code-char", "coerce", "compilation-speed", "compile", "compile-file",
  "compile-file-pathname", "compiled-function", "compiled-function-p", "compiler-macro",
  "compiler-macro-function", "complement", "complex", "complexp", "compute-applicable-methods",
  "compute-restarts", "concatenate", "concatenated-stream", "concatenated-stream-streams",
  "cond", "condition", "conjugate", "cons", "consp", "constantly", "constantp", "continue",
  "control-error", "copy-alist", "copy-list", "copy-pprint-dispatch", "copy-readtable",
  "copy-seq", "copy-structure", "copy-symbol", "copy-tree", "cos", "cosh", "count",
  "count-if", "count-if-not", "ctypecase", "debug", "decf", "declaim", "declaration",
  "declare", "decode-float", "decode-universal-time", "defclass", "defconstant",
  "defgeneric", "define-compiler-macro", "define-condition", "define-method-combination",
  "define-modify-macro", "define-setf-expander", "define-symbol-macro", "defmacro",
  "defmethod", "defpackage", "defparameter", "defsetf", "defstruct", "deftype", "defun",
  "defvar", "delete", "delete-duplicates", "delete-file", "delete-if", "delete-if-not",
  "delete-package", "denominator", "deposit-field", "describe", "describe-object",
  "destructuring-bind", "digit-char", "digit-char-p", "directory", "directory-namestring",
  "disassemble", "division-by-zero", "do", "do*", "do-all-symbols", "do-external-symbols",
  "do-symbols", "documentation", "dolist", "dotimes", "double-float", "double-float-epsilon",
  "double-float-negative-epsilon", "dpb", "dribble", "dynamic-extent", "ecase",
  "echo-stream", "echo-stream-input-stream", "echo-stream-output-stream", "ed", "eighth",
  "elt", "encode-universal-time", "end-of-file", "endp", "enough-namestring",
  "ensure-directories-exist", "ensure-generic-function", "eq", "eql", "equal", "equalp",
  "error", "etypecase", "eval", "eval-when", "evenp", "every", "exp", "export", "expt",
  "extended-char", "fboundp", "fceiling", "fdefinition", "ffloor", "fifth", "file-author",
  "file-error", "file-error-pathname", "file-length", "file-namestring", "file-position",
  "file-stream", "file-string-length", "file-write-date", "fill", "fill-pointer", "find",
  "find-all-symbols", "find-class", "find-if", "find-if-not", "find-method", "find-package",
  "find-restart", "find-symbol", "finish-output", "first", "fixnum", "flet", "float",
  "float-digits", "float-precision", "float-radix", "float-sign", "floating-point-inexact",
  "floating-point-invalid-operation", "floating-point-overflow", "floating-point-underflow",
  "floatp", "floor", "fmakunbound", "force-output", "format", "formatter", "fourth",
  "fresh-line", "fround", "ftruncate", "ftype", "funcall", "function", "function-keywords",
  "function-lambda-expression", "functionp", "gcd", "generic-function", "gensym",
  "gentemp", "get", "get-decoded-time", "get-dispatch-macro-character", "get-internal-real-time",
  "get-internal-run-time", "get-macro-character", "get-output-stream-string", "get-properties",
  "get-setf-expansion", "get-universal-time", "getf", "gethash", "go", "graphic-char-p",
  "handler-bind", "handler-case", "hash-table", "hash-table-count", "hash-table-p",
  "hash-table-rehash-size", "hash-table-rehash-threshold", "hash-table-size",
  "hash-table-test", "host-namestring", "identity", "if", "ignorable", "ignore",
  "ignore-errors", "imagpart", "import", "in-package", "incf", "initialize-instance",
  "inline", "input-stream-p", "inspect", "integer", "integer-decode-float", "integer-length",
  "integerp", "interactive-stream-p", "intern", "internal-time-units-per-second",
  "intersection", "invalid-method-error", "invoke-debugger", "invoke-restart",
  "invoke-restart-interactively", "isqrt", "keyword", "keywordp", "labels", "lambda",
  "lambda-list-keywords", "lambda-parameters-limit", "last", "lcm", "ldb", "ldb-test",
  "ldiff", "least-negative-double-float", "least-negative-long-float",
  "least-negative-normalized-double-float", "least-negative-normalized-long-float",
  "least-negative-normalized-short-float", "least-negative-normalized-single-float",
  "least-negative-short-float", "least-negative-single-float", "least-positive-double-float",
  "least-positive-long-float", "least-positive-normalized-double-float",
  "least-positive-normalized-long-float", "least-positive-normalized-short-float",
  "least-positive-normalized-single-float", "least-positive-short-float",
  "least-positive-single-float", "length", "let", "let*", "lisp-implementation-type",
  "lisp-implementation-version", "list", "list*", "list-all-packages", "list-length",
  "listen", "listp", "load", "load-logical-pathname-translations", "load-time-value",
  "locally", "log", "logand", "logandc1", "logandc2", "logbitp", "logcount", "logeqv",
  "logical-pathname", "logical-pathname-translations", "logior", "lognand", "lognor",
  "lognot", "logorc1", "logorc2", "logtest", "logxor", "long-float", "long-float-epsilon",
  "long-float-negative-epsilon", "long-site-name", "loop", "loop-finish", "lower-case-p",
  "machine-instance", "machine-type", "machine-version", "macro-function", "macroexpand",
  "macroexpand-1", "macrolet", "make-array", "make-broadcast-stream", "make-concatenated-stream",
  "make-condition", "make-dispatch-macro-character", "make-echo-stream", "make-hash-table",
  "make-instance", "make-instances-obsolete", "make-list", "make-load-form",
  "make-load-form-saving-slots", "make-method", "make-package", "make-pathname",
  "make-random-state", "make-sequence", "make-string", "make-string-input-stream",
  "make-string-output-stream", "make-symbol", "make-synonym-stream", "make-two-way-stream",
  "makunbound", "map", "map-into", "mapc", "mapcan", "mapcar", "mapcon", "maphash",
  "mapl", "maplist", "mask-field", "max", "member", "member-if", "member-if-not", "merge",
  "merge-pathnames", "method", "method-combination", "method-combination-error",
  "method-qualifiers", "min", "minusp", "mismatch", "mod", "most-negative-double-float",
  "most-negative-fixnum", "most-negative-long-float", "most-negative-short-float",
  "most-negative-single-float", "most-positive-double-float", "most-positive-fixnum",
  "most-positive-long-float", "most-positive-short-float", "most-positive-single-float",
  "muffle-warning", "multiple-value-bind", "multiple-value-call", "multiple-value-list",
  "multiple-value-prog1", "multiple-value-setq", "multiple-values-limit", "name-char",
  "namestring", "nbutlast", "nconc", "next-method-p", "nil", "nintersection", "ninth",
  "no-applicable-method", "no-next-method", "not", "notany", "notevery", "notinline",
  "nreconc", "nreverse", "nset-difference", "nset-exclusive-or", "nstring-capitalize",
  "nstring-downcase", "nstring-upcase", "nsublis", "nsubst", "nsubst-if", "nsubst-if-not",
  "nsubstitute", "nsubstitute-if", "nsubstitute-if-not", "nth", "nth-value", "nthcdr",
  "null", "number", "numberp", "numerator", "nunion", "oddp", "open", "open-stream-p",
  "optimize", "or", "otherwise", "output-stream-p", "package", "package-error",
  "package-error-package", "package-name", "package-nicknames", "package-shadowing-symbols",
  "package-use-list", "package-used-by-list", "packagep", "pairlis", "parse-error",
  "parse-integer", "parse-namestring", "pathname", "pathname-device", "pathname-directory",
  "pathname-host", "pathname-match-p", "pathname-name", "pathname-type", "pathname-version",
  "pathnamep", "peek-char", "phase", "pi", "plusp", "pop", "position", "position-if",
  "position-if-not", "pprint", "pprint-dispatch", "pprint-exit-if-list-exhausted",
  "pprint-fill", "pprint-indent", "pprint-linear", "pprint-logical-block", "pprint-newline",
  "pprint-pop", "pprint-tab", "pprint-tabular", "prin1", "prin1-to-string", "princ",
  "princ-to-string", "print", "print-not-readable", "print-not-readable-object",
  "print-object", "print-unreadable-object", "probe-file", "proclaim", "prog", "prog*",
  "prog1", "prog2", "progn", "program-error", "progv", "provide", "psetf", "psetq",
  "push", "pushnew", "quote", "random", "random-state", "random-state-p", "rassoc",
  "rassoc-if", "rassoc-if-not", "ratio", "rational", "rationalize", "rationalp", "read",
  "read-byte", "read-char", "read-char-no-hang", "read-delimited-list", "read-from-string",
  "read-line", "read-preserving-whitespace", "read-sequence", "reader-error", "readtable",
  "readtable-case", "readtablep", "real", "realp", "realpart", "reduce", "reinitialize-instance",
  "rem", "remf", "remhash", "remove", "remove-duplicates", "remove-if", "remove-if-not",
  "remove-method", "remprop", "rename-file", "rename-package", "replace", "require",
  "rest", "restart", "restart-bind", "restart-case", "restart-name", "return",
  "return-from", "revappend", "reverse", "room", "rotatef", "round", "row-major-aref",
  "rplaca", "rplacd", "safety", "satisfies", "sbit", "scale-float", "schar", "search",
  "second", "sequence", "serious-condition", "set", "set-difference",
  "set-dispatch-macro-character", "set-exclusive-or", "set-macro-character",
  "set-pprint-dispatch", "set-syntax-from-char", "setf", "setq", "seventh", "shadow",
  "shadowing-import", "shared-initialize", "shiftf", "short-float", "short-float-epsilon",
  "short-float-negative-epsilon", "short-site-name", "signal", "signed-byte", "signum",
  "simple-array", "simple-base-string", "simple-bit-vector", "simple-bit-vector-p",
  "simple-condition", "simple-condition-format-arguments", "simple-condition-format-control",
  "simple-error", "simple-string", "simple-string-p", "simple-type-error", "simple-vector",
  "simple-vector-p", "simple-warning", "sin", "single-float", "single-float-epsilon",
  "single-float-negative-epsilon", "sinh", "sixth", "sleep", "slot-boundp", "slot-exists-p",
  "slot-makunbound", "slot-missing", "slot-unbound", "slot-value", "software-type",
  "software-version", "some", "sort", "space", "special", "special-operator-p", "speed",
  "sqrt", "stable-sort", "standard", "standard-char", "standard-char-p", "standard-class",
  "standard-generic-function", "standard-method", "standard-object", "step",
  "storage-condition", "store-value", "stream", "stream-element-type", "stream-error",
  "stream-error-stream", "stream-external-format", "streamp", "string", "string-capitalize",
  "string-downcase", "string-equal", "string-greaterp", "string-left-trim", "string-lessp",
  "string-not-equal", "string-not-greaterp", "string-not-lessp", "string-right-trim",
  "string-stream", "string-trim", "string-upcase", "string/=", "string<", "string<=",
  "string=", "string>", "string>=", "stringp", "structure", "structure-class",
  "structure-object", "style-warning", "sublis", "subseq", "subsetp", "subst", "subst-if",
  "subst-if-not", "substitute", "substitute-if", "substitute-if-not", "subtypep", "svref",
  "sxhash", "symbol", "symbol-function", "symbol-macrolet", "symbol-name", "symbol-package",
  "symbol-plist", "symbol-value", "symbolp", "synonym-stream", "synonym-stream-symbol",
  "t", "tagbody", "tailp", "tan", "tanh", "tenth", "terpri", "the", "third", "throw",
  "time", "trace", "translate-logical-pathname", "translate-pathname", "tree-equal",
  "truename", "truncate", "two-way-stream", "two-way-stream-input-stream",
  "two-way-stream-output-stream", "type", "type-error", "type-error-datum",
  "type-error-expected-type", "type-of", "typecase", "typep", "unbound-slot",
  "unbound-slot-instance", "unbound-variable", "undefined-function", "unexport", "unintern",
  "union", "unless", "unread-char", "unsigned-byte", "untrace", "unuse-package",
  "unwind-protect", "update-instance-for-different-class",
  "update-instance-for-redefined-class", "upgraded-array-element-type",
  "upgraded-complex-part-type", "upper-case-p", "use-package", "use-value",
  "user-homedir-pathname", "values", "values-list", "variable", "vector", "vector-pop",
  "vector-push", "vector-push-extend", "vectorp", "warn", "warning", "when",
  "wild-pathname-p", "with-accessors", "with-compilation-unit", "with-condition-restarts",
  "with-hash-table-iterator", "with-input-from-string", "with-open-file", "with-open-stream",
  "with-output-to-string", "with-package-iterator", "with-simple-restart", "with-slots",
  "with-standard-io-syntax", "write", "write-byte", "write-char", "write-line",
  "write-sequence", "write-string", "write-to-string", "y-or-n-p", "yes-or-no-p", "zerop",
]);

function host_in(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "Nat"
    ? `(nat-in ${x})`
    : k === "F32"
      ? `(f32-round ${x})`
      : k === "String"
        ? `(str-in ${x})`
        : x;
}

function host_out(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "String" ? `(bstr->string ${x})` : x;
}


// An F32 operation: one of the primitives on F32 (CL_OPERATIONS f32_*).
function f32Prim(k: Name): boolean {
  return Boolean(intr_of(k)) && op_name(k).startsWith("f32_");
}

// The defs among ks that can reach F32 work, through the calls and function
// values in their bodies: a def that does an F32 operation, that calls one of
// another package whose interface says it can (or does not say), or that
// calls one of these. Found by the least fixpoint over the call graph.
function f32Work(ks: Name[]): Set<Name> {
  const own = new Set(ks);
  const work = new Set<Name>();
  const callers = new Map<Name, Name[]>();
  for (const k of ks) {
    let direct = false;
    term_any(fun_of(k).h!, (s) => {
      if (s.$ !== "Ref") return false;
      if (f32Prim(s.k)) direct = true;
      else if (intr_of(s.k)) return false;
      else if (own.has(s.k)) {
        const cs = callers.get(s.k) ?? [];
        cs.push(k);
        callers.set(s.k, cs);
      } else if (isExtern(s.k, "def")) {
        if (ifaceOf(s.k, "def")?.fns[s.k.slice(s.k.indexOf(":") + 1)]?.f32 !== false) direct = true;
      }
      return false;
    });
    if (direct) work.add(k);
  }
  const todo = [...work];
  while (todo.length > 0) {
    for (const c of callers.get(todo.pop()!) ?? []) {
      if (!work.has(c)) {
        work.add(c);
        todo.push(c);
      }
    }
  }
  return work;
}

// body, run with the float traps masked when the public function k can reach
// F32 work or takes an F32 from the host (f32-round of a double past the
// largest F32 overflows).
function f32Entry(k: Name, body: string): string {
  const takes = fun_of(k).live.some(([, , A]) => ty_adt(A)?.k === "F32");
  return C.F32_WORK.has(k) || takes ? `(ieee-floats\n    ${body})` : body;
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
// symbol ($s.., $mv.., $r, $peel, $cur..), "public entry" for a public wrapper. The
// runtime's functions come from no def and have neither.
export type Origin = { def: string; file: string; line: number; variant: string | null };

const ORIGIN_SUFFIXES: [RegExp, string | ((twin: string) => string)][] = [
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
  const texts = new Map<string, string[]>();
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
    let lines = texts.get(file);
    if (!lines) texts.set(file, (lines = fs.readFileSync(file, "utf8").split("\n")));
    const re = new RegExp(`^\\s*(?:@unsafe\\s+)?def\\s+${def.replace(/[.]/g, "\\.")}(?![\\w.])`);
    const at = lines.flatMap((l, i) => (re.test(l) ? [i + 1] : []));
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

// With a --runtime-package: the core's own policy, since a declaim ends with the file it is
// in and the runtime's does not reach the core. With --debug as well, a stop when the runtime
// was not written with --debug, whose functions would keep no frames and check nothing.
function debugRuntimeCheck(pkg: string): string[] {
  if (!C.DEBUG) return [POLICY, ``];
  const rt = C.RUNTIME_PKG!.toUpperCase();
  return [
    POLICY_DEBUG,
    `(eval-when (:compile-toplevel :load-toplevel :execute)`,
    `  (unless (find-symbol "${DEBUG_MARK.toUpperCase()}" "${rt}")`,
    `    (error "bend: ${pkg} was emitted with --debug and its runtime ${C.RUNTIME_PKG} was not: write it with --runtime <outdir> --runtime-package ${C.RUNTIME_PKG} --debug")))`,
    ``,
  ];
}

export function configure(o: { runtimePackage?: string; basePackage?: string; iface?: string }): void {
  C.RUNTIME_PKG = o.runtimePackage ?? null;
  C.BASE_PKG = o.basePackage ?? null;
  C.IFACE_DIR = null;
  if (o.iface) ifaceDir(o.iface);
}

export async function emitCl(
  corePath: string,
  outDir: string,
  pkgOverride?: string,
  opts?: { arena?: boolean; report?: readonly string[]; debug?: boolean },
): Promise<{ lispPath: string; exports: string[]; pub: Record<Name, string>; report: string[] }> {
  C.ARENA = Boolean(opts?.arena);
  C.DEBUG = Boolean(opts?.debug);
  C.ARENA_REPORT = [];
  const wanted = opts?.report ?? [];
  for (const p of wanted) if (!(REPORT_PASSES as readonly string[]).includes(p)) die(`unknown pass for the report: ${p} (known: ${REPORT_PASSES.join(", ")})`);
  C.REPORT = [];
  C.REPORTING = wanted.length > 0;
  C.THUNK_WHY = new Map();
  C.THUNK_WHY_FIRST = new Map();
  const fullPath = path.resolve(corePath);
  const ifaceSource = C.BASE_SELF ? "Base" : fullPath;
  C.EXPORTED = C.EXPORTS ? new Set(C.EXPORTS[ifaceSource] ?? []) : null;
  ifaceLoad();
  const source = C.IFACE_DIR ? sourceHash(ifaceSource) : undefined;
  C.IFACE_EMIT = C.IFACE_DIR ? { emitter: emitterHash(), imports: new Map(), uses: new Map() } : null;
  C.ROOT_DIR = path.dirname(fullPath);
  const book = Bend.book_nil();
  const seen = new Map<string, string | null>();
  try {
    await Bend.book_load(book, fullPath, "", seen);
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

  // Collect all public non-IO, non-Base definitions
  // (for Base itself: every function of Base that runs and the runtime does not have)
  const outs = [...new Set(C.FL.book.order)].filter((k) => {
    const t = tld_of(k);
    if (isExtern(k, "def")) return false;
    if (C.BASE_SELF) return false;
    if (!done_live(t) || t.b || t.x !== 0) return false;
    if (isIOType(t.T)) return false;
    return true;
  });
  if (C.BASE_SELF) {
    // the book holds Base and nothing else: its data types, and with --iface every function
    // that runs and the runtime does not have
    for (const k of Object.keys(C.FL.book.tlds)) {
      const t = C.FL.book.tlds[k];
      if (t?.$ === "ADT" && t.c.length > 0 && baseData(k, "type")) C.FL.usedAdts.add(k);
      if (C.IFACE_DIR && fun_runs(t) && t.x === 0 && !intr_of(k) && !isIOType(t.T)) outs.push(k);
    }
  }

  // Also include all constructors of public ADTs declared in the root module
  for (const k of C.FL.book.order) {
    const t = tld_of(k);
    if (t?.$ === "ADT" && !t.b && !k.includes(":")) {
      for (const c of t.c) {
        if (!CL_OPTIMIZED[k] && !WORDS[k]) {
          C.FL.usedCtrs.add(c.k);
        }
      }
    }
  }

  // Standalone, the file carries only what the entry module's public functions reach. With
  // --iface a module's package is the same for every importer, so it keeps every function.
  file_book(C.IFACE_DIR ? outs : outs.filter((k) => !k.includes(":")));

  // Emit all reachable defs in topological post-order (callees before callers)
  // so SBCL can inline `(declaim (inline ...))` leaf helpers into loops.
  // Visit dependencies of an entire mutual tail-loop SCC together so none of
  // its helpers are defined after a member of the SCC that inlines it.
  const visitedTopo = new Set<Name>();
  const topoOrder: Name[] = [];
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
      if (C.FL.srcs.has(m)) topoOrder.push(m);
    }
  };
  for (const k of C.FL.srcs) visitTopo(k);

  const reachableDefs = topoOrder
    .map((k) => [k, tld_of(k)] as [Name, Bend.Def])
    .filter(([, d]) => fun_runs(d));

  // An @unsafe def that may use a non-Data value twice is refused; one of Base's
  // is emitted as a function that signals, so Base still builds.
  C.DUP_STUBS = new Map();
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
  C.PAIR_PARTS = new Map();
  C.RECORD_KINDS = new Map();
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
  C.SINGLE_CALL = new Set<Name>();
  if (reachableDefs.length > HUGE_UNIT_DEFS) {
    for (const [k] of reachableDefs) {
      if ((refCount.get(k) ?? 0) < 2) C.SINGLE_CALL.add(k);
    }
  }

  const updateLazy = (): boolean => {
    let changed = false;
    for (const [d, { params, body }] of C.ANALYSIS) {
      const old = C.LAZY.get(d) ?? params.map(() => false);
      const tree = sx_parse(body);
      const now = params.map((q, j) => old[j] || !tree.some((t) => sx_strict(t, q)));
      if (now.some((v, j) => v !== old[j])) changed = true;
      C.LAZY.set(d, now);
      const fname = name_id("$", d);
      if (loop_of(d).length === 0 && tree.length === 1) {
        const budget = { n: CHEAP_MAX };
        if (cheapSx(tree[0], budget)) C.CHEAP_DEFS.set(fname, CHEAP_MAX - budget.n);
      }
    }
    C.ANALYSIS.clear();
    return changed;
  };

  // Emit until the lazy parameters stop changing. A parameter only ever
  // turns lazy, so this ends. Updating after each def lets callees' laziness
  // propagate up topological order in the same round.
  C.LAZY = new Map();
  C.THUNKFREE = new Map();
  C.FORCE_TYPES = new Map();
  C.CHEAP_DEFS = new Map();
  let rawDefTexts: string[] = [];
  // Each round that changes something turns a parameter lazy, turns one not
  // thunk-free, or drops a def from SINGLE_CALL; CHEAP_DEFS follows from those.
  const paramCount = reachableDefs.reduce((n, [k]) => n + fun_of(k).live.length, 0);
  const maxRounds = Math.max(100, (reachableDefs.length + 2 * paramCount) * 2 + 20);
  for (let round = 0; ; round++) {
    C.INLINE_COST = new Map();
    C.EXP_COST = new Map();
    C.TWIN_INLINE = new Set();
    C.LITS_TABLES = new Map();
    C.ANALYSIS = new Map();
    C.THUNKED = new Map();
    C.THUNK_WHY = new Map();
    C.PICK_SEEN = new Map();
    const lastCheap = C.CHEAP_DEFS;
    C.CHEAP_DEFS = new Map();
    let changed = false;
    rawDefTexts = [];
    for (const [k] of reachableDefs) {
      const def = cl_def(k);
      if (def) rawDefTexts.push(def);
      if (updateLazy()) changed = true;
    }
    if (C.CHEAP_DEFS.size !== lastCheap.size || [...C.CHEAP_DEFS].some(([f, n]) => lastCheap.get(f) !== n)) changed = true;
    // A parameter some call site passed a thunk is no longer thunk-free.
    for (const [k, v] of C.THUNKED) {
      const tf = C.THUNKFREE.get(k) ?? [];
      v.forEach((got, i) => {
        if (got && tf[i] !== false) {
          tf[i] = false;
          const first = C.THUNK_WHY_FIRST.get(k) ?? [];
          first[i] = C.THUNK_WHY.get(k)?.[i];
          C.THUNK_WHY_FIRST.set(k, first);
          if (C.LAZY.get(k)?.[i]) changed = true;
        }
      });
      C.THUNKFREE.set(k, tf);
    }
    // A single-call helper whose caller is inlined and called from several
    // places is expanded wherever the caller is: it has as many call sites, so
    // it is no table node; it may be inlined too (the next round decides). A
    // caller that is itself single-call does not count, so a chain of table
    // nodes under an inlined function stays out of line.
    for (const k of C.SINGLE_CALL) {
      const c = lastCaller.get(k);
      if (c !== undefined && (refCount.get(c) ?? 0) >= 2 && C.INLINE_COST.has(name_id("$", c))) {
        C.SINGLE_CALL.delete(k);
        changed = true;
      }
    }
    if (!changed) break;
    if (round > maxRounds) die(`lazy parameters did not settle in ${maxRounds} rounds`);
  }
  reportPicks(reachableDefs.map(([k]) => k));
  // Eager arguments: each lazy parameter, thunk-free or not, and why not.
  for (const [k] of reachableDefs) {
    const lz = C.LAZY.get(k) ?? [];
    fun_of(k).live.forEach(([, p], i) => {
      if (!lz[i]) return;
      const fn = name_id("$", k);
      if (thunkFree(k, i)) return report("eager", fn, `applied, parameter ${p} never holds a thunk`);
      const why =
        openAbi(k)
          ? `parameter ${p} may hold a thunk: with --iface a core of another module may call ${reportRef(fn)} and pass one`
          : (C.THUNK_WHY.get(k)?.[i] ?? C.THUNK_WHY_FIRST.get(k)?.[i] ?? `parameter ${p} may hold a thunk: a call passed one`);
      report("eager", fn, `declined: ${why}`);
    });
  }
  const defTexts = forceTypesCl(loopTypesCl(buildCl(reuseCl(pairCl(unwindCl(rebuildCl(peelCl(fwdCl(rawDefTexts)), rebuildCtors()))), reuseTypes(reachableDefs.map(([k]) => k))))));

  // Also ensure any ADT referenced in public wrapper signatures is emitted.
  // (Base has no public functions: a core calls Base's by their own symbols)
  const rootOuts = C.BASE_SELF ? [] : outs.filter((k) => !k.includes(":"));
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
  const usedAdts = new Set<Name>(C.FL.usedAdts);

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
  for (const ck of C.FL.usedCtrs) {
    const ctr = C.FL.book.ctrs[ck];
    if (ctr && !isExtern(ck, "ctor") && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f] && !RUNTIME_BUILTINS.has(ctr.f)) {
      usedAdts.add(ctr.f);
    }
  }
  for (const adtName of usedAdts) {
    const adt = tld_of(adtName);
    if (adt?.$ === "ADT") {
      for (const c of adt.c) C.FL.usedCtrs.add(c.k);
    }
  }

  for (const ck of C.FL.usedCtrs) {
    if (isExtern(ck, "ctor") || isBuiltinCtr(ck) || emittedTags.has(ck)) continue;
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
      const slotDefs = slots
        .map((s) => {
          // Only attach :type when the default initform satisfies the type or when
          // the type is a built-in scalar/list/string type.
          const init = clSlotDefault(s.ty);
          const hasValidInit =
            s.ty === "bend-nat" ||
            s.ty === "bend-u32" ||
            s.ty === "single-float" ||
            s.ty === "string" ||
            s.ty === "bend-str" ||
            s.ty === "bend-string-val" ||
            s.ty === "list" ||
            s.ty === "boolean" ||
            s.ty === "t";
          const typeSpec = hasValidInit ? ` :type ${s.ty}` : "";
          return `  (${s.name} ${init}${typeSpec}${C.REUSED.has(sym) ? "" : " :read-only t"})`;
        })
        .join("\n");
      structLines.push(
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
    const internal = name_id("$", k);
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
    const baseCands = [clPublicSym(k), clExactSym(k), k.toLowerCase()];
    const cands = [...baseCands, ...baseCands.map((s) => `bend-${s}`)];
    let kebab = cands.find((s) => !taken(s));
    if (!kebab) {
      const stem = `bend-${clPublicSym(k)}`;
      for (let i = 2; !kebab; i++) {
        const cand = `${stem}-${i}`;
        if (!taken(cand)) kebab = cand;
      }
    }
    const exact = taken(clExactSym(k)) ? kebab : clExactSym(k);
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

  const stem = path.basename(corePath, ".bend");
  const pkgName = pkgOverride ?? `bend.${stem === "core" ? path.basename(path.dirname(fullPath)) : stem}`;
  const shadowClause =
    shadowSyms.size > 0
      ? `  (:shadow ${[...shadowSyms].sort().map((s) => `#:${s}`).join(" ")})\n`
      : "";

  const exportsList = [...exportSyms].sort().map((s) => `   #:${s}`).join("\n");

  const origin = originResolver(seen, pubDef);
  const origins = new Map<string, Origin>();

  const lisp = [
    C.BASE_SELF
      ? `;;;; Generated by bend-emit-cl: Base's data types${C.IFACE_DIR ? " and functions" : ""}, the same to every emitted core. Do not edit; rebuild.`
      : `;;;; Generated by bend-emit-cl from ${path.basename(corePath)}. Do not edit; rebuild.`,
    `(defpackage #:${pkgName}`,
    C.RUNTIME_PKG ? `  (:use #:cl #:${C.RUNTIME_PKG})` : `  (:use #:cl)`,
    shadowClause + `  (:export`,
    exportsList,
    `   ))`,
    ``,
    `(in-package #:${pkgName})`,
    ``,
    ...(C.RUNTIME_PKG ? debugRuntimeCheck(pkgName) : [`; ---- Runtime ----`, clRuntime(), ...(C.FWD_USED ? [``, CL_FWD_RUNTIME] : []), ``]),
    `; ---- Data Structures ----`,
    ...structLines,
    ...deftypeLines,
    ``,
    ...(C.LITS_TABLES.size > 0 ? [`; ---- Tables ----`, ...C.LITS_TABLES.values()] : []),
    `; ---- Compiled Definitions ----`,
    ...originLines(defTexts, origin, origins),
    `; ---- Public Exports ----`,
    ...originLines(pubLines, origin, origins),
  ].join("\n");

  if (C.IFACE_DIR && (source === undefined || source !== sourceHash(ifaceSource))) {
    die(`${ifaceSource} changed during emit: emit it again`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const lispPath = path.join(path.resolve(outDir), `${stem}.lisp`);
  fs.writeFileSync(lispPath, lisp);
  writeOriginMap(lispPath, pkgName, origins);
  if (C.IFACE_DIR && C.IFACE_EMIT && source !== undefined) {
    const st = symtab();
    const iface: Iface = { package: pkgName, source: ifaceSource, fns: {}, ctors: {}, types: {}, pubs: pubName, uses: {} };
    for (const [k] of reachableDefs) {
      const lz = C.LAZY.get(k) ?? [];
      iface.fns[k] = { sym: name_id("$", k), lazy: fun_of(k).live.map((_, i) => Boolean(lz[i])), f32: C.F32_WORK.has(k) };
      if (C.EXPORTED && !C.EXPORTED.has(k)) iface.fns[k].closed = true;
    }
    for (const from of [...C.IFACE_EMIT.uses.keys()].sort()) iface.uses[from] = [...C.IFACE_EMIT.uses.get(from)!].sort();
    for (const k of emittedTags) iface.ctors[k] = st.ctor.get(k) ?? clCtorSym(js_tag(k));
    for (const k of usedAdts) {
      const adt = tld_of(k);
      if (adt?.$ === "ADT" && adt.c.length > 0) iface.types[k] = st.type.get(k) ?? clCtorSym(js_tag(k));
    }
    const imports = [...C.IFACE_EMIT.imports].map(([source, hash]) => ({ source, hash }));
    imports.sort((a, b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0);
    iface.fingerprint = {
      schema: IFACE_SCHEMA, emitter: C.IFACE_EMIT.emitter, options: ifaceOptions(C.BASE_SELF), source, imports,
    };
    // Emitters run side by side and each reads every interface in the directory: the file
    // gets its name only when it is whole.
    const to = path.join(C.IFACE_DIR, `${pkgName}.iface.json`);
    fs.writeFileSync(`${to}.${process.pid}.tmp`, JSON.stringify(iface, null, 1) + "\n");
    fs.renameSync(`${to}.${process.pid}.tmp`, to);
  }
  const reportOut = reportLines(wanted, origin);
  C.REPORT = [];
  C.REPORTING = false;
  return { lispPath, exports: [...exportSyms].sort(), pub: pubName, report: reportOut };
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

// ---- describe: the root module's functions and the data they take ----
// For the conformance harness: each public function's live parameters and
// result as a type tree, and every data type reached, with the Bend name of
// each constructor and the Lisp symbols the emitter gives it. It reads the
// book the same way emitCl does and emits nothing.

export type Ty =
  | { k: "nat" | "u32" | "char" | "bool" | "string" | "cmp" }
  | { k: "list"; e: Ty }
  | { k: "pair"; a: Ty; b: Ty; lin?: true } // lin: A & B (Sigma<&1, ..>), which is Type; else +Sigma<A, _ => B>, which is Data
  | { k: "adt"; id: string }
  | { k: "no"; why: string };

export interface CtorD {
  key: Name; // book key, "<module>:<Name>" for an imported module
  tag: string; // the constructor's name without its module
  sym: string; // Lisp struct symbol (make-<sym>, +<sym>+, <sym>-p)
  fields: { name: string; acc: string; ty: Ty }[];
}
export interface AdtD {
  id: string;
  key: Name; // the type's book key
  base: boolean; // declared in Base (named without a module in Bend source)
  args: Ty[]; // type arguments, quantities dropped
  ctors: CtorD[];
}
export interface FnD {
  key: Name;
  pub: string; // the public defun's symbol in the package
  declared: number; // live params in the def's header; the rest are lambdas of its body
  erased: number; // erased params in the def's header (a call in Bend must pass them)
  params: { name: string; ty: Ty }[];
  ret: Ty;
}

export async function describe(corePath: string): Promise<{ fns: FnD[]; adts: Record<string, AdtD> }> {
  C.IFACE_EMIT = null;
  ifaceLoad();
  C.ROOT_DIR = path.dirname(path.resolve(corePath));
  const book = Bend.book_nil();
  try {
    await Bend.book_load(book, path.resolve(corePath), "", new Map());
    Bend.book_valid(book, 0);
  } catch (e: unknown) {
    if (e && typeof e === "object" && (e as { $?: string }).$ === "Err") {
      throw new Error(Bend.err_show(e as Bend.Err));
    }
    throw e;
  }
  C.FL = file_new(book);
  DEFPARAMS.clear();
  const adts: Record<string, AdtD> = {};
  const tyOf = (A: HTerm | null, depth = 0): Ty => {
    if (depth > 20) return { k: "no", why: "deep" };
    const adt = ty_adt(A);
    if (!adt) return { k: "no", why: A ? Bend.term_wnf(C.FL.book, A).$ : "null" };
    const xs = adt.x.filter((x) => Bend.term_wnf(C.FL.book, x).$ !== "Qua");
    switch (adt.k) {
      case "Nat": return { k: "nat" };
      case "U32": return { k: "u32" };
      case "Char": return { k: "char" };
      case "Bool": return { k: "bool" };
      case "String": return { k: "string" };
      case "Cmp": return { k: "cmp" };
      case "List": return { k: "list", e: tyOf(xs.at(-1) ?? null, depth + 1) };
      case "Sigma": {
        const [a, b] = xs;
        const q = adt.x.map((x) => Bend.term_wnf(C.FL.book, x)).find((x) => x.$ === "Qua") as { q: { $: string } } | undefined;
        const p: Ty = { k: "pair", a: tyOf(a, depth + 1), b: tyOf(Bend.term_wnf(C.FL.book, Bend.App(b, DUMMY)), depth + 1) };
        if (q?.q.$ === "Lone") p.lin = true;
        return p;
      }
    }
    if (CL_OPTIMIZED[adt.k] || WORDS[adt.k]) return { k: "no", why: adt.k };
    const tld = tld_of(adt.k);
    if (tld?.$ !== "ADT" || tld.c.length === 0) return { k: "no", why: adt.k };
    const args = xs.map((x) => tyOf(x, depth + 1));
    const id = adt.k + (args.length ? "<" + args.map((a) => JSON.stringify(a)).join(",") + ">" : "");
    if (!adts[id]) {
      const d: AdtD = { id, key: adt.k, base: !!tld.b, args, ctors: [] };
      adts[id] = d;
      for (const c of tld.c) {
        if (adt.r.includes(c.k)) continue;
        const sym = ctorName(c.k);
        d.ctors.push({
          key: c.k,
          tag: js_tag(c.k),
          sym,
          fields: ctr_live(c, adt.x).map(([, f, T]) => ({
            name: f,
            acc: ctorName(c.k, (s) => `${s}-${clSlotSym(f)}`),
            ty: tyOf(T, depth + 1),
          })),
        });
      }
    }
    return { k: "adt", id };
  };
  const fns: FnD[] = [];
  for (const k of new Set(C.FL.book.order)) {
    if (k.includes(":")) continue;
    const t = tld_of(k);
    if (!done_live(t) || t.b || t.x !== 0) continue;
    if (isIOType(t.T)) continue;
    const { live, ret } = fun_of(k);
    const head = tele_unbind(t.T).doms.slice(0, t.n);
    const declared = head.filter(dom_live).length;
    const ex = clExactSym(k);
    fns.push({
      key: k,
      pub: CL_LOCKED_SYMBOLS.has(ex) ? `bend-${ex}` : ex,
      declared,
      erased: head.length - declared,
      params: live.map(([, n, A]) => ({ name: n, ty: tyOf(A) })),
      ret: tyOf(ret),
    });
  }
  return { fns, adts };
}

// ---- Command Line ----

function cliHelp(): string {
  return [
    "usage: bend-emit-cl <core.bend> <outdir> [options]",
    "",
    "Compile a pure Bend 2 core into a standalone, typed Common Lisp file.",
    "",
    "Options:",
    "  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)",
    "  --base-package <pkg>    Share Base data types under this Lisp package; with --iface, Base's functions too",
    "  --runtime-package <pkg> Use the runtime of this Lisp package; the core carries no copy",
    "  --runtime <outdir>      Write that package as <outdir>/runtime.lisp and stop (with --runtime-package)",
    "  --iface <dir>           One package per Bend module: read the imports' interfaces from <dir>, write this core's there",
    "  --base <outdir>         Write Base's data types and functions as <outdir>/base.lisp and stop (with --base-package, --iface)",
    "  --exports <file>        With --iface: the export table, JSON { <source>: [<def>, ...] }; a def of this module that",
    "                          is not listed is closed to other modules, and its parameters are freed of thunks",
    "  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;",
    "                          default: all of eager, pairs, reuse, build, fwd, rebuild, frames, pick, peel):",
    "                          whether the pass applied, or what stopped it",
    "  --arena                 Run each public function in an arena (SBCL), where its types allow it",
    "  --debug                 Compile for tracing a failure back to Bend: safety 3, debug 2, speed 1, every",
    "                          pass as without it; with --runtime, a runtime for such cores",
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
  let runtimeOut: string | undefined;
  let baseOut: string | undefined;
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
    } else if (a === "--base-package") {
      if (i + 1 >= args.length) die("--base-package requires an argument");
      C.BASE_PKG = args[++i];
    } else if (a === "--runtime-package") {
      if (i + 1 >= args.length) die("--runtime-package requires an argument");
      C.RUNTIME_PKG = args[++i];
    } else if (a === "--runtime") {
      if (i + 1 >= args.length) die("--runtime requires an output directory");
      runtimeOut = args[++i];
    } else if (a === "--iface") {
      if (i + 1 >= args.length) die("--iface requires a directory");
      ifaceDir(args[++i]);
    } else if (a === "--exports") {
      if (i + 1 >= args.length) die("--exports requires a file");
      const file = args[++i]!;
      try {
        C.EXPORTS = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        die(`--exports ${file}: ${(e as Error).message}`);
      }
    } else if (a === "--base") {
      if (i + 1 >= args.length) die("--base requires an output directory");
      baseOut = args[++i];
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
  if (runtimeOut !== undefined) {
    if (!C.RUNTIME_PKG || pos.length > 0) die("--runtime <outdir> needs --runtime-package <pkg> and no core");
    C.DEBUG = debug;
    fs.mkdirSync(runtimeOut, { recursive: true });
    const file = path.join(path.resolve(runtimeOut), "runtime.lisp");
    fs.writeFileSync(file, runtimeFile(C.RUNTIME_PKG));
    writeOriginMap(file, C.RUNTIME_PKG, new Map());
    console.log(`wrote ${file}`);
    process.exit(0);
  }
  if (baseOut !== undefined) {
    if (!C.BASE_PKG || !C.IFACE_DIR || pos.length > 0) die("--base <outdir> needs --base-package <pkg>, --iface <dir> and no core");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-base-"));
    fs.writeFileSync(path.join(tmp, "base.bend"), "import Base\n");
    C.BASE_SELF = true;
    try {
      const res = await emitCl(path.join(tmp, "base.bend"), baseOut, C.BASE_PKG, { debug });
      console.log(`wrote ${res.lispPath} (${res.exports.length} exported symbols)`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    process.exit(0);
  }
  const [core, out] = pos;
  // one argument too many, the word after --report among them: a pass name misspelt
  if (pos.length === 3 && afterReport !== null && pos.includes(afterReport)) passList(afterReport);
  if (!core || !out || pos.length > 2) {
    console.error("usage: bend-emit-cl <core.bend> <outdir> [--package <pkg>] [--iface <dir>] [--exports <file>] [--base-package <pkg>] [--runtime-package <pkg>] [--report [<passes>]] [--arena] [--debug]");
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
