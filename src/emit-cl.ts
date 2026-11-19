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

type HTerm = Bend.HTerm;
type Name = Bend.Name;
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

const CL_OPTIMIZED: Record<Name, Native> = Object.setPrototypeOf(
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

const WORDS: Record<string, boolean> = Object.setPrototypeOf(
  { U32: true, F32: true, Nat: true },
  null,
);

// ADTs whose structs and CL types are built into CL_RUNTIME (not emitted).
const RUNTIME_BUILTINS = new Set(["Sigma", "Cmp", "Word.Nil", "Word.Con"]);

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

let FL: ReturnType<typeof file_new>;

// Laziness. bend computes an argument only when the callee needs it; the
// emitted Lisp evaluates arguments before the call. A parameter that is not
// forced on every path through its function's body (by the strictness pass
// over the emitted body) is lazy: a caller passes a thunk for a non-trivial
// argument there, and the body reads it through bforce. LAZY holds, per def,
// one flag per live parameter; LAZYSYM the Lisp parameters of the def being
// emitted that may hold a thunk; ANALYSIS each def's parameters and body as
// emitted, for the next round of the strictness pass.
let LAZY = new Map<Name, boolean[]>();
let LAZYSYM = new Set<string>();
// FORCE_TYPES: of an emitted defun, the type of what each lazy parameter holds once forced,
// by the parameter's Lisp name; a name two arms of a loop give different types is left out.
let FORCE_TYPES = new Map<string, Map<string, string | null>>();
function forceType(fname: string, p: string, A: HTerm | null): void {
  const ty = clTypeOf(A, false);
  const of = FORCE_TYPES.get(fname)!;
  of.set(p, of.has(p) && of.get(p) !== ty ? null : ty);
}
// The Lisp parameters of each def, as named in its own body.
const DEFPARAMS = new Map<Name, string[]>();
let ANALYSIS = new Map<Name, { params: string[]; body: string }>();
// Thunk-free lazy parameters. A lazy parameter whose every caller passes a
// value, never a thunk, is read without bforce and typed like a strict one:
// an argument that is cheap and total is computed before the call (see
// lazy_arg), so whether the callee needs it no longer matters. THUNKFREE holds
// one flag per live parameter, true until some call site passes a thunk there
// (THUNKED, filled in one round of emission); it only turns false, so the
// rounds settle. Only where every call site is in this unit: with an
// interface, a core of another module may call any def.
let THUNKFREE = new Map<Name, boolean[]>();
let THUNKED = new Map<Name, boolean[]>();
// Why a parameter got a thunk, for the report: the first call site that passed one in the
// round at hand (THUNK_WHY, filled anew each round as THUNKED is), and in the round where
// the parameter stopped being thunk-free (THUNK_WHY_FIRST, kept over the rounds).
let THUNK_WHY = new Map<Name, string[]>();
let THUNK_WHY_FIRST = new Map<Name, (string | undefined)[]>();
// --exports <file>: the export table, { <interface source>: [<def>, ...] }: the defs of each module
// that another module refers to (an interface lists its module's own references under `uses`).
// With it a module keeps its other defs to itself: the interface marks them closed, a module that
// refers to one is refused, and only a listed def has parameters another module may pass a thunk
// in. EXPORTED is the list of the module being emitted; null without --exports, when every def
// is open to other modules.
let EXPORTS: Record<string, string[]> | null = null;
let EXPORTED: Set<Name> | null = null;
function openAbi(k: Name): boolean {
  return Boolean(IFACE_DIR) && (EXPORTED === null || EXPORTED.has(k));
}
function thunkFree(k: Name, i: number): boolean {
  return !openAbi(k) && (LAZY.get(k)?.[i] ?? false) && (THUNKFREE.get(k)?.[i] ?? true);
}
function markThunked(k: Name | null, i: number, why: () => string): void {
  if (k === null) return;
  const v = THUNKED.get(k) ?? [];
  v[i] = true;
  THUNKED.set(k, v);
  const w = THUNK_WHY.get(k) ?? [];
  w[i] ??= why();
  THUNK_WHY.set(k, w);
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
type ReportRec = { pass: string; fn: string; text: string };
let REPORT: ReportRec[] = [];
// True while emitCl runs with --report: a pass that is switched off, or that stops before
// it looks at each def, then still finds its candidates, to say why it stopped.
let REPORTING = false;
const REPORT_REF = "\u0000";
function reportRef(lisp: string): string {
  return `${REPORT_REF}${lisp}${REPORT_REF}`;
}
function report(pass: string, fn: string, text: string): void {
  REPORT.push({ pass, fn, text });
}
// The defs of this unit by the Lisp names of their defuns.
// For the report: each call of Bool.pick that cl_call met in the round at hand, by the def
// that holds it, keyed by its test's term (a def can be emitted more than once in a round,
// as an arm of each loop it shares), with why it stayed a call, or null where it became an if.
let PICK_SEEN = new Map<Name, Map<unknown, string | null>>();
function pickSeen(def: Name, key: unknown, why: string | null): void {
  if (!REPORTING || def === "") return;
  const m = PICK_SEEN.get(def) ?? new Map<unknown, string | null>();
  m.set(key, why);
  PICK_SEEN.set(def, m);
}
function reportPicks(defs: Name[]): void {
  for (const k of defs) {
    const m = PICK_SEEN.get(k);
    if (!m) continue;
    const fn = name_id("$", k);
    const by = new Map<string | null, number>();
    for (const why of m.values()) by.set(why, (by.get(why) ?? 0) + 1);
    const n = by.get(null);
    if (n !== undefined) report("pick", fn, n === 1 ? "applied, its call of Bool.pick is an if" : `applied, its ${n} calls of Bool.pick are ifs`);
    for (const [why, c] of by) if (why !== null) report("pick", fn, `declined: ${c === 1 ? "its call of Bool.pick" : `its ${c} calls of Bool.pick`}: ${why}`);
  }
}

function reportDefSyms(): Map<string, Name> {
  const out = new Map<string, Name>();
  for (const [key, id] of FL.ids) if (key.startsWith("$") && tld_of(key.slice(1))?.$ === "Def") out.set(id, key.slice(1));
  return out;
}
// The Bend name of parameter i of the defun fn, whose Lisp name for it is v: the def's
// own name for it where fn is a def's own defun (a loop's parameters are $0, $1, ...).
function reportParam(syms: Map<string, Name>, fn: string, i: number, v: string): string {
  const k = syms.get(fn);
  const live = k === undefined ? undefined : fun_of(k).live;
  return live && i < live.length && /^\$\d+$/.test(v) ? live[i][1] : reportLocal(v);
}
// The Bend name of a Lisp local: a parameter as its def names it; a pair's component
// (v$f, v$s) as that part of v.
function reportLocal(v: string): string {
  const k = FL.locals.get(v);
  if (k !== undefined) return k;
  const cut = v.indexOf("$");
  if (cut > 0 && FL.locals.has(v.slice(0, cut))) {
    const parts = v.slice(cut + 1).split("$").map((s) => (s === "f" ? "first" : "second"));
    return `the ${parts.reverse().map((p) => `${p} component`).join(" of the ")} of ${FL.locals.get(v.slice(0, cut))}`;
  }
  return v;
}
// Heap Frames Pass: [function, self-calls whose frame went to the heap, self-calls
// left on the stack, heap frames that hold a closure, whether a pair result goes
// through the frames as two values]
export let FRAMES_REPORT: [string, number, number, number, boolean][] = [];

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
  FL.locals.set(name, k);
  return name;
}

function name_id(pre: string, k: string): string {
  return memo(FL.ids, pre + k, () => {
    const base = (pre + name_clean(k)).toLowerCase();
    let id = base;
    for (let n = 1; FL.taken.has(id); n++) {
      id = base + "_" + n;
    }
    FL.taken.add(id);
    return id;
  });
}

function js_tag(k: Name): string {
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
let IFACE_DIR: string | null = null;
const IFACES = new Map<string, { iface: Iface; hash: string }>();
let IFACE_EMIT: { emitter: string; imports: Map<string, string>; uses: Map<string, Set<string>> } | null = null;

function contentHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const BEND_VERSION_FILE = new URL("../BEND_VERSION", import.meta.url);

function emitterHash(): string {
  // The emitter (including its runtime text) and checker are each self-contained.
  const files = [new URL(import.meta.url), new URL("../vendor/bend/bend2/bend.ts", import.meta.url), BEND_VERSION_FILE];
  return contentHash(Buffer.from(files.map((p) => contentHash(fs.readFileSync(p))).join("\n")));
}

function ifaceOptions(base: boolean): IfaceOptions {
  const options: IfaceOptions = { runtimePackage: RUNTIME_PKG, basePackage: BASE_PKG };
  // Reusing a caller's heap cell can store a pointer into its arena. Base has no
  // non-parameterized linear record eligible for reuse, so it serves either mode.
  if (!base) options.arena = ARENA;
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

function checkIface(it: Iface, emit: NonNullable<typeof IFACE_EMIT>): void {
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
// The directory of the core being emitted: module keys are relative to it.
let ROOT_DIR = "";
// True while Base itself is emitted (--base).
let BASE_SELF = false;

function ifaceDir(dir: string): void {
  IFACE_DIR = path.resolve(dir);
  fs.mkdirSync(IFACE_DIR, { recursive: true });
}

function ifaceLoad(): void {
  IFACES.clear();
  if (!IFACE_DIR) return;
  for (const name of fs.readdirSync(IFACE_DIR)) {
    if (!name.endsWith(".iface.json")) continue;
    const bytes = fs.readFileSync(path.join(IFACE_DIR, name));
    const iface = JSON.parse(bytes.toString("utf8")) as Iface;
    IFACES.set(iface.source, { iface, hash: contentHash(bytes) });
  }
}

// BendHub's package cache, where Bend reads a "0x<hash>/<path>" module from.
const BEND_LIB = path.resolve(process.env.BEND_LIB ?? path.join(os.homedir(), ".bend", "lib"));
// The file of a module key: a hub module ("0x<hash>/<path>") is in BEND_LIB, a local one
// is relative to the root file's directory.
function moduleFile(mod: string): string {
  return /^0x[0-9a-f]+\//.test(mod) ? path.join(BEND_LIB, mod + ".bend") : path.resolve(ROOT_DIR, mod + ".bend");
}

// The interface of the module a key names ("<module>:<name>"), or of Base for
// one of Base's shared data types or functions; null for a name this file emits itself.
// A key is asked about as what it names there: Bend keeps constructors apart from data types
// and definitions, so a core's own type can have the name of one of Base's constructors.
type Kind = "ctor" | "type" | "def";
function ifaceOf(k: Name, kind: Kind): Iface | null {
  if (!IFACE_DIR) return null;
  const i = k.indexOf(":");
  const source = i >= 0 ? moduleFile(k.slice(0, i)) : baseShared(k, kind) ? "Base" : null;
  if (source === null) return null;
  const it = IFACES.get(source);
  if (!it) die(`${source} is imported and has no interface in ${IFACE_DIR}: emit it first`);
  if (IFACE_EMIT && !IFACE_EMIT.imports.has(source)) {
    checkIface(it.iface, IFACE_EMIT);
    IFACE_EMIT.imports.set(source, it.hash);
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
  if (IFACE_EMIT) {
    const used = IFACE_EMIT.uses.get(it.source) ?? new Set<string>();
    IFACE_EMIT.uses.set(it.source, used.add(name));
  }
  return { sym: `${it.package}::${fn.sym}`, lazy: fn.lazy };
}

// True for what --base-package shares of Base, when this file is not Base itself: a data type,
// a constructor of one, and, with --iface, a function that runs (the runtime has the others).
function baseShared(k: Name, kind: Kind): boolean {
  if (!BASE_PKG || BASE_SELF) return false;
  if (kind === "def") {
    if (!IFACE_DIR || k.includes(":")) return false;
    const t = FL.book.tlds[k];
    // A template (x > 0) is no function; an instance of one ("List.map~3", made at the
    // arguments of one call) is the caller's, and Bend does not mark it as Base's.
    return fun_runs(t) && t.x === 0 && Boolean(t.b) && !intr_of(k);
  }
  return baseData(k, kind);
}

// True for a data type of Base, or a constructor of one, that lives in the --base-package.
function baseData(k: Name, kind: "ctor" | "type"): boolean {
  if (!BASE_PKG) return false;
  const adt = kind === "ctor" ? FL.book.ctrs[k]?.f : k;
  if (adt === undefined) return false;
  const t = FL.book.tlds[adt];
  return Boolean(
    t?.$ === "ADT" && t.b && !CL_OPTIMIZED[adt] && !WORDS[adt] && !["Sigma", "String", "Word.Nil", "Word.Con", "IO.OP", "Cmp"].includes(adt),
  );
}
// With --base-package, Base's data types (Maybe, ...) live in that one package,
// so a value built by one core is the same value to every other core; with
// --iface as well, Base's functions live there too and no core carries a copy.
let BASE_PKG: string | null = null;
// With --runtime-package, the runtime (CL_RUNTIME) lives in that one package,
// written once by --runtime; a core uses the package and carries no copy.
let RUNTIME_PKG: string | null = null;

// --arena: an eligible public function runs in an arena (see the Arena section).
let ARENA = false;

// --debug: the emitted Lisp is compiled for a run that can be traced back to Bend. The
// file's policy keeps every frame and checks every declaration (POLICY_DEBUG), and a huge
// body's local policy lowers only speed. The Bend passes run as without it, so a failure
// happens in the same code.
let DEBUG = false;
const POLICY = "(declaim (optimize (speed 3) (safety 1) (debug 0)))";
const POLICY_DEBUG = "(declaim (optimize (speed 1) (safety 3) (debug 2)))";
// a variable only a runtime written with --debug defines, which a debug core asks for
const DEBUG_MARK = "*debug-runtime*";
const policy = (): string => (DEBUG ? POLICY_DEBUG : POLICY);
// the declare of a body too big for the file's policy
const hugeDecl = (): string =>
  DEBUG
    ? "(declare (optimize (speed 1) (safety 3) (debug 2) (compilation-speed 2)))\n  "
    : "(declare (optimize (speed 1) (safety 1) (debug 0) (compilation-speed 2)))\n  ";
// CL_RUNTIME with the policy of this run
const clRuntime = (): string => CL_RUNTIME.replace(POLICY, policy());
// Each public function of the last emitCl run with the arena on, and why it
// stays on the heap, or null when it runs in an arena.
export let ARENA_REPORT: [Name, string | null][] = [];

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
    ...(DEBUG ? [`(defparameter ${DEBUG_MARK} t)`] : []),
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
function isExtern(k: Name, kind: Kind): boolean {
  return k.includes(":") ? IFACE_DIR !== null : baseShared(k, kind);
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
const INLINE_MAX = 400;

// Constructors of Base runtime ADTs defined by CL_RUNTIME itself.
// Largest transitive expanded body size (in characters) to declare inline.
const INLINE_EXP_MAX = 1200;
const HUGE_BODY_LEN = 8000;
const INLINE_CALLER_MAX = 30000;
let INLINE_COST = new Map<string, number>();
let NO_INLINE = new Set<Name>();
// A unit with more reachable definitions than this inlines no function referenced
// fewer than twice (its single-call lookup-table nodes); SINGLE_CALL holds those.
const HUGE_UNIT_DEFS = 3000;
let SINGLE_CALL = new Set<Name>();
// Per emitted function: its expanded cost, as cl_def measured it for the budgets.
let EXP_COST = new Map<string, number>();
// Functions refused inline by SINGLE_CALL alone: the Pair Values Pass may declare
// their twins inline when a twin passes the other checks on its own body.
let TWIN_INLINE = new Set<string>();
// A product kind: a pair, or a record the Pair Values Pass takes apart. type: its
// Lisp type; make: its maker; acc: its readers, in the order the maker takes the
// components; leaf: per component, the piece a leaf's name gets (v$f, v$hi);
// code: per component, the piece a twin's name gets (f, s; r0, r1, ...).
type ProdKind = { type: string; make: string; acc: string[]; leaf: string[]; code: string[] };
const TUPLE: ProdKind = { type: "tuple", make: "make-tuple", acc: ["tuple-fst", "tuple-snd"], leaf: ["f", "s"], code: ["f", "s"] };
// For the report: what a product of kind k is called.
const prodNoun = (k: ProdKind): string => (k === TUPLE ? "pair" : "record");
// Per emitted function: the kind and the Lisp types of the components of each
// parameter and of the result that is a product (null where it is none), for the
// twins of the Pair Values Pass, which take or return those components apart. A
// component that is itself a product has its own components in sub.
type PairPart = { t: string; sub: PairParts };
type PairParts = { k: ProdKind; parts: PairPart[] } | null;
let PAIR_PARTS = new Map<string, { params: PairParts[]; ret: PairParts }>();
// The unit's record types by Bend name, each with its kind, or null for one that
// is emitted as no struct with fields.
let RECORD_KINDS = new Map<Name, ProdKind | null>();
// Per twin of the Pair Values Pass, by its name up to and including its $s or $mv
// piece: whether that piece takes a record apart, and whether a pair.
let PAIR_TWIN_KINDS = new Map<string, { rec: boolean; pair: boolean }>();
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
function isBuiltinCtr(k: Name): boolean {
  const ctr = FL.book.ctrs[k];
  return !!ctr && RUNTIME_BUILTINS.has(ctr.f) && BUILTIN_CTRS.has(js_tag(k));
}
let SYMTAB: { fl: unknown; ctor: Map<Name, string>; type: Map<Name, string> } | null = null;
function symtab() {
  if (SYMTAB && SYMTAB.fl === FL) return SYMTAB;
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
  const keys = Object.keys(FL.book.ctrs).filter((k) => !isExtern(k, "ctor") && !isBuiltinCtr(k));
  keys.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  for (const k of keys) {
    const ctr = FL.book.ctrs[k];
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
  const adts = [...new Set(keys.map((k) => FL.book.ctrs[k].f as Name))];
  adts.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  for (const a of adts) {
    const tld = tld_of(a);
    const own = tld?.$ === "ADT" ? tld.c.map((c) => c.k) : [];
    const base = clCtorSym(js_tag(a));
    const same = own.find((c) => ctor.get(c) === base);
    if (same && own.length === 1) type.set(a, base);
    else type.set(a, pick(used.has(base) ? `${base}-type` : base, stemOf(a)));
  }
  SYMTAB = { fl: FL, ctor, type };
  return SYMTAB;
}

function typeName(k: Name): string {
  const it = ifaceOf(k, "type");
  if (it) {
    const s = it.types[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the data type ${js_tag(k)}`);
    return `${it.package}::${s}`;
  }
  const s = symtab().type.get(k) ?? clCtorSym(js_tag(k));
  const pkg = baseShared(k, "type") ? BASE_PKG : null;
  return pkg ? `${pkg}::${s}` : s;
}

function ctorName(k: Name, fmt: (s: string) => string = (s) => s): string {
  const it = ifaceOf(k, "ctor");
  if (it) {
    const s = it.ctors[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the constructor ${js_tag(k)}`);
    return `${it.package}::${fmt(s)}`;
  }
  const s = fmt(symtab().ctor.get(k) ?? clCtorSym(js_tag(k)));
  const pkg = baseShared(k, "ctor") ? BASE_PKG : null;
  return pkg ? `${pkg}::${s}` : s;
}

function clSlotSym(field: string): string {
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

function tld_of(k: Name): Bend.TLD {
  return FL.book.tlds[k];
}

function dom_live([q]: Dom): boolean {
  return q.$ !== "None";
}

function op_name(k: Name): string {
  return memo(FL.ops, k, () => k.toLowerCase().replace(/[./]/g, "_"));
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
    : memo(FL.steps, s.k + s.v, () => lit_call(s) ?? Bend.lit_step(s));
}

function term_strip(t: HTerm): HTerm {
  return term_force(Bend.term_strip(t));
}

function term_open(t: Of<"Lam"> | Of<"Let">): Open {
  return memo(FL.opens, t, () => {
    const ps = (t.$ === "Lam" ? [t.k] : t.k).map(probe);
    return { ps, b: t.$ === "Lam" ? t.f(ps[0]) : t.f(ps) };
  });
}

function let_live(t: Of<"Let">): boolean[] {
  const o = term_open(t);
  return o.ps.map((p) => rest_use([o.b], p) > 0);
}

function tele_unbind(T: HTerm) {
  return memo(FL.teles, T, () => Bend.tele_unbind(FL.book, T));
}

function tele_fill(T: HTerm, xs: HTerm[]): HTerm {
  return Bend.tele_fill(FL.book, T, xs, Bend.ctx_nil());
}

function ty_ann(t: HTerm): HTerm | null {
  const v = term_force(t);
  return v.$ === "Ann" ? v.T : null;
}

function ty_wnf(ty: HTerm | null): HTerm | null {
  const t = ty && Bend.term_wnf(FL.book, ty);
  return t?.$ === "Rwt" ? ty_wnf(t.f) : t;
}

function ty_all(ty: HTerm | null): Of<"All"> {
  return Bend.tele_open(FL.book, ty!)!;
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

function ty_adt(A: HTerm | null): Of<"ADT"> | null {
  const t = ty_erased_wnf(A);
  return t?.$ === "ADT" ? t : null;
}

function adt_of(A: HTerm | null): Of<"ADT"> {
  return ty_adt(A)!;
}

function ctr_tail(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  const doms = (
    xs
      ? Bend.tele_unbind(FL.book, tele_fill(ctr.T, xs))
      : tele_unbind(ctr.T)
  ).doms;
  return doms.slice(doms.length - ctr.n);
}

function ctr_live(ctr: Bend.Ctr, xs?: HTerm[]): Dom[] {
  return ctr_tail(ctr, xs).filter(dom_live);
}

function ctr_doms(ctr: Bend.Ctr, xs?: HTerm[]): HTerm[] {
  return ctr_live(ctr, xs).map(([, , A]) => A);
}

function ctr_flds(x: Of<"Ctr">): HTerm[] {
  const ds = ctr_tail(FL.book.ctrs[x.k]);
  return x.x.filter((_, j) => !ds[j] || dom_live(ds[j]));
}

function ctr_adt(x: Of<"Ctr">, ty: HTerm | null): [Of<"ADT">, number | null] {
  const f = FL.book.ctrs[x.k].f;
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
    : s.$ === "Ctr" && memo(FL.ground, s, () => s.x.every(term_const));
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
  return memo(FL.uses, tm, () => {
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
    const w = Bend.term_wnf(FL.book, s);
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
      def_raise(s.h, left - 1 + FL.book.ctrs[s.k].n),
      def_raise(s.m, left),
    );
  }
  return s.$ === "Efq" ? Infinity : 0;
}

function fun_of(k: Name): Fun {
  return memo(FL.funs, k, () => {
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
  return memo(FL.spines, tm, () => {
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
      FL.opens.set(l, { ps: o.ps, b });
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
  return arms.length < Bend.book_adt(FL.book, adt, Bend.Emp()).c.length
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
// the globals of the round of emission under way: name -> its forms
let LITS_TABLES = new Map<string, string>();
const lits_const = (a: string): boolean => /^\d+$/.test(a) && Number(a) < 2 ** 32;
function lits_table(vals: string[]): string {
  const max = vals.reduce((m, v) => Math.max(m, Number(v)), 0);
  const width = max < 2 ** 8 ? 8 : max < 2 ** 16 ? 16 : 32;
  const hash = crypto.createHash("sha256").update(`${width} ${vals.join(" ")}`).digest("hex").slice(0, 16);
  const name = `**lits-${hash}**`;
  const lines: string[] = [];
  for (let i = 0; i < vals.length; i += 8) lines.push(vals.slice(i, i + 8).join(" "));
  LITS_TABLES.set(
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
            at >= 0 ? at : FL.loops.has(cal) ? low : visit(cal),
          );
        }
        return false;
      });
    }
    if (low === id) {
      const all = stack.splice(id);
      all.forEach((fn) =>
        FL.loops.set(fn, all.length > 1 || self ? all : []),
      );
    }
    return low;
  };
  return memo(FL.loops, k, () => (visit(k), FL.loops.get(k)!));
}

function file_book(roots: Name[]): void {
  for (const k of OWNED) {
    if (tld_of(k) && !tld_of(k).b) {
      die(
        `${Bend.name_key(k)} is a name the compiler encodes itself: name yours apart`,
      );
    }
  }
  roots.forEach((r) => FL.srcs.add(r));
  for (const d of FL.srcs) {
    const tld = tld_of(d);
    if (!fun_runs(tld)) continue;
    term_any(fun_of(d).h!, (s) => {
      if (s.$ === "Ref") {
        if (op_name(s.k) === "f32_read") {
          FL.usedCtrs.add("None");
          FL.usedCtrs.add("Some");
        }
        // a def of an imported module that has its own package is called there, not emitted here
        if (!intr_of(s.k) && !isExtern(s.k, "def")) {
          FL.srcs.add(s.k);
        }
      }
      if (s.$ === "Ctr") {
        const ctr = FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          FL.usedCtrs.add(s.k);
        }
      }
      if (s.$ === "Mat" && s.k) {
        const ctr = FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          FL.usedCtrs.add(s.k);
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
    const f = FL.book.ctrs[x.k]?.f;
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
    if (!named) FL.held.add(al);
    sc.binds.push([al, ex]);
    return al;
  });
}

function emit_alias(sc: Scope, e: string, k: string): string {
  return FL.locals.has(e) ? e : emit_hold(sc, [e], k)[0];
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
    FL.names.set(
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
  if (k === "Bool.pick" && REPORTING)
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
  const lz = intr0 || k === CLO_APPLY ? [] : (ext?.lazy ?? LAZY.get(k) ?? []);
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
      FL.usedCtrs.add("None");
      FL.usedCtrs.add("Some");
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
    const nm = FL.names.get(s.i) ?? name_clean(s.k);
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
// Defs whose whole body is cheap, by Lisp name, with the size of the body: a
// call of one is cheap too and costs its body. Not a loop, and its body calls
// only defs already here, so a recursive def never joins. Filled anew in each
// round of emission from each emitted body (updateLazy), callees first; a def
// whose lazy parameter stops being thunk-free reads it through bforce and
// drops out. A change from the last round runs another.
let CHEAP_DEFS = new Map<string, number>();
const NOT_CHEAP_MAKERS = new Set(["make-string", "make-array", "make-list", "make-sequence", "make-hash-table"]);
let ACCESSORS: { book: unknown; set: Set<string> } | null = null;
function accessorSyms(): Set<string> {
  const memo = ACCESSORS;
  if (memo && memo.book === FL.book) return memo.set;
  const set = new Set<string>();
  for (const ck of Object.keys(FL.book.ctrs)) {
    if (isBuiltinCtr(ck)) continue;
    let sym: string;
    try { sym = ctorName(ck); } catch { continue; }
    set.add(`${sym}-p`);
    for (const [, f] of ctr_live(FL.book.ctrs[ck])) set.add(`${sym}-${clSlotSym(f)}`);
  }
  ACCESSORS = { book: FL.book, set };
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
  const callCost = CHEAP_DEFS.get(h0);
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
      return FL.names.get(x.i) ?? name_clean(x.k);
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
      const doms = ctr_doms(FL.book.ctrs[x.k], adt.x);
      const exprs = flds.map((f, j) => {
        const e = cl_expr(sc, f, doms[j] ?? null);
        // A slice stored into a List<String> or a field is copied out (bstr-store)
        return ty_adt(doms[j] ?? null)?.k === "String" ? `(bstr-store ${e})` : e;
      });
      const native = CL_OPTIMIZED[adt.k];
      if (native) {
        return tpl(native[x.k].intr, exprs);
      }
      FL.usedCtrs.add(x.k);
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
        FL.names.set(o.ps[0].i, "nil");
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
    const k = e === "nil" || FL.locals.has(e) ? e : name_local(sc, x.k);
    FL.names.set(v.i, LAZYSYM.has(k) ? `(bforce ${k})` : k);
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
    const lz = LAZY.get(ck.k!) ?? [];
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
  const s = LAZYSYM.has(args[0])
    ? emit_hold(sc, [`(bforce ${args[0]})`], "t")[0]
    : emit_alias(sc, args[0], "t");
  const { adt, rows, self } = memo(FL.rows, x, () => {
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
    FL.usedCtrs.add(c);
    return `(${ctorName(c, (n) => `${n}-p`)} ${s})`;
  };
  const prevSelf = FL.names.get(self.i);
  FL.names.set(self.i, s);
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
              FL.usedCtrs.add(k);
              return [
                is(k),
                h,
                ctr_live(FL.book.ctrs[k]).map(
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
    if (prevSelf === undefined) FL.names.delete(self.i);
    else FL.names.set(self.i, prevSelf);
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
          if (!isExtern(adt.k, "type")) FL.usedAdts.add(adt.k);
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
  const xs = adt.x.filter((x) => Bend.term_wnf(FL.book, x).$ !== "Qua");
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
  const hit = RECORD_KINDS.get(k);
  if (hit !== undefined) return hit;
  let out: ProdKind | null = null;
  const tld = tld_of(k);
  if (tld?.$ === "ADT" && tld.c.length === 1 && !CL_OPTIMIZED[k] && !WORDS[k] && !RUNTIME_BUILTINS.has(k)) {
    const ck = tld.c[0].k;
    const ctr = FL.book.ctrs[ck];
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
  RECORD_KINDS.set(k, out);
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
  const ctr = tld?.$ === "ADT" && tld.c.length === 1 ? FL.book.ctrs[tld.c[0].k] : undefined;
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
    const c = INLINE_COST.get(m[1]);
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

let DUP_STUBS = new Map<Name, string>();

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
    Bend.term_check(FL.book, { t: Bend.Ref(def), n: 0, def, qs: [] }, A, Bend.None(), Bend.Typ(Bend.Qua(Bend.Many())), ctx, d);
    return true;
  } catch {
    return false;
  }
}

function dup_tele(ty: HTerm | null): Of<"All"> | null {
  if (ty === null) return null;
  try {
    return Bend.tele_open(FL.book, ty);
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
        const n = FL.book.ctrs[t.k]?.n ?? 0;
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
  const lzk = LAZY.get(k) ?? [];
  const paramTypes = live.map(([, , A], i) => (lzk[i] && !thunkFree(k, i) ? "t" : clTypeOf(A, false)));
  const retType = clTypeOf(ret, false);
  LAZYSYM = new Set();
  FORCE_TYPES.set(fname, new Map());
  const ftypeDecl = `(declaim (ftype (function (${paramTypes.join(" ")}) (values ${retType} &optional)) ${fname}))\n`;
  PAIR_PARTS.set(fname, { params: live.map(([, , A]) => pairParts(A)), ret: pairParts(ret) });

  const stub = DUP_STUBS.get(k);
  if (stub !== undefined) {
    const params = live.map(([, x]) => name_local(sc, x));
    DEFPARAMS.set(k, params);
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))\n  ` : "";
    return `${ftypeDecl}(defun ${fname} (${params.join(" ")})\n  ${ig}(error ${clQuoteString("bend: " + stub)}))\n`;
  }

  if (loop.length === 0) {
    const params = live.map(([, x]) => name_local(sc, x));
    params.forEach((p, i) => lzk[i] && !thunkFree(k, i) && (LAZYSYM.add(p), forceType(fname, p, live[i][2])));
    DEFPARAMS.set(k, params);
    const body = withScope(sc, (inner) =>
      cl_func(inner, h!, tld_of(k).T, params, false),
    );
    ANALYSIS.set(k, { params, body });
    const { cost: addedCost, callees } = inlineCallsIn(body);
    const expCost = body.length + addedCost;
    // Never inline functions with forward/self callers (prevents style warnings
    // and non-tail mutual inline cycles), single-call lookup-table nodes in huge
    // units, or functions whose expanded body grows past INLINE_EXP_MAX.
    const ruled = !NO_INLINE.has(k);
    const doInline = ruled && !SINGLE_CALL.has(k) && body.length <= INLINE_MAX && expCost <= INLINE_EXP_MAX;
    if (doInline) INLINE_COST.set(fname, expCost);
    if (ruled && SINGLE_CALL.has(k)) TWIN_INLINE.add(fname);
    EXP_COST.set(fname, expCost);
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
    LAZYSYM = new Set();
    const fx: Scope = { def: d, fresh: new Map(), binds: [] };
    const ps = fun_of(d).live.map(([, x]) => name_local(fx, x));
    ps.forEach((p, j) => fx.binds.push([p, `$${j}`]));
    const lzd = LAZY.get(d) ?? [];
    ps.forEach((p, j) => lzd[j] && !thunkFree(d, j) && (LAZYSYM.add(p), forceType(fname, p, fun_of(d).live[j][2])));
    DEFPARAMS.set(d, ps);
    const innerBody = cl_func(fx, fun_of(d).h!, tld_of(d).T, ps, true);
    const bindings = fx.binds.map(([v, e]) => `(${v} ${e})`).join("\n          ");
    const ig = ignorableBinds(fx.binds, innerBody, "        ");
    const letForm =
      fx.binds.length === 0
        ? innerBody
        : `(let* (${bindings})\n${ig}        ${innerBody})`;
    ANALYSIS.set(d, { params: ps, body: letForm });
    return pc ? `      (${i}\n       ${letForm})` : `    ${letForm}`;
  });

  const letVars = [`($pc ${loop.indexOf(k)})`, ...extraBinds].join(" ");
  const loopBody = pc
    ? `(let (${letVars})\n    (cl:prog ()\n     :loop\n      (cl:ecase $pc\n${arms.join("\n")})))`
    : `(cl:prog ()\n   :loop\n${arms[0]})`;

  const { cost: addedCost, callees } = inlineCallsIn(loopBody);
  const loopExpCost = loopBody.length + addedCost;
  EXP_COST.set(fname, loopExpCost);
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

// ---- F32 Traps ----
// Bend computes F32 as IEEE 754 does with its traps off: 0/0 and inf-inf are
// NaN, 1/0 and an overflow are inf, a comparison with a NaN is false. SBCL
// starts with the :overflow, :invalid and :divide-by-zero traps on, and its
// float operations signal there. A public function that can reach F32 work
// runs its body under ieee-floats, which masks those three traps for the call:
// one switch of the float modes per call, none per operation. A thunk never
// leaves the call that made it (a constructor's argument forces a lazy
// parameter), a function-typed result is the public function's further
// parameters, the arena runs the call on the same thread, and another
// package's function (--iface, Base with --base) runs inside an importer's
// public entry, which counts its F32 work from the interface. A closure inside
// a result (a List of functions) is the one way out: the host calls it after
// ieee-floats has ended, so its F32 work runs under SBCL's traps, and the F32
// comparisons keep their own NaN tests (f32-eq).
// F32_WORK holds the defs of this file that can reach F32 work.
let F32_WORK = new Set<Name>();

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
  return F32_WORK.has(k) || takes ? `(ieee-floats\n    ${body})` : body;
}

// ---- Runtime Preamble in Common Lisp ----

const CL_RUNTIME = `
(declaim (optimize (speed 3) (safety 1) (debug 0)))

;; :bend-arena when this Lisp can allocate in an arena (see Arena below)
(eval-when (:compile-toplevel :load-toplevel :execute)
  (let ((s (and (find-package "SB-IMPL") (find-symbol "+INTERNAL-FEATURES+" "SB-IMPL"))))
    (when (and s (boundp s) (member :system-tlabs (symbol-value s)))
      (pushnew :bend-arena *features*))))

(deftype bend-nat () '(unsigned-byte 48))
(deftype bend-u32 () '(unsigned-byte 32))

;; Built-in Tuple, Cmp, Word structs
(defstruct (tuple (:constructor make-tuple (fst snd)) (:copier nil))
  (fst nil :read-only t)
  (snd nil :read-only t))

(defstruct (lt (:constructor make-lt ()) (:copier nil)))
(defstruct (eq-cmp (:constructor make-eq ()) (:copier nil)))
(defstruct (gt (:constructor make-gt ()) (:copier nil)))
(deftype bend-cmp () '(or lt eq-cmp gt))
(defparameter +lt+ (make-lt))
(defparameter +eq+ (make-eq))
(defparameter +gt+ (make-gt))
(declaim (inline lt-p eq-p gt-p cmp-new))
(defun eq-p (x) (eq-cmp-p x))
(defun cmp-new (a b)
  (cond ((< a b) +lt+)
        ((= a b) +eq+)
        (t +gt+)))

(defstruct (wnil (:constructor make-wnil ()) (:copier nil)))
(defstruct (wcon (:constructor make-wcon (head tail)) (:copier nil))
  (head nil :read-only t)
  (tail nil :read-only t))
(deftype bend-word () '(or wnil wcon))
(defparameter +wnil+ (make-wnil))

(defun word-to-u32 (w)
  (let ((x 0))
    (declare (type (unsigned-byte 32) x))
    (loop for i of-type fixnum from 0 below 32
          while (wcon-p w)
          do (when (wcon-head w)
               (setf x (logior x (ash 1 i))))
             (setf w (wcon-tail w)))
    x))

(defun u32-to-word (x)
  (declare (type (unsigned-byte 32) x))
  (let ((w +wnil+))
    (loop for i of-type fixnum from 31 downto 0
          do (setf w (make-wcon (logbitp i x) w)))
    w))

(declaim (inline nat-chk nat-in nat-divmod))
(defun nat-chk (n)
  (declare (type integer n))
  (if (> n 281474976710655)
      (error "bend: a Nat past the largest immediate 2^48-1")
      n))

(defun nat-in (n)
  (if (and (integerp n) (>= n 0) (<= n 9007199254740992))
      n
      (error "bend: expected a Nat host number: an integer from 0 to 2^53")))

(defun nat-divmod (a b)
  (declare (type integer a b))
  (if (= b 0)
      (make-tuple 0 a)
      (multiple-value-bind (q r) (truncate a b)
        (make-tuple q r))))

;; A delayed argument (see LAZY in the emitter): run once, on first bforce.
(defstruct (bthunk (:constructor make-bthunk (fn)) (:copier nil))
  (fn nil)
  (val nil)
  (done nil))

(declaim (inline bforce bpass))
(defun bforce (x)
  (if (bthunk-p x)
      (if (bthunk-done x)
          (bthunk-val x)
          (let ((v (funcall (the function (bthunk-fn x)))))
            (setf (bthunk-val x) v
                  (bthunk-done x) t
                  (bthunk-fn x) nil)
            v))
      x))

;; A variable passed to a lazy parameter: the value, or the thunk, as it is.
;; It exists so the strictness pass can tell this passing from a use.
(defun bpass (x) x)

;; An argument computed before the call for a lazy parameter, because it is
;; cheap and total. It exists so the strictness pass can tell it from a use.
(declaim (inline beager))
(defun beager (x) x)

;; BODY with the float traps that SBCL starts with masked, so F32 operations
;; give IEEE 754's answers (NaN, inf) as bend does (see F32 Traps in the
;; emitter). A public function that can reach F32 work runs under it.
(defmacro ieee-floats (&body body)
  #+sbcl \`(sb-int:with-float-traps-masked (:overflow :invalid :divide-by-zero) ,@body)
  #-sbcl \`(progn ,@body))

;; F32 comparisons, apart from the U32 ones. Bend compares as IEEE 754 does
;; with its traps off: with a NaN on either side, quiet or signalling, is_ne
;; is true and the other five are false. Under SBCL's default float traps,
;; < <= > >= signal on any NaN and = /= on a signalling one, so each tests
;; both operands for a NaN by their bits first; a test of a constant folds
;; away, and none switches the float traps. Under ieee-floats the plain
;; comparisons would answer so too, but a closure in a public function's
;; result (a List of functions) runs when the host calls it, outside
;; ieee-floats.
(declaim (inline f32-nan-p f32-eq f32-ne f32-lt f32-le f32-gt f32-ge))
(defun f32-nan-p (x)
  (declare (type single-float x))
  #+sbcl (sb-ext:float-nan-p x)
  #-sbcl (/= x x))
(defun f32-eq (a b) (declare (type single-float a b)) (and (not (f32-nan-p a)) (not (f32-nan-p b)) (= a b)))
(defun f32-ne (a b) (declare (type single-float a b)) (not (and (not (f32-nan-p a)) (not (f32-nan-p b)) (= a b))))
(defun f32-lt (a b) (declare (type single-float a b)) (and (not (f32-nan-p a)) (not (f32-nan-p b)) (< a b)))
(defun f32-le (a b) (declare (type single-float a b)) (and (not (f32-nan-p a)) (not (f32-nan-p b)) (<= a b)))
(defun f32-gt (a b) (declare (type single-float a b)) (and (not (f32-nan-p a)) (not (f32-nan-p b)) (> a b)))
(defun f32-ge (a b) (declare (type single-float a b)) (and (not (f32-nan-p a)) (not (f32-nan-p b)) (>= a b)))

;; The frames of a function that calls itself and then goes on (see the Heap
;; Frames Pass in the emitter): K holds one closure for each call that waits,
;; the newest first; each takes the value of the call it waited for.
(declaim (inline bunwind))
(defun bunwind (k v)
  (cl:loop
    (cl:when (cl:null k) (cl:return v))
    (cl:setq v (cl:funcall (cl:the cl:function (cl:car k)) v)
             k (cl:cdr k))))

(declaim (inline f32-round f32-div f32-bits f32-from-bits))
(defun f32-round (x)
  (coerce x 'single-float))

;; X / Y. SBCL derives (/ X X) as exactly 1 when it knows X's bounds, though
;; 0/0 is a NaN, and folds a division of two constants at compile time, where a
;; zero divisor signals. So the divisor reaches the division through its word:
;; the compiler sees neither the dividend nor a constant there.
(defun f32-div (x y)
  (declare (type single-float x y))
  (/ x #+sbcl (sb-ext:truly-the single-float
                (sb-kernel:%make-lisp-obj (sb-kernel:get-lisp-obj-address y)))
       #-sbcl y))

(defun f32-bits (x)
  (declare (type single-float x))
  #+sbcl (ldb (byte 32 0) (sb-kernel:single-float-bits x))
  #-sbcl (declare (ignore x)) #-sbcl 0)

(defun f32-from-bits (u)
  (declare (type (unsigned-byte 32) u))
  #+sbcl (sb-kernel:make-single-float (if (logbitp 31 u) (- u #x100000000) u))
  #-sbcl (coerce u 'single-float))

;; F32 operations whose CL function gives no NaN outside its domain, where bend
;; gives one: CL's sqrt, log, asin and acos give a complex number there, and
;; expt one for a negative base and a fractional power; rem signals on a zero
;; divisor, and gives no -0 and no x for (rem x inf), as C's fmod does. Each
;; runs under ieee-floats, with its operations' traps masked.
;; X as a NaN: X quieted when it is a NaN, else the default NaN.
(declaim (inline f32-nan f32-sqrt f32-log f32-asin f32-acos f32-pow))
(defun f32-nan (x)
  (declare (type single-float x))
  (+ x (f32-from-bits #x7fc00000)))
(defun f32-sqrt (x)
  (declare (type single-float x))
  (if (< x 0.0f0) (f32-nan x) (sqrt x)))
(defun f32-log (x &optional base)
  (declare (type single-float x))
  (cond ((< x 0.0f0) (f32-nan x))
        ;; in double, as C's log2 and log10 are: in single, log10(2) is 1 ulp off
        (base (coerce (log (coerce x 'double-float) (coerce (the single-float base) 'double-float)) 'single-float))
        (t (log x))))
(defun f32-asin (x)
  (declare (type single-float x))
  (if (<= -1.0f0 x 1.0f0) (asin x) (f32-nan x)))
(defun f32-acos (x)
  (declare (type single-float x))
  (if (<= -1.0f0 x 1.0f0) (acos x) (f32-nan x)))
(defun f32-pow (x y)
  (declare (type single-float x y))
  (cond ((= y 0.0f0) 1.0f0)
        ((= x 1.0f0) 1.0f0)
        ((or (f32-nan-p x) (f32-nan-p y)) (+ x y))
        ;; a float of magnitude 2^24 or more is a whole number; C's pow(-inf, y) is inf or 0
        ((and (< (f32-from-bits #xff800000) x 0.0f0) (< (abs y) 16777216.0f0) (/= y (ftruncate y)))
         (f32-nan x))
        (t (coerce (expt x y) 'single-float))))
(defun f32-mod (x y)
  (declare (type single-float x y))
  #+sbcl
  (cond ((or (f32-nan-p x) (f32-nan-p y)) (+ x y))
        ((or (= y 0.0f0) (sb-ext:float-infinity-p x)) (f32-nan x))
        ((sb-ext:float-infinity-p y) x)
        ;; exact, as fmod is: the remainder of two floats is a float
        (t (let ((r (coerce (rem (rational x) (rational y)) 'single-float)))
             (if (= r 0.0f0) (float-sign x 0.0f0) r))))
  #-sbcl (rem x y))

(defun f32-read-raw (str)
  (declare (type (simple-array character (*)) str))
  (let ((n (length str))
        (i 0))
    (declare (type fixnum n i))
    (flet ((ws-p (ch)
             (let ((c (char-code ch)))
               (or (= c 32) (= c 9) (= c 10) (= c 11) (= c 12) (= c 13))))
           (digit-p (ch) (char<= #\\0 ch #\\9))
           (sub-eq-ci (start target)
             (and (= (- n start) (length target))
                  (string-equal str target :start1 start))))
      (loop while (and (< i n) (ws-p (schar str i))) do (incf i))
      (when (>= i n) (return-from f32-read-raw (values 0.0f0 nil)))
      (let ((neg nil))
        (cond ((char= (schar str i) #\\+) (incf i))
              ((char= (schar str i) #\\-) (setf neg t) (incf i)))
        (when (>= i n) (return-from f32-read-raw (values 0.0f0 nil)))
        (cond
          ((or (sub-eq-ci i "inf") (sub-eq-ci i "infinity"))
           (values (f32-from-bits (if neg #xff800000 #x7f800000)) t))
          ((sub-eq-ci i "nan")
           (values (f32-from-bits #x7fc00000) t))
          (t
           (let ((d0 i) (d1 i) (has-dot nil) (f0 0) (f1 0) (has-exp nil) (es "") (e0 0) (e1 0))
             (declare (type fixnum d0 d1 f0 f1 e0 e1))
             (loop while (and (< i n) (digit-p (schar str i))) do (incf i))
             (setf d1 i)
             (when (and (< i n) (char= (schar str i) #\\.))
               (setf has-dot t) (incf i) (setf f0 i)
               (loop while (and (< i n) (digit-p (schar str i))) do (incf i))
               (setf f1 i))
             (when (and (= d0 d1) (= f0 f1))
               (return-from f32-read-raw (values 0.0f0 nil)))
             (when (and (< i n) (or (char= (schar str i) #\\e) (char= (schar str i) #\\E)))
               (setf has-exp t) (incf i)
               (when (< i n)
                 (cond ((char= (schar str i) #\\+) (setf es "+") (incf i))
                       ((char= (schar str i) #\\-) (setf es "-") (incf i))))
               (setf e0 i)
               (loop while (and (< i n) (digit-p (schar str i))) do (incf i))
               (setf e1 i)
               (when (= e0 e1) (return-from f32-read-raw (values 0.0f0 nil))))
             (when (/= i n) (return-from f32-read-raw (values 0.0f0 nil)))
             (let* ((int-part (if (< d0 d1) (subseq str d0 d1) "0"))
                    (frac-part (if (and has-dot (< f0 f1)) (subseq str f0 f1) "0"))
                    (exp-part (if has-exp (concatenate 'string "f" es (subseq str e0 e1)) "f0"))
                    (norm (concatenate 'string (if neg "-" "") int-part "." frac-part exp-part))
                    (v (handler-case
                           #+sbcl
                           (sb-int:with-float-traps-masked (:overflow :underflow :inexact)
                             (the single-float (read-from-string norm)))
                           #-sbcl
                           (the single-float (read-from-string norm))
                         (floating-point-overflow ()
                           (f32-from-bits (if neg #xff800000 #x7f800000)))
                         (floating-point-underflow ()
                           (if neg -0.0f0 0.0f0)))))
               (values (the single-float v) t)))))))))

(defun f32-show (x)
  (declare (type single-float x))
  #+sbcl
  (cond ((sb-ext:float-nan-p x) (return-from f32-show "nan"))
        ((sb-ext:float-infinity-p x) (return-from f32-show (if (< x 0.0f0) "-inf" "inf"))))
  #-sbcl
  (when (/= x x) (return-from f32-show "nan"))
  (when (= x 0.0f0)
    (return-from f32-show (if (< (float-sign x) 0.0f0) "-0" "0")))
  (let* ((neg (< x 0.0f0))
         (ax (abs x))
         (best nil)
         (dx (coerce ax 'double-float)))
    (loop for p from 0 to 8
          for s of-type simple-string = (format nil "~,v,,,,,'eE" p dx)
          for ep of-type fixnum = (or (position #\\e s :test #'char-equal) (length s))
          for sf of-type simple-string = (concatenate 'string (subseq s 0 ep) "f" (subseq s (1+ ep)))
          for parsed = (handler-case
                           (the single-float (read-from-string sf))
                         (error () nil))
          do (when (and parsed (= (the single-float parsed) ax))
               (setf best s)
               (return)))
    (unless best
      (setf best (format nil "~,8,,,,,'eE" dx)))
    (let* ((bstr (the simple-string best))
           (ep (or (position #\\e bstr :test #'char-equal) (length bstr)))
           (dot (or (position #\\. bstr :end ep) ep))
           (ex (+ (parse-integer bstr :start (1+ ep)) (the fixnum (1- dot))))
           (raw (remove #\\. (subseq bstr 0 ep)))
           (digits (let ((trimmed (string-right-trim "0" raw)))
                     (if (= (length trimmed) 0) "0" trimmed)))
           (nd (length digits))
           (p (1- nd)))
      (declare (type fixnum ep dot ex nd p))
      (coerce
       (if (or (>= ex 21) (<= ex -7))
           (if (= nd 1)
               (format nil "~a~ae~a~d" (if neg "-" "") digits (if (>= ex 0) "+" "") ex)
               (format nil "~a~c.~ae~a~d" (if neg "-" "") (schar digits 0) (subseq digits 1)
                       (if (>= ex 0) "+" "") ex))
           (with-output-to-string (out)
             (when neg (write-char #\\- out))
             (loop for q of-type fixnum from (max ex 0) downto (min 0 (- ex p))
                   do (when (= q -1) (write-char #\\. out))
                      (write-char (if (and (<= q ex) (>= q (- ex p)))
                                      (schar digits (- ex q))
                                      #\\0)
                                  out))))
       '(simple-array character (*))))))

;; Zero-copy O(1) String Slice Cursor + ASCII single-char cache
(deftype bend-str () '(simple-array character (*)))

(defstruct (bstr-slice (:constructor make-bstr-slice (str pos len)) (:copier nil))
  (str "" :type bend-str :read-only t)
  (pos 0 :type fixnum :read-only t)
  (len 0 :type fixnum :read-only t))

;; A concatenation: String.append, and SCon onto a long string, build one in
;; O(1). The first read flattens it once, iteratively, and keeps the flat
;; string, dropping the children.
(defstruct (bstr-cat (:constructor make-bstr-cat (left right len)) (:copier nil))
  (left nil)
  (right nil)
  (len 0 :type fixnum)
  (flat nil))

(deftype bend-string-val () '(or bend-str bstr-slice bstr-cat))

(defun bstr-flatten (s)
  (or (bstr-cat-flat s)
      (let ((out #-bend-arena (make-string (bstr-cat-len s) :element-type 'character)
                 ;; s keeps the flat string: for an s on the heap, read in an arena,
                 ;; the flat string goes on the heap too
                 #+bend-arena
                 (if (and (not (eql (sb-vm:thread-current-arena) 0)) (sb-kernel:dynamic-space-obj-p s))
                     (sb-vm:without-arena (make-string (bstr-cat-len s) :element-type 'character))
                     (make-string (bstr-cat-len s) :element-type 'character)))
            (x s)
            (end (bstr-cat-len s))
            (stack nil))
        (declare (type bend-str out) (type fixnum end))
        ;; x fills out up to end. A node with one unflattened child copies the
        ;; other child and goes on into it, so a chain of either direction
        ;; walks without a stack; only a node whose children both need a walk
        ;; pushes one.
        (flet ((leaf (y) (not (and (bstr-cat-p y) (null (bstr-cat-flat y)))))
               ;; bstr-length is defined below; its body, here
               (len (y)
                 (cond ((bstr-slice-p y) (the fixnum (- (bstr-slice-len y) (bstr-slice-pos y))))
                       ((bstr-cat-p y) (bstr-cat-len y))
                       (t (length (the bend-str y)))))
               (put (y at)
                 (declare (type fixnum at))
                 (multiple-value-bind (str start stop)
                     (cond ((bstr-cat-p y)
                            (let ((f (bstr-cat-flat y))) (values f 0 (length (the bend-str f)))))
                           ((bstr-slice-p y)
                            (values (bstr-slice-str y) (bstr-slice-pos y) (bstr-slice-len y)))
                           (t (values y 0 (length (the bend-str y)))))
                   (declare (type bend-str str) (type fixnum start stop))
                   ;; cl: since a package may shadow replace with a public function
                   (cl:replace out str :start1 at :start2 start :end2 stop))))
          (declare (inline leaf len put))
          (loop
            (if (leaf x)
                (progn
                  (put x (- end (the fixnum (len x))))
                  (if stack
                      (let ((e (pop stack))) (setf x (car e) end (cdr e)))
                      (return)))
                (let ((l (bstr-cat-left x))
                      (r (bstr-cat-right x)))
                  (if (or (null l) (null r))
                      ;; another thread flattened x after the test above: x is a leaf now
                      (sb-thread:barrier (:read))
                      (let ((rl (len r)))
                        (declare (type fixnum rl))
                        (cond ((leaf r) (put r (- end rl)) (setf x l end (- end rl)))
                              ((leaf l) (put l (- end (the fixnum (bstr-cat-len x)))) (setf x r))
                              (t (push (cons r end) stack) (setf x l end (- end rl))))))))))
        ;; Threads may flatten s at once. One of them stores its string, and all of them
        ;; return that one. It alone drops the children, and after the string is stored: a
        ;; reader that finds a child gone finds the string.
        (let ((first (sb-ext:compare-and-swap (bstr-cat-flat s) nil out)))
          (cond (first)
                (t (setf (bstr-cat-left s) nil
                         (bstr-cat-right s) nil)
                   out))))))

(declaim (inline bstr-norm))
(defun bstr-norm (s)
  (if (bstr-cat-p s) (bstr-flatten s) s))

(defparameter +ascii-strings+
  (let ((v (make-array 128)))
    (dotimes (i 128 v)
      (setf (svref v i) (make-string 1 :element-type 'character :initial-element (code-char i))))))

;; A string of another representation, copied: out of line, so that a caller of str-in
;; holds the test alone.
(declaim (notinline str-in-copy))
(defun str-in-copy (s)
  (coerce s '(simple-array character (*))))

(declaim (inline bchar bstr-empty-p bstr-head bstr-tail bstr-slice-tail bstr->string bstr-span bstr-store bstr-length str-in))

(defun bchar (c)
  (declare (type fixnum c))
  (if (and (>= c 0) (< c char-code-limit) (or (< c #xd800) (> c #xdfff)))
      (code-char c)
      (code-char #xfffd)))

(defun str-in (s)
  (if (typep s '(simple-array character (*)))
      s
      (str-in-copy s)))

(defun bstr-empty-p (s)
  (cond ((bstr-cat-p s) nil)
        ((bstr-slice-p s) (>= (bstr-slice-pos s) (bstr-slice-len s)))
        (t (= (length (the bend-str s)) 0))))

(defun bstr-head (s)
  ;; Both sides of a cat are non-empty, so its first character is its leftmost
  ;; leaf's: found without flattening the whole cat
  ;; A left child is followed whether or not its cat is flattened: the first character is
  ;; the same. No left child: the cat is flattened, and after the barrier bstr-norm reads
  ;; its string.
  (loop while (bstr-cat-p s)
        do (let ((l (bstr-cat-left s)))
             (if l (setf s l) (progn (sb-thread:barrier (:read)) (return)))))
  (let ((n (bstr-norm s)))
    (cond ((bstr-slice-p n)
           (char-code (schar (bstr-slice-str n) (bstr-slice-pos n))))
          ((> (length (the bend-str n)) 0)
           (char-code (schar (the bend-str n) 0)))
          (t 0))))

(defun bstr-tail (s)
  (setf s (bstr-norm s))
  (if (bstr-slice-p s)
      (let ((next (1+ (bstr-slice-pos s)))
            (len (bstr-slice-len s)))
        (declare (type fixnum next len))
        (if (>= next len)
            ""
            (make-bstr-slice (bstr-slice-str s) next len)))
      (let* ((str (the bend-str s))
             (len (length str)))
        (declare (type fixnum len))
        (if (<= len 1)
            ""
            (make-bstr-slice str 1 len)))))

(defun bstr-slice-tail (str i len)
  (declare (type bend-str str) (type fixnum i len))
  (let ((next (1+ i)))
    (declare (type fixnum next))
    (if (>= next len)
        ""
        (make-bstr-slice str next len))))

(defun bstr->string (s)
  (cond ((bstr-slice-p s)
         (subseq (bstr-slice-str s) (bstr-slice-pos s) (bstr-slice-len s)))
        ((bstr-cat-p s) (bstr-flatten s))
        (t (the bend-str s))))

;; The characters of s as (values str start end) without copying: a slice's own
;; string and bounds, a flat string whole. For reading by index only: str may be
;; a large source, so it must not be stored.
(defun bstr-span (s)
  (let ((n (bstr-norm s)))
    (if (bstr-slice-p n)
        (values (bstr-slice-str n) (bstr-slice-pos n) (bstr-slice-len n))
        (values (the bend-str n) 0 (length (the bend-str n))))))

;; A string stored in a field or a list: a slice under a quarter of its source
;; is copied out, so a stored slice keeps alive at most four times its own
;; length; a longer slice, a flat string or a concatenation is kept as is.
;; 4n < l is written n < ceiling(l/4): four times a fixnum is not a fixnum.
(defun bstr-store (s)
  (if (and (bstr-slice-p s)
           (< (the fixnum (- (bstr-slice-len s) (bstr-slice-pos s)))
              (ash (+ (length (the bend-str (bstr-slice-str s))) 3) -2)))
      (bstr->string s)
      s))

;; Below this many characters, appending copies; at or above, it links.
(defconstant +bstr-link-min+ 64)

(defun bstr-length (s)
  (cond ((bstr-slice-p s) (the fixnum (- (bstr-slice-len s) (bstr-slice-pos s))))
        ((bstr-cat-p s) (bstr-cat-len s))
        (t (length (the bend-str s)))))

(defun bstr-con (c s)
  (declare (type fixnum c))
  (when (>= (the fixnum (bstr-length s)) +bstr-link-min+)
    (return-from bstr-con
      (make-bstr-cat (if (< -1 c 128) (svref +ascii-strings+ c) (cl:string (bchar c))) s (the fixnum (1+ (the fixnum (bstr-length s)))))))
  (let ((str (bstr->string s)))
    (declare (type bend-str str))
    (if (= (length str) 0)
        (if (and (>= c 0) (< c 128))
            (the bend-str (svref +ascii-strings+ c))
            (make-string 1 :element-type 'character :initial-element (bchar c)))
        (let* ((len (length str))
               (out (make-string (the fixnum (1+ len)) :element-type 'character)))
          (declare (type fixnum len) (type bend-str out))
          (setf (schar out 0) (bchar c))
          (dotimes (i len out)
            (setf (schar out (the fixnum (1+ i))) (schar str i)))))))

(defun bstr-append (a b)
  (let ((la (bstr-length a))
        (lb (bstr-length b)))
    (declare (type fixnum la lb))
    (cond ((= la 0) (return-from bstr-append b))
          ((= lb 0) (return-from bstr-append a))
          ((>= (+ la lb) +bstr-link-min+)
           (return-from bstr-append (make-bstr-cat a b (+ la lb))))))
  (let ((sa (bstr->string a))
        (sb (bstr->string b)))
    (declare (type bend-str sa sb))
    (let ((la (length sa))
          (lb (length sb)))
      (declare (type fixnum la lb))
      (cond ((= la 0) sb)
            ((= lb 0) sa)
            ((= lb 1)
             (let ((out (make-string (the fixnum (1+ la)) :element-type 'character)))
               (declare (type bend-str out))
               (dotimes (i la)
                 (setf (schar out i) (schar sa i)))
               (setf (schar out la) (schar sb 0))
               out))
            (t (let ((out (make-string (the fixnum (+ la lb)) :element-type 'character)))
                 (declare (type bend-str out))
                 (dotimes (i la)
                   (setf (schar out i) (schar sa i)))
                 (dotimes (j lb out)
                   (setf (schar out (the fixnum (+ la j))) (schar sb j)))))))))

;; A loop that builds a string by putting characters in front of it (see
;; buildCl) keeps them in the back of a buffer, bb from bp on, and joins the
;; buffer to the string it started from when it returns. The buffer starts
;; empty, so a call that puts no character allocates none; the string it
;; started from is joined through bstr-store, as bstr-con would have kept it.
(declaim (inline bsb-con))
(defun bsb-con (bb bp c)
  (declare (type bend-str bb) (type fixnum bp c))
  (when (= bp 0)
    (let* ((n (length bb))
           (m (max 16 (* 2 n)))
           (nb (make-string m :element-type 'character)))
      (declare (type fixnum n m) (type bend-str nb))
      (cl:replace nb bb :start1 (- m n))
      (setf bb nb bp (- m n))))
  (decf bp)
  (setf (schar bb bp) (bchar c))
  (values bb bp))

(defun bsb-done (bb bp suffix)
  (declare (type bend-str bb) (type fixnum bp))
  (if (= bp (length bb)) suffix (bstr-append (subseq bb bp) (bstr-store suffix))))

(defun bstr-eq (a b)
  (string= (bstr->string a) (bstr->string b)))

(defun bstr-contains (s p)
  (not (null (search (bstr->string p) (bstr->string s)))))

;; Array helpers
;; 2^d slots of one word each: a depth whose slots pass array-total-size-limit or
;; whose bytes pass the whole dynamic space signals before anything is allocated.
;; d is compared first, so a huge d never builds 2^d itself.
(defun array-new (d v)
  (when (or (>= d (integer-length array-total-size-limit))
            (>= (ash 1 d) array-total-size-limit)
            (> (* (ash 1 d) sb-vm:n-word-bytes) (sb-ext:dynamic-space-size)))
    (error "bend: Array.new of depth ~d asks for 2^~d slots, more than this Lisp can allocate (~d bytes of dynamic space)"
           d d (sb-ext:dynamic-space-size)))
  (make-array (ash 1 d) :initial-element v))

(defun array-node (a b)
  (concatenate 'vector a b))

(defun array-set (a i v)
  (setf (aref a (logand i (1- (length a)))) v)
  a)

(defun array-get (a i)
  (make-tuple a (aref a (logand i (1- (length a))))))

(defun array-swap (a i v)
  (let* ((idx (logand i (1- (length a))))
         (old (aref a idx)))
    (setf (aref a idx) v)
    (make-tuple a old)))

;; array-get and array-swap on an array whose element type the emitter knows:
;; the element read is declared that type
(defmacro array-get-as (type a i)
  (let ((av (gensym)) (iv (gensym)))
    \`(let* ((,av ,a) (,iv ,i))
       (make-tuple ,av (the ,type (aref ,av (logand ,iv (1- (length ,av)))))))))

(defmacro array-swap-as (type a i v)
  (let ((av (gensym)) (iv (gensym)) (vv (gensym)) (xv (gensym)) (ov (gensym)))
    \`(let* ((,av ,a) (,iv ,i) (,vv ,v)
            (,xv (logand ,iv (1- (length ,av))))
            (,ov (the ,type (aref ,av ,xv))))
       (setf (aref ,av ,xv) ,vv)
       (make-tuple ,av ,ov))))

;; ---- Arena: a public function emitted with --arena runs in an arena ----
;; Everything the call allocates goes into a block of memory that the collector
;; does not manage and that the next call uses again; the result is copied to
;; the heap first. *use-arena* nil runs the same functions on the heap.
(defparameter *use-arena* t)
;; The bytes of an arena's first block, kept between calls; the bytes of each
;; further block, freed after the call; and how many further blocks a call may
;; take. A call that needs more than size + growth * extensions ends the Lisp
;; process: SBCL cannot unwind from a full arena on every platform.
(defparameter *arena-size* (* 64 1024 1024))
(defparameter *arena-growth* (* 256 1024 1024))
(defparameter *arena-extensions* 255)
;; When true, every arena call collects the heap and fails if a heap object
;; still points into its arena before the arena is emptied. Slow; for tests.
(defparameter *arena-check* nil)

#-bend-arena
(progn
  (declaim (inline arena-idle-p))
  (defun arena-idle-p () nil)
  (defun arena-call (fn) (funcall (the function fn)))
  (defun arena-reclaim () 0))

#+bend-arena
(progn
(sb-ext:defglobal **arena-pool** nil)
(sb-ext:defglobal **arena-retired** nil)

(declaim (inline arena-idle-p arena-obj-p))
;; True when this thread may enter an arena: none is current.
(defun arena-idle-p ()
  (and *use-arena* (eql (sb-vm:thread-current-arena) 0)))

;; True for an object in memory that is not the collected heap. x is no
;; number, character or symbol.
(defun arena-obj-p (x)
  (not (sb-kernel:dynamic-space-obj-p x)))

;; A string of the result as a flat string on the heap.
(defun arena-out-string (x)
  (cond ((bstr-slice-p x)
         (subseq (bstr-slice-str x) (bstr-slice-pos x) (bstr-slice-len x)))
        ((bstr-cat-p x)
         (let ((f (bstr-cat-flat x)))
           (cond ((null f) (bstr-flatten x))
                 ((arena-obj-p f) (copy-seq f))
                 (t f))))
        ((arena-obj-p x) (copy-seq x))
        (t x)))

;; The result of a call that ran in an arena, with every part of it that lies
;; in the arena copied to the heap. A part on the heap (an argument, a
;; constant) stays as it is, with all it holds. A part reached twice is copied
;; once, and both references get that copy: a value used twice is one object,
;; and copying it per reference would grow the result exponentially. The copy
;; keeps its own stack of the copies whose parts are still to do, so a deep
;; result does not use the control stack: each entry is a copy and, for a
;; list, the last cons of the run copied with it.
(defun arena-out (x)
  (let ((todo (make-array 64)) (n 0) (seen (make-hash-table :test 'eq)))
    (declare (type simple-vector todo) (type fixnum n))
    (labels ((queue (c last)
               (when (= n (length todo))
                 (let ((bigger (make-array (* 2 n))))
                   (cl:replace bigger todo)
                   (setf todo bigger)))
               (setf (svref todo n) c
                     (svref todo (1+ n)) last)
               (incf n 2)
               c)
             (out (v)
               (cond ((or (typep v 'fixnum) (symbolp v) (characterp v) (typep v 'single-float)) v)
                     ((and (stringp v) (not (arena-obj-p v))) v)
                     ((gethash v seen))
                     ((or (stringp v) (bstr-slice-p v) (bstr-cat-p v))
                      (setf (gethash v seen) (arena-out-string v)))
                     ((not (arena-obj-p v)) v)
                     ((consp v)
                      (let* ((head (cons (car v) nil)) (tail head) (r (cdr v)))
                        (setf (gethash v seen) head)
                        (loop while (and (consp r) (arena-obj-p r) (not (gethash r seen)))
                              do (let ((c (cons (car r) nil)))
                                   (setf (gethash r seen) c
                                         (cdr tail) c
                                         tail c
                                         r (cdr r))))
                        (setf (cdr tail) (if (consp r) (or (gethash r seen) r) r))
                        (queue head tail)))
                     ((bthunk-p v) (error "bend arena: a delayed value in a result"))
                     ((sb-kernel:%instancep v)
                      (queue (setf (gethash v seen) (copy-structure v)) nil))
                     ((simple-vector-p v)
                      (queue (setf (gethash v seen) (copy-seq v)) nil))
                     ((functionp v) (error "bend arena: a function in a result"))
                     (t (error "bend arena: a ~a in a result" (type-of v))))))
      (let ((root (out x)))
        (loop while (> n 0)
              do (let ((c (svref todo (- n 2)))
                       (last (svref todo (- n 1))))
                   (decf n 2)
                   (setf (svref todo n) nil
                         (svref todo (1+ n)) nil)
                   (cond ((consp c)
                          (loop for r = c then (cdr r)
                                do (setf (car r) (out (car r)))
                                until (eq r last)))
                         ((simple-vector-p c)
                          (dotimes (i (length c)) (setf (svref c i) (out (svref c i)))))
                         (t
                          (sb-kernel:do-instance-tagged-slot (i c)
                            (setf (sb-kernel:%instance-ref c i) (out (sb-kernel:%instance-ref c i))))))))
        root))))

;; Run fn in an arena and hand back its result on the heap. The arena is
;; emptied and kept for the next call, of any thread. When fn does not return,
;; its arena is set aside as it is: a condition signalled in an arena lies in
;; it, and so does whatever a handler or the debugger made while the call was
;; signalling, since they run inside the call. With an arena already current,
;; or *use-arena* nil, fn runs as it is.
(defun arena-call (fn)
  (declare (type function fn))
  (if (not (arena-idle-p))
      (funcall fn)
      (let ((a nil) (done nil))
        (unwind-protect
             (progn
               (sb-sys:without-interrupts
                 (setq a (or (sb-ext:atomic-pop **arena-pool**)
                             (sb-vm:new-arena *arena-size* *arena-growth* *arena-extensions*))))
               (let ((r (arena-out (sb-vm:with-arena (a) (funcall fn)))))
                 (when *arena-check*
                   (sb-ext:gc :full t)
                   (let ((k (length (sb-vm:c-find-heap->arena a))))
                     (when (> k 0)
                       (error "bend arena: ~d heap object~:p point into the arena after a call" k))))
                 (setq done t)
                 r))
          (sb-sys:without-interrupts
            (when a
              (if done
                  (progn (sb-vm:rewind-arena a)
                         (sb-ext:atomic-push a **arena-pool**))
                  (sb-ext:atomic-push a **arena-retired**))))))))

;; Free the arenas set aside by calls that did not return, and say how many.
;; For the host to call once it holds nothing that such a call signalled and
;; nothing a handler or the debugger made during it: those lie in the arena.
(defun arena-reclaim ()
  (let ((k 0))
    (declare (type fixnum k))
    (loop for a = (sb-ext:atomic-pop **arena-retired**)
          while a
          do (sb-vm:destroy-arena a)
             (incf k))
    k)))
`.trim();

// ---- Strictness Pass ----
// Reads an emitted body back as s-expressions and asks whether running it
// always forces a parameter. The emitted forms are few: cond, if, and/or,
// let/let*, the loop forms, calls. A call evaluates all its arguments; a
// lambda, a thunk or a bpass evaluates nothing.

type Sx = string | Sx[];

function sx_parse(src: string): Sx[];
function sx_parse(src: string, checked: true): Sx[] | null;
function sx_parse(src: string, checked = false): Sx[] | null {
  if (checked && sx_unreadable(src)) return null;
  const out: Sx[] = [];
  const stack: Sx[][] = [out];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\n" || c === "\t" || c === "\r") { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "(") { const l: Sx[] = []; stack.at(-1)!.push(l); stack.push(l); i++; continue; }
    if (c === ")") {
      if (checked && stack.length === 1) return null;
      stack.pop(); i++; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (checked && j >= src.length) return null;
      stack.at(-1)!.push(src.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    const char = src.startsWith("#\\", j);
    if (char) j += 3;
    while (j < src.length && !" \n\t\r()\";".includes(src[j])) j++;
    const atom = src.slice(i, Math.max(j, i + 1));
    // Checked readback accepts the emitter's atoms, not reader abbreviations,
    // dotted lists or dispatch macros other than characters and hex integers.
    if (checked) {
      if (char ? j > src.length || /['`,\f]/.test(atom.slice(3)) :
        atom === "." || /['`,\f]/.test(atom) || (atom.startsWith("#") && !/^#x[+-]?[\da-f]+$/i.test(atom))) return null;
    }
    stack.at(-1)!.push(atom);
    i = Math.max(j, i + 1);
  }
  return checked && stack.length !== 1 ? null : out;
}

// True when src holds text sx_parse does not read as Lisp does: a | or a \ in
// a symbol, which quotes or escapes characters there (|a b|, a\ b), or the |
// of a #|block comment|#. sx_parse would split such a symbol, or read the
// comment as forms. A | or \ in a string, in a ; comment or as the character
// of #\| is read alike by both. A pass that reads a def back and prints it
// leaves such a def as it is.
function sx_unreadable(src: string): boolean {
  if (!src.includes("|") && !src.includes("\\")) return false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\n" || c === "\t" || c === "\r" || c === "(" || c === ")") { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    let j = i;
    if (src.startsWith("#\\", j)) j += 3;
    for (; j < src.length && !" \n\t\r()\";".includes(src[j]); j++) if (src[j] === "|" || src[j] === "\\") return true;
    i = Math.max(j, i + 1);
  }
  return false;
}

function sx_strict(f: Sx, p: string): boolean {
  if (typeof f === "string") return f === p;
  if (f.length === 0) return false;
  const [h, ...xs] = f;
  const any = (ys: Sx[]) => ys.some((y) => sx_strict(y, p));
  if (typeof h !== "string") return any(f);
  switch (h) {
    case "bpass": case "beager": case "make-bthunk": case "lambda": case "quote": case "function": case "declare":
    case "cl:go":
      return false;
    case "and": case "or":
      return xs.length > 0 && sx_strict(xs[0], p);
    case "if":
      return sx_strict(xs[0], p) || (sx_strict(xs[1], p) && sx_strict(xs[2] ?? "nil", p));
    case "cond": {
      const go = (i: number): boolean => {
        if (i >= xs.length) return false;
        const cl = xs[i] as Sx[];
        const [c, ...body] = cl;
        const last = i === xs.length - 1;
        if (last && c === "t") return any(body);
        return sx_strict(c, p) || (any(body) && go(i + 1));
      };
      return go(0);
    }
    case "let": case "let*": {
      const binds = (xs[0] as Sx[]) ?? [];
      return binds.some((b) => Array.isArray(b) && b.length > 1 && sx_strict(b[1], p)) || any(xs.slice(1));
    }
    case "cl:prog":
      return any(xs.slice(1));
    case "the":
      return sx_strict(xs[1], p);
    default:
      return any(xs);
  }
}

// ---- Loop Register Types Pass ----
// A self-tail loop sets its parameters with psetq and jumps back, and SBCL takes
// a proclaimed ftype as an assertion on the arguments at entry only: once a
// parameter is set, the loop reads it as of type t, and every use of it
// (arithmetic, an aref, a struct slot) goes through a generic call or a check.
// This pass declares, in each loop of one def, each parameter's type from the
// ftype above the defun, so the type holds in every round. A round assigns its
// parameter a value of the same Bend type, so the same Lisp type; a lazy
// parameter, which may hold a thunk, is t in the ftype and stays undeclared. A
// loop of several defs (a $pc dispatch) shares its registers among defs whose
// parameters differ, so it is left as it is.

// ---- String Builder Loop Pass ----
// A self-tail loop that builds a string one character at a time puts each
// character in front of an accumulator parameter: every jump sets it to
// (bstr-con c (bstr-store acc)), and the rounds read it nowhere else, only the
// returns. Each bstr-con makes a node, and the string is a chain of them until
// something flattens it. This pass keeps the characters in a buffer local to
// the call instead, filled from the back (bsb-con), and the returns read
// (let ((acc (bsb-done buffer start acc0))) ...), once per return, where acc0,
// the parameter, now keeps the value it came in with. The buffer starts as "". The jump still names the parameter, set to itself, so the
// character is computed where it was.

// For the report. A candidate: a parameter of a loop's defun that some jump sets to a
// character in front of something, (bstr-con c x), found in each defun of a def's text.
function buildCands(def: string): { fn: string; params: string[]; ks: string[] }[] {
  if (!REPORTING || !def.includes("(cl:go :loop)") || !def.includes("(bstr-con ")) return [];
  const out: { fn: string; params: string[]; ks: string[] }[] = [];
  for (const f of sx_parse(def)) {
    if (typeof f === "string" || f[0] !== "defun" || typeof f[1] !== "string" || typeof f[2] === "string") continue;
    const params = f[2].filter((q): q is string => typeof q === "string");
    const ks = new Set<string>();
    const find = (x: Sx): void => {
      if (typeof x === "string") return;
      if (x[0] === "cl:psetq" || x[0] === "cl:psetf")
        for (let i = 1; i + 1 < x.length; i += 2) {
          const e = x[i + 1];
          if (typeof x[i] === "string" && params.includes(x[i] as string) && typeof e !== "string" && e[0] === "bstr-con") ks.add(x[i] as string);
        }
      x.forEach(find);
    };
    find(f);
    if (ks.size > 0) out.push({ fn: f[1], params, ks: params.filter((k) => ks.has(k)) });
  }
  return out;
}

function buildCl(defTexts: string[]): string[] {
  const syms = REPORTING ? reportDefSyms() : new Map<string, Name>();
  const bendParam = (fn: string, params: string[], k: string): string => reportParam(syms, fn, params.indexOf(k), k);
  // every candidate of the def declined, for a reason that holds for the whole defun
  const skip = (def: string, why: string): string => {
    for (const c of buildCands(def)) for (const k of c.ks) report("build", c.fn, `declined: parameter ${bendParam(c.fn, c.params, k)}: ${why}`);
    return def;
  };
  const count = (x: Sx, a: string): number => (typeof x === "string" ? (x === a ? 1 : 0) : x.reduce((n: number, y) => n + count(y, a), 0));
  const subst = (x: Sx, a: string, by: Sx): Sx => (typeof x === "string" ? (x === a ? by : x) : x.map((y) => subst(y, a, by)));
  const deferred = (x: Sx, a: string): boolean =>
    typeof x !== "string" && (["make-bthunk", "lambda", "cl:lambda", "function", "quote"].includes(x[0] as string) ? count(x, a) > 0 : x.some((y) => deferred(y, a)));
  return defTexts.map((def) => {
    if (!def.includes("(cl:go :loop)") || !def.includes("(bstr-con ")) return def;
    if (def.includes("($pc ")) return skip(def, "its loop runs several defs that call each other in tail position, and they share its parameters");
    const d = def.search(/^\(defun /m);
    if (d < 0) return def;
    if (def.indexOf("\n(defun ", d + 1) >= 0) return skip(def, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, readBackWhy.unreadable);
    const forms = sx_parse(def.slice(d));
    if (forms.length !== 1) return skip(def, readBackWhy.body);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || typeof params === "string") return skip(def, readBackWhy.name);
    if (!params.every((q) => typeof q === "string" && !q.startsWith("&"))) return skip(def, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, readBackWhy.body);
    const loop = rest[0];
    if (typeof loop === "string" || loop.length !== 4 || loop[0] !== "cl:prog" || typeof loop[1] === "string" || loop[1].length !== 0 || loop[2] !== ":loop")
      return skip(def, "its loop has variables of its own or more than one form: another pass (Heap Frames, Forward String) made it");
    let body = loop[3];
    if (typeof body === "string" || body[0] !== "let*" || typeof body[1] === "string") return skip(def, "a round of its loop does not start by naming its parameters");
    if (count(body, "cl:prog") !== 0) return skip(def, "a round of its loop holds another loop");
    const outer: Sx[] = [];
    const typed: Sx[] = [];
    // the candidates, by parameter, each reported once: applied or why not
    const cands = new Set(buildCands(def).flatMap((c) => (c.fn === name ? c.ks : [])));
    // a parameter by the name a round gives it, else by the def's own (a twin's defun has no def of its own)
    const named = new Map((body[1] as Sx[]).flatMap((b): [string, string][] => (Array.isArray(b) && typeof b[0] === "string" && typeof b[1] === "string" && FL.locals.has(b[0]) ? [[b[1], b[0]]] : [])));
    const pname = (k: string): string => (named.has(k) ? reportLocal(named.get(k)!) : bendParam(name, params as string[], k));
    const no = (k: string, why: string): void => {
      if (!cands.delete(k)) return;
      report("build", name, `declined: parameter ${pname(k)}: ${why}`);
    };
    for (const b of body[1] as Sx[]) {
      if (typeof b === "string" || b.length !== 2 || typeof b[0] !== "string" || typeof b[1] !== "string") continue;
      const [v, k] = b as [string, string];
      if (!(params as string[]).includes(k)) continue;
      if (count(body, v) < 2) {
        no(k, "the loop never reads it");
        continue;
      }
      // every jump sets k to (bstr-con c (bstr-store v)) or (bstr-con c v)
      const sets: Sx[][] = [];
      const findSets = (x: Sx): void => {
        if (typeof x === "string") return;
        if (x[0] === "cl:psetq" || x[0] === "cl:psetf") sets.push(x);
        x.forEach(findSets);
      };
      findSets(body);
      let slots = 0;
      let ok = sets.length > 0;
      let why = "";
      for (const st of sets) {
        const at = st.findIndex((y, i) => i % 2 === 1 && y === k);
        if (at < 0) { ok = false; why = "a call of itself in tail position passes it on as it is"; break; }
        const e = st[at + 1];
        if (e === v || e === k) { ok = false; why = "a call of itself in tail position passes it on as it is"; break; }
        if (typeof e === "string" || e[0] !== "bstr-con" || e.length !== 3) { ok = false; why = "a call of itself in tail position passes something other than a character in front of it"; break; }
        const acc = e[2];
        const accOk = acc === v || (typeof acc !== "string" && acc.length === 2 && acc[0] === "bstr-store" && acc[1] === v);
        if (!accOk) {
          ok = false;
          const inner = typeof acc !== "string" && acc.length === 2 && acc[0] === "bstr-store" ? acc[1] : acc;
          why =
            typeof inner !== "string" && inner.length === 2 && inner[0] === "bforce" && inner[1] === v
              ? "it is lazy: a call of itself in tail position forces it to put a character in front of it"
              : "a call of itself in tail position puts a character in front of something other than it";
          break;
        }
        if (count(e[1], v) !== 0) { ok = false; why = "a call of itself in tail position reads it to compute the character it puts in front"; break; }
        slots++;
      }
      if (!ok) {
        no(k, why);
        continue;
      }
      // the rest of the reads of v are in returns, evaluated there
      let rets = 0;
      let retOk = true;
      const findRets = (x: Sx): void => {
        if (typeof x === "string") return;
        if (x[0] === "cl:return") {
          const c = count(x, v);
          if (c > 0 && deferred(x, v)) retOk = false;
          rets += c;
          return;
        }
        x.forEach(findRets);
      };
      findRets(body);
      // v: its binding, one per slot, the returns; k: its binding, one place per slot
      if (!retOk) {
        no(k, "a value the loop returns reads it inside a lambda or a thunk");
        continue;
      }
      if (count(body, v) !== 1 + slots + rets) {
        no(k, "a round reads it other than to put a character in front of it");
        continue;
      }
      if (count(body, k) !== 1 + slots) {
        no(k, "a round reads the loop's register for it other than through its name");
        continue;
      }
      const bb = `${k}$sb`;
      const bp = `${k}$sp`;
      const rewrite = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        if (x[0] === "cl:return") return count(x, v) === 0 ? x : ["cl:return", ["let", [[v, ["bsb-done", bb, bp, k]]], x[1]]];
        if (x[0] === "cl:psetq" || x[0] === "cl:psetf") {
          const at = x.findIndex((y, i) => i % 2 === 1 && y === k);
          const e = x[at + 1] as Sx[];
          return x.map((y, i) => (i === at + 1 ? ["cl:progn", ["multiple-value-setq", [bb, bp], ["bsb-con", bb, bp, rewrite(e[1])]], k] : rewrite(y)));
        }
        return x.map(rewrite);
      };
      body = [body[0], (body[1] as Sx[]).filter((y) => y !== b), ...(body as Sx[]).slice(2).map(rewrite)];
      outer.push([bb, '""'], [bp, "0"]);
      typed.push(["type", "bend-str", bb], ["type", "fixnum", bp]);
      if (cands.delete(k)) report("build", name, `applied, parameter ${pname(k)}: the characters go into a buffer`);
    }
    for (const k of [...cands]) no(k, "a round of its loop does not name it once at its start");
    if (outer.length === 0) return def;
    const out: Sx = ["let", outer, ["declare", ...typed], ["cl:prog", [], ":loop", body]];
    return def.slice(0, d) + `(defun ${name} (${(params as string[]).join(" ")})\n` + decls.map((x) => `  ${sx_flat(x)}\n`).join("") + `  ${sx_show(out, 2)})\n`;
  });
}

// ---- Forward String Pass ----
// A function that returns a String made of characters and strings in front of
// a call to itself on the rest, `SCon{c, f(t)}` or `"&amp;" ++ f(t)`, is
// emitted as that: `(bstr-con c (bstr-store (f t)))`, one frame of the Lisp
// control stack and one rope node for each piece, so markdown's `clean` over a
// 300 KB document is 300,000 frames deep. This pass makes such a function a
// loop that writes the pieces forward into a buffer local to the call
// (bfwd-con, bfwd-append), sets its parameters to the call's arguments and
// jumps back; a return of a string with no call of the function joins the
// buffer in front of it (bfwd-done). Covered, at each value the function can
// end in: pieces in front of a direct call; pieces in front of a variable that
// a let* bound to such a form earlier on the same path (`+r = esc(t)` read in
// several arms), the binding becoming nothing, or temporaries for the parts it
// evaluated there, so each is evaluated where and as often as it was. A
// function whose call is read anywhere else, or that leaves a bound call
// unread on some path, stays as it is.

// True once a def of this file uses the bfwd functions, which the runtime then carries.
let FWD_USED = false;

const FWD_RUNTIME_SYMBOLS = ["bfwd-grow", "bfwd-con", "bfwd-append", "bfwd-done"];

const CL_FWD_RUNTIME = `
;; A function that puts characters and strings in front of a call to itself
;; (see the Forward String Pass in the emitter) writes them in order into a
;; buffer, fb below fp, and joins the buffer in front of the string the last
;; round returns. The buffer starts empty, so a call that writes nothing
;; allocates nothing and returns that string as it is; joined, the string goes
;; through bstr-store, as bsb-done does.
(declaim (inline bfwd-grow bfwd-con))
(defun bfwd-grow (fb fp n)
  (declare (type bend-str fb) (type fixnum fp n))
  (if (<= (the fixnum (+ fp n)) (length fb))
      fb
      (let ((nb (make-string (max 16 (* 2 (length fb)) (the fixnum (+ fp n))) :element-type 'character)))
        (declare (type bend-str nb))
        (cl:replace nb fb :end2 fp)
        nb)))

(defun bfwd-con (fb fp c)
  (declare (type bend-str fb) (type fixnum fp c))
  (let ((fb (bfwd-grow fb fp 1)))
    (declare (type bend-str fb))
    (setf (schar fb fp) (bchar c))
    (values fb (the fixnum (1+ fp)))))

(defun bfwd-append (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (multiple-value-bind (str start end) (bstr-span s)
    (declare (type bend-str str) (type fixnum start end))
    (let* ((n (- end start))
           (fb (bfwd-grow fb fp n)))
      (declare (type fixnum n) (type bend-str fb))
      (cl:replace fb str :start1 fp :start2 start :end2 end)
      (values fb (the fixnum (+ fp n))))))

(defun bfwd-done (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (if (= fp 0) s (bstr-append (subseq fb 0 fp) (bstr-store s))))
`.trim();

const FWD_PROG = `(cl:prog ((\$fb "") (\$fp 0))\n`;

// For the report. A candidate: a defun with a character or a string in front of a call of
// itself, (bstr-con c (f ..)) or (bstr-append s (f ..)), or of a name a let bound to a form
// that calls it.
function fwdCands(def: string): string[] {
  if (!REPORTING || (!def.includes("(bstr-con ") && !def.includes("(bstr-append "))) return [];
  const unthe = (e: Sx): Sx => (typeof e !== "string" && e[0] === "the" && e.length === 3 ? unthe(e[2]) : e);
  const out: string[] = [];
  for (const f of sx_parse(def)) {
    if (typeof f === "string" || f[0] !== "defun" || typeof f[1] !== "string" || !f[1].startsWith("$")) continue;
    const name = f[1];
    const callVars = new Set<string>();
    const binds = (x: Sx): void => {
      if (typeof x === "string") return;
      if ((x[0] === "let" || x[0] === "let*") && Array.isArray(x[1]))
        for (const b of x[1]) if (Array.isArray(b) && b.length === 2 && typeof b[0] === "string" && sx_count_calls(b[1], name) > 0) callVars.add(b[0]);
      x.forEach(binds);
    };
    binds(f);
    const rest = (e0: Sx): boolean => {
      let e = unthe(e0);
      if (typeof e !== "string" && e[0] === "bstr-store" && e.length === 2) e = unthe(e[1]);
      if (typeof e === "string") return callVars.has(e);
      return e[0] === name || ((e[0] === "bstr-con" || e[0] === "bstr-append") && e.length === 3 && rest(e[2]));
    };
    const find = (x: Sx): boolean => typeof x !== "string" && (((x[0] === "bstr-con" || x[0] === "bstr-append") && x.length === 3 && rest(x[2])) || x.some(find));
    if (find(f)) out.push(name);
  }
  return out;
}

function fwdCl(defTexts: string[]): string[] {
  FWD_USED = false;
  return defTexts.map((def) => {
    let why: string | null = null;
    const out = fwdDef(def, (w) => {
      why ??= w;
    });
    if (out !== null) {
      FWD_USED = true;
      const fn = out.match(/^\(defun (\S+)/m)![1];
      report("fwd", fn, "applied, the pieces in front of its call of itself are written forward into a buffer, in a loop");
      return out;
    }
    if (why !== null) for (const fn of fwdCands(def)) report("fwd", fn, `declined: ${why}`);
    return def;
  });
}

// def as a loop that writes forward; null when it is not one, with the check that stopped it
// handed to no (for the report).
function fwdDef(def: string, no: (why: string) => void = () => {}): string | null {
  if (!def.includes("(bstr-con ") && !def.includes("(bstr-append ")) return null;
  const at = def.search(/^\(defun /m);
  if (at < 0) return null;
  if (def.indexOf("\n(defun ", at + 1) >= 0) return no(readBackWhy.several(def)), null;
  if (sx_unreadable(def)) return no(readBackWhy.unreadable), null;
  if (/fwd\$|\$fb|\$fp/.test(def)) return no("its Lisp already holds a name the pass gives its own variables ($fb, $fp, fwd$...)"), null;
  const forms = sx_parse(def.slice(at));
  if (forms.length !== 1) return no(readBackWhy.body), null;
  const form = forms[0] as Sx[];
  const [, name, params] = form;
  if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return no(readBackWhy.name), null;
  if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return no(readBackWhy.lambdaList), null;
  if (sx_count_calls(form, name) === 0) return no("it does not call itself"), null;
  let rest = form.slice(3);
  const decls: Sx[] = [];
  while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
    decls.push(rest[0]);
    rest = rest.slice(1);
  }
  if (rest.length !== 1) return no(readBackWhy.body), null;
  const body = rest[0];
  const control = new Set(["cl:prog", "cl:return", "cl:go", "cl:block", "cl:return-from", "cl:loop", "cl:dolist", "cl:dotimes", "cl:tagbody", "$pc"]);
  let args: string[];
  let inner: Sx;
  let topDecls = decls;
  if (typeof body !== "string" && body[0] === "cl:prog" && body.length === 4 && body[2] === ":loop" && Array.isArray(body[1]) && body[1].length === 0) {
    // a loop already: its jumps stay, its returns are looked at
    inner = body[3];
    if (sx_has(inner, (a) => control.has(a) && a !== "cl:return" && a !== "cl:go"))
      return no("its loop holds a form the pass does not follow: another loop, a block, or a jump other than to its start"), null;
    args = params as string[];
  } else {
    // not a loop yet: the parameters become $0.., read through a binding made anew each round,
    // so a closure made in one round keeps that round's values
    if (sx_has(body, (a) => control.has(a) || /^\$\d+$/.test(a)))
      return no("its body holds a loop, a jump, or a name ($0, $1, ...) the pass gives the loop's parameters"), null;
    args = (params as string[]).map((_, i) => `$${i}`);
    const renamed = new Map((params as string[]).map((p, i) => [p, `$${i}`]));
    const rename = (x: Sx): Sx => (typeof x === "string" ? (renamed.get(x) ?? x) : x.map(rename));
    const ign: Sx[] = [];
    topDecls = [];
    for (const d of decls) {
      const specs = (d as Sx[]).slice(1);
      const isIgn = (s: Sx) => typeof s !== "string" && (s[0] === "ignorable" || s[0] === "ignore");
      ign.push(...specs.filter(isIgn));
      const other = specs.filter((s) => !isIgn(s));
      if (other.length) topDecls.push(rename(["declare", ...other]));
    }
    inner = ["let*", (params as string[]).map((p, i) => [p, args[i]]), ...(ign.length ? [["declare", ...ign]] : []), sx_tails(body)];
  }

  // How often each name is bound or assigned: one that is bound once holds one
  // value wherever it is in scope, so it can be read later in its place.
  const binders = new Map<string, number>();
  const bound = (v: Sx, n = 1) => {
    if (typeof v === "string") binders.set(v, (binders.get(v) ?? 0) + n);
  };
  const scan = (x: Sx): void => {
    if (typeof x === "string") return;
    const h = x[0];
    if ((h === "let" || h === "let*" || h === "cl:prog" || h === "prog") && Array.isArray(x[1])) for (const b of x[1]) bound(Array.isArray(b) ? b[0] : b);
    if ((h === "lambda" || h === "cl:lambda" || h === "multiple-value-bind") && Array.isArray(x[1])) x[1].forEach((v) => bound(v));
    if (h === "cl:psetq" || h === "cl:setq" || h === "setq" || h === "psetq" || h === "cl:psetf" || h === "setf") x.forEach((v, i) => i % 2 === 1 && bound(v, 2));
    if (h === "multiple-value-setq" && Array.isArray(x[1])) x[1].forEach((v) => bound(v, 2));
    x.forEach(scan);
  };
  scan(inner);
  const safe = (e: Sx): boolean =>
    typeof e === "string"
      ? (binders.get(e) ?? 0) <= 1
      : e.length === 2 && e[0] === "bpass" && typeof e[1] === "string" && (binders.get(e[1]) ?? 0) <= 1;

  type Piece = { char: boolean; e: Sx };
  type Hole = { pieces: Piece[]; args: Sx[] };
  type Env = { pending: string | null; hole: Hole | null };
  // a name for the report: the source's, or what the emitter bound itself
  const fwdName = (v: string): string => (FL.held.has(v) ? "a value it computes on the way" : reportLocal(v));
  const BAIL = new Error("fwd");
  let bailWhy = "";
  const bail = (why: string): never => {
    bailWhy = why;
    throw BAIL;
  };
  const unread = (v: string): string => `on some path a value it returns does not end in ${fwdName(v)}, the call of itself bound to it`;
  const holeVars = new Set<string>();
  const mentions = (x: Sx): boolean => sx_count_calls(x, name) > 0 || sx_has(x, (a) => holeVars.has(a));
  const unthe = (e: Sx): Sx => (typeof e !== "string" && e[0] === "the" && e.length === 3 ? unthe(e[2]) : e);
  // e as pieces in front of a direct call (args) or of the pending variable (args null)
  const step = (e0: Sx, env: Env): { pieces: Piece[]; args: Sx[] | null } | null => {
    const e = unthe(e0);
    if (typeof e === "string") return e === env.pending ? { pieces: [], args: null } : null;
    if (e[0] === name) return e.length - 1 === args.length && !e.slice(1).some(mentions) ? { pieces: [], args: e.slice(1) } : null;
    if ((e[0] === "bstr-con" || e[0] === "bstr-append") && e.length === 3 && !mentions(e[1])) {
      let r = unthe(e[2]);
      if (typeof r !== "string" && r[0] === "bstr-store" && r.length === 2) r = r[1];
      const s = step(r, env);
      return s && { pieces: [{ char: e[0] === "bstr-con", e: e[1] }, ...s.pieces], args: s.args };
    }
    return null;
  };
  let tmp = 0;
  let steps = 0;
  let bases = 0;
  const ret = (e: Sx, env: Env): Sx => {
    if (!mentions(e)) {
      if (env.pending !== null) bail(unread(env.pending));
      bases++;
      return ["cl:return", ["bfwd-done", "$fb", "$fp", e]];
    }
    const s = step(e, env);
    if (s === null) return bail("a value it returns uses its call of itself other than as the string after characters and strings in front of it");
    if (s.args !== null && env.pending !== null) return bail(`a value it returns calls itself again while ${fwdName(env.pending)} holds a call of itself`);
    steps++;
    const pieces = [...s.pieces, ...(s.args === null ? env.hole!.pieces : [])];
    const to = s.args ?? env.hole!.args;
    return [
      "cl:progn",
      ...pieces.map((p) => ["multiple-value-setq", ["$fb", "$fp"], [p.char ? "bfwd-con" : "bfwd-append", "$fb", "$fp", p.e]]),
      ["cl:psetq", ...args.flatMap((a, i) => [a, to[i]])],
      ["cl:go", ":loop"],
    ];
  };
  // a form whose value is not the function's: no call, no hole, no return in it
  const plain = (x: Sx): Sx =>
    mentions(x)
      ? bail("the result of its call of itself is read other than at the end of a value it returns")
      : sx_has(x, (a) => a === "cl:return")
        ? bail("a value it returns sits inside a form the pass does not follow")
        : x;
  const walk = (x: Sx, env: Env): Sx => {
    if (typeof x === "string") return env.pending !== null ? bail(unread(env.pending)) : plain(x);
    const h = x[0];
    if (h === "cl:return" && x.length === 2) return ret(x[1], env);
    if ((h === "let*" || h === "let") && x.length >= 3 && Array.isArray(x[1])) {
      let e = env;
      const binds: Sx[] = [];
      for (const b of x[1]) {
        if (!Array.isArray(b) || b.length !== 2 || typeof b[0] !== "string" || !mentions(b[1])) {
          binds.push(plain(b));
          continue;
        }
        const [v, init] = b as [string, Sx];
        if (h === "let") bail(`${fwdName(v)} is bound to a call of itself in a let whose bindings are made in parallel`);
        if ((binders.get(v) ?? 0) !== 1) bail(`${fwdName(v)}, bound to a call of itself, is bound or set more than once`);
        const s = step(init, e);
        if (s === null)
          bail(
            FL.held.has(v)
              ? "a value it computes on the way uses its call of itself other than as the string after characters and strings in front of it"
              : `${fwdName(v)} is bound to its call of itself with something other than characters and strings in front of it`,
          );
        if (s!.args !== null && e.pending !== null) bail(`${fwdName(v)} is bound to a call of itself while ${fwdName(e.pending)} holds another`);
        // what the binding evaluated, evaluated there still: into temporaries, unless a name or constant
        const out: Sx[][] = [];
        const fix = (y: Sx): Sx => {
          if (safe(y)) return y;
          const t = `fwd$${tmp++}`;
          out.push([t, y]);
          return t;
        };
        const own = s!.pieces.map((p) => ({ char: p.char, e: fix(p.e) }));
        const hargs = s!.args === null ? e.hole!.args : s!.args.map(fix);
        binds.push(...out);
        holeVars.add(v);
        e = { pending: v, hole: { pieces: [...own, ...(s!.args === null ? e.hole!.pieces : [])], args: hargs } };
      }
      const forms = x.slice(2);
      return [h, binds, ...forms.slice(0, -1).map(plain), walk(forms.at(-1)!, e)];
    }
    if (h === "if" && x.length === 4) return [h, plain(x[1]), walk(x[2], env), walk(x[3], env)];
    if (h === "cond") {
      return [
        h,
        ...x.slice(1).map((c) => {
          if (typeof c === "string" || c.length < 2) return env.pending !== null ? bail(unread(env.pending)) : plain(c);
          return [plain(c[0]), ...c.slice(1, -1).map(plain), walk(c.at(-1)!, env)];
        }),
      ];
    }
    if ((h === "progn" || h === "cl:progn") && x.length >= 2) return [h, ...x.slice(1, -1).map(plain), walk(x.at(-1)!, env)];
    return env.pending !== null ? bail(unread(env.pending)) : plain(x);
  };
  let out: Sx;
  try {
    out = walk(inner, { pending: null, hole: null });
  } catch (err) {
    if (err === BAIL) return no(bailWhy), null;
    throw err;
  }
  if (steps === 0) return no("no value it returns ends in its call of itself"), null;
  if (bases === 0) return no("every value it returns holds a call of itself: none ends the string"), null;
  // the shape of an emitted loop, with the buffer in the prog's variables, so
  // peelCl can still carry a string parameter as an index
  return (
    def.slice(0, at) +
    `(defun ${name} (${args.join(" ")})\n` +
    topDecls.map((d) => `  ${sx_flat(d)}\n`).join("") +
    `  (cl:prog (($fb "") ($fp 0))\n   (declare (type bend-str $fb) (type fixnum $fp))\n   :loop\n    ${sx_show(out, 4)}))\n`
  );
}

// A lazy parameter is read as (bforce p), whose result SBCL knows nothing of. This pass, the
// last, writes each such read as (the T (bforce p)), T the parameter's type. A function an
// earlier pass split off a defun (its name the defun's and a suffix after a second $) holds
// the same parameters under the same names.
function forceTypesCl(defTexts: string[]): string[] {
  return defTexts.map((text) =>
    text
      .split(/(?=^\(defun )/m)
      .map((part) => {
        const name = /^\(defun (\S+) /.exec(part)?.[1];
        if (name === undefined) return part;
        const split = name.indexOf("$", 1);
        const types = FORCE_TYPES.get(name) ?? (split > 0 ? FORCE_TYPES.get(name.slice(0, split)) : undefined);
        if (types === undefined) return part;
        return part.replace(/\(bforce ([^()\s]+)\)/g, (whole, p: string) => {
          const ty = types.get(p);
          return ty === undefined || ty === null || ty === "t" ? whole : `(the ${ty} ${whole})`;
        });
      })
      .join(""),
  );
}

function loopTypesCl(defTexts: string[]): string[] {
  const re = /\(declaim \(ftype \(function \(([^()]*)\) \(values [^\n]*\)\) (\S+)\)\)\n(?:\(declaim \(inline \S+\)\)\n)?\(defun (\S+) \(([^()]*)\)\n/g;
  return defTexts.map((text) => {
    if (!text.includes("(cl:go :loop)") || text.includes("($pc ")) return text;
    return text.replace(re, (whole, types: string, declared: string, name: string, params: string) => {
      const ts = types.split(/\s+/).filter(Boolean);
      const ps = params.split(/\s+/).filter(Boolean);
      if (declared !== name || ts.length !== ps.length) return whole;
      const decls = ps.flatMap((q, i) => (ts[i] === "t" ? [] : [`(type ${ts[i]} ${q})`]));
      return decls.length === 0 ? whole : `${whole}  (declare ${decls.join(" ")})\n`;
    });
  });
}

// ---- String Peel Optimization Pass (strpeel for Common Lisp) ----
// When a function parameter is a String that is only ever inspected at its head
// (`bstr-empty-p`, `bstr-head`) or advanced by one character (`bstr-tail`) in a
// tail-call loop, carry `(string, fixnum-index, fixnum-length)` in registers
// instead of allocating a `bstr-slice` struct per character.

function occIdent(text: string, id: string): number {
  const esc = id.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9_$+-])${esc}(?![A-Za-z0-9_$+-])`, "g");
  return [...text.matchAll(re)].length;
}

// Replace every call (f a b ...) in text, whose arguments may hold nested forms, by
// what rep returns for the whole call and the text of its arguments.
function replaceCalls(text: string, f: string, rep: (whole: string, argStr: string) => string): string {
  const open = `(${f} `;
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf(open, from);
    if (at < 0) return out + text.slice(from);
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let i = at; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (ch === "\\") i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return out + text.slice(from);
    out += text.slice(from, at) + rep(text.slice(at, end + 1), text.slice(at + open.length, end));
    from = end + 1;
  }
}

function splitSexpArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) cur += s[++i];
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth--;
      cur += ch;
    } else if (/\s/.test(ch) && depth === 0) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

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

export let REBUILD_REPORT: string[] = [];

// The constructors whose rebuilds the pass may replace: each one's make-X and
// its slot readers, in slot order. Not a native type (List, String, ...), a
// word, a runtime struct (tuple, Cmp, Word), nor a constructor without fields.
export type RebuildCtor = { make: string; acc: string[]; bend?: string };
function rebuildCtors(): RebuildCtor[] {
  const out: RebuildCtor[] = [];
  for (const k of Object.keys(FL.book.ctrs)) {
    const ctr = FL.book.ctrs[k];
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
  REBUILD_REPORT = [];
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
    if (!REPORTING || !def.includes("make-")) return def;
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
    const allReads = REPORTING ? readsOf(rest[0], new Map()) : new Map<string, Read>();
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
          REBUILD_REPORT.push(`${name} ${h0} ${v}`);
          if (REPORTING) report("rebuild", name, `applied, ${site(x)} is ${reportLocal(v!)} itself`);
          return v!;
        }
        const rs = REPORTING ? candOf(x, allReads) : null;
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

// ---- Heap Frames Pass ----
// A Bend function that walks a list calls itself for the rest and then does
// something with the answer: `keep(ok, v, f(rest))`, `h <> f(rest)`. Emitted as
// it stands, that is one frame of the Lisp control stack for each element, and
// a thread's stack is a few megabytes. This pass keeps those frames on the
// heap instead. Where a function returns E and E holds a call to itself that
// is always evaluated, E is that call in a hole, E[$r]. The function pushes
// the values of the variables the hole reads (and, when it has more than one
// such site, the site's number on top) on a list of its own, `$k`, sets its
// parameters to the call's arguments and jumps to its start. Where it returns
// anything else, the value goes to `$r` and the function goes on at `:unwind`,
// which takes the frames off `$k`, the newest first: it pops the site's number,
// binds the hole's variables to the values pushed for them, and sets `$r` to
// the hole. The function is then a loop: its depth no longer follows its
// input, and a frame is one cons for each value its hole reads (one when it
// reads none) and one for the site's number.
//
// A function declared to return a pair whose every hole reads `$r` only
// through tuple-fst and tuple-snd, never under a lambda or a thunk (it would
// run after the next frame has set them), and ends in a pair being made, seen through
// an inlined function that takes `$r` (as Bytes.concat.total's
// `concat.total.con` does), carries the pair in two variables, `$ra` and `$rb`,
// and makes one tuple at the end instead of one for each frame.
//
// A hole that reads a name that looks like a local the pass did not see bound
// keeps a closure: its frame holds `(cl:lambda ($r) E[$r])`, called there.
//
// It is sound because the code is pure: the other arguments of E are now
// evaluated after the inner call and not before it, which nothing can observe.
// A self-call that is not always evaluated (under a thunk, a lambda, cond, if,
// and, or) stays a call.

function sx_flat(x: Sx): string {
  return typeof x === "string" ? x : `(${x.map(sx_flat).join(" ")})`;
}

function sx_show(x: Sx, ind: number): string {
  if (typeof x === "string") return x;
  const flat = sx_flat(x);
  if (ind + flat.length <= 112 || x.length === 0) return flat;
  const head = x[0];
  let s = `(${typeof head === "string" ? head : sx_show(head, ind + 1)}`;
  let start = 1;
  if (typeof head === "string" && x.length > 1 && ["let*", "let", "cl:prog", "cl:lambda", "lambda", "cl:return", "cl:push"].includes(head)) {
    s += ` ${sx_show(x[1], ind + head.length + 2)}`;
    start = 2;
  }
  const pad = " ".repeat(ind + 2);
  for (let i = start; i < x.length; i++) s += `\n${pad}${sx_show(x[i], ind + 2)}`;
  return `${s})`;
}

function sx_has(x: Sx, test: (atom: string) => boolean): boolean {
  return typeof x === "string" ? test(x) : x.some((y) => sx_has(y, test));
}

// x reads, sets or binds a variable whose name test accepts. A function's name
// at the head of a call is not a variable: the two never meet in Lisp.
function sx_has_var(x: Sx, test: (atom: string) => boolean): boolean {
  if (typeof x === "string") return test(x);
  if (x.length === 0) return false;
  const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
  if (h === "cond") return x.slice(1).some((c) => (typeof c === "string" ? test(c) : c.some((y) => sx_has_var(y, test))));
  if (["let", "let*", "multiple-value-bind", "lambda"].includes(h) && x.length >= 2 && sx_bound(x[1]).some(test)) return true;
  return x.some((y, i) => !(i === 0 && typeof y === "string") && sx_has_var(y, test));
}

// The heads whose arguments are all evaluated, each once, whenever the form is.
function sx_call_head(h: Sx): boolean {
  if (typeof h !== "string") return false;
  if (h === "make-bthunk") return false;
  return h.startsWith("$") || h.startsWith("make-") || ["cons", "bforce", "+", "-", "*", "1+", "1-"].includes(h);
}

// The path to a call of f in e that is evaluated whenever e is: the last one, or null.
function sx_self_path(e: Sx, f: string): number[] | null {
  if (typeof e === "string" || e.length === 0) return null;
  if (e[0] === f) return [];
  if (e[0] === "the" && e.length === 3) {
    const p = sx_self_path(e[2], f);
    return p && [2, ...p];
  }
  if (!sx_call_head(e[0])) return null;
  for (let i = e.length - 1; i >= 1; i--) {
    const p = sx_self_path(e[i], f);
    if (p) return [i, ...p];
  }
  return null;
}

function sx_count_calls(x: Sx, f: string): number {
  if (typeof x === "string") return 0;
  return (x[0] === f ? 1 : 0) + x.reduce((n: number, y) => n + sx_count_calls(y, f), 0);
}

// e with the node at path replaced; the node that was there.
function sx_swap(e: Sx, path: number[], by: Sx): [Sx, Sx] {
  if (path.length === 0) return [by, e];
  const list = e as Sx[];
  const [inner, was] = sx_swap(list[path[0]], path.slice(1), by);
  return [list.map((y, i) => (i === path[0] ? inner : y)), was];
}

// (the t e) with the declaration moved onto each value e can end in, when e
// branches or binds; else null.
function sx_the_in(t: Sx, e: Sx): Sx | null {
  if (typeof e === "string" || typeof e[0] !== "string") return null;
  const h = e[0].replace(/^cl:/, "");
  const on = (y: Sx): Sx => sx_the_in(t, y) ?? ["the", t, y];
  if ((h === "let" || h === "let*" || h === "progn") && e.length >= 3) return [...e.slice(0, -1), on(e.at(-1)!)];
  if (h === "if" && e.length === 4) return [e[0], e[1], on(e[2]), on(e[3])];
  if (h === "cond" && e.slice(1).every((c) => typeof c !== "string" && c.length >= 2))
    return [e[0], ...e.slice(1).map((c) => [...(c as Sx[]).slice(0, -1), on((c as Sx[]).at(-1)!)])];
  return null;
}

// A body that is not a loop yet, with each value it can end in wrapped in (cl:return ...).
function sx_tails(x: Sx): Sx {
  if (typeof x !== "string" && typeof x[0] === "string") {
    const h = x[0].replace(/^cl:/, "");
    if (h === "the" && x.length === 3) {
      const d = sx_the_in(x[1], x[2]);
      if (d !== null) return sx_tails(d);
    }
    if ((h === "let" || h === "let*" || h === "progn") && x.length >= 3) return [...x.slice(0, -1), sx_tails(x.at(-1)!)];
    if (h === "if" && x.length === 4) return [x[0], x[1], sx_tails(x[2]), sx_tails(x[3])];
    if (h === "cond" && x.slice(1).every((c) => typeof c !== "string" && c.length >= 2))
      return [x[0], ...x.slice(1).map((c) => [...(c as Sx[]).slice(0, -1), sx_tails((c as Sx[]).at(-1)!)])];
  }
  return ["cl:return", x];
}

// The names x reads and does not bind itself, besides those in bound, in the
// order first read. A head is a function's name, not a variable's.
function sx_free(x: Sx, bound: Set<string>, out: string[]): void {
  if (typeof x === "string") {
    if (!bound.has(x) && !out.includes(x)) out.push(x);
    return;
  }
  if (x.length === 0) return;
  if (typeof x[0] !== "string") {
    for (const y of x) sx_free(y, bound, out);
    return;
  }
  const h = x[0].replace(/^cl:/, "");
  if (h === "quote" || h === "function" || h === "declare") return;
  if (h === "the" && x.length === 3) return sx_free(x[2], bound, out);
  if (h === "cond") {
    for (const c of x.slice(1)) sx_free(typeof c === "string" ? c : ["progn", ...c], bound, out);
    return;
  }
  if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
    const inner = new Set(bound);
    for (const b of x[1]) {
      if (typeof b !== "string") for (const y of b.slice(1)) sx_free(y, h === "let*" ? inner : bound, out);
      const n = typeof b === "string" ? b : b[0];
      if (typeof n === "string") inner.add(n);
    }
    for (const y of x.slice(2)) sx_free(y, inner, out);
    return;
  }
  if (h === "multiple-value-bind" && x.length >= 3) {
    sx_free(x[2], bound, out);
    const inner = new Set([...bound, ...sx_bound(x[1])]);
    for (const y of x.slice(3)) sx_free(y, inner, out);
    return;
  }
  if (h === "lambda" && x.length >= 2) {
    const inner = new Set([...bound, ...sx_bound(x[1])]);
    for (const y of x.slice(2)) sx_free(y, inner, out);
    return;
  }
  for (const y of x.slice(1)) sx_free(y, bound, out);
}

// x binds n somewhere: let, let*, multiple-value-bind, lambda.
function sx_binds(x: Sx, n: string): boolean {
  if (typeof x === "string" || x.length === 0) return false;
  const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
  if (["let", "let*", "multiple-value-bind", "lambda"].includes(h) && x.length >= 2 && sx_bound(x[1]).includes(n)) return true;
  return x.some((y) => sx_binds(y, n));
}

// An inlined function of this file: its parameters, declarations and body.
type FrameInline = { params: string[]; decls: Sx[]; body: Sx };

// e with each call of an inlined function that takes $r as one of its
// arguments replaced by that function's body, with $r in that parameter's place
// and the other arguments bound to theirs (a let: each is evaluated where the
// call evaluated it), as deep as such calls go, at most 4 levels; null when e
// has no such call.
function sx_expand_r(e: Sx, inl: (f: string) => FrameInline | null, depth = 0): Sx | null {
  if (typeof e === "string" || depth >= 4) return null;
  if (typeof e[0] === "string") {
    const f = inl(e[0]);
    const args = e.slice(1);
    const at = args.indexOf("$r");
    if (f && f.params.length === args.length && at >= 0 && args.every((a, i) => i === at || !sx_has(a, (s) => s === "$r"))) {
      const p = f.params[at];
      if (!sx_binds(f.body, p) && !sx_has(f.body, (s) => s === "$r")) {
        const rename = (x: Sx): Sx => (typeof x === "string" ? (x === p ? "$r" : x) : x.map(rename));
        const binds = f.params.flatMap((q, i): Sx[] => (i === at ? [] : [[q, args[i]]]));
        // the declarations of the other parameters
        const decls = f.decls
          .map((d): Sx[] => [
            "declare",
            ...(d as Sx[]).slice(1).flatMap((s): Sx[] => {
              if (typeof s === "string") return [s];
              const lead = s[0] === "type" ? 2 : 1;
              const kept = s.filter((y, i) => i < lead || y !== p);
              return kept.length > lead ? [kept] : [];
            }),
          ])
          .filter((d) => d.length > 1);
        const body = rename(f.body);
        const out: Sx = binds.length ? ["let", binds, ...decls, body] : body;
        return sx_expand_r(out, inl, depth + 1) ?? out;
      }
    }
  }
  let changed = false;
  const out = e.map((y) => {
    const z = sx_expand_r(y, inl, depth);
    if (z === null) return y;
    changed = true;
    return z;
  });
  return changed ? out : null;
}

// e with each value it can end in handed to $ra and $rb by (cl:psetq $ra a $rb b):
// (make-tuple a b) gives a and b; $r leaves them as they are; any other value
// is read apart when any is true, else e gives null. A $r read whole anywhere
// else is sx_r_apart's to find.
function sx_pair_into(e: Sx, any: boolean): Sx | null {
  if (e === "$r") return ["cl:progn"];
  if (typeof e !== "string" && typeof e[0] === "string") {
    const h = e[0].replace(/^cl:/, "");
    if (h === "make-tuple" && e.length === 3) return ["cl:psetq", "$ra", e[1], "$rb", e[2]];
    if (h === "the" && e.length === 3) return sx_pair_into(e[2], any);
    const last = (y: Sx[]): Sx[] | null => {
      const t = sx_pair_into(y.at(-1)!, any);
      return t === null ? null : [...y.slice(0, -1), t];
    };
    if ((h === "let" || h === "let*" || h === "progn" || h === "multiple-value-bind") && e.length >= 3) return last(e);
    if (h === "if" && e.length === 4) {
      const a = sx_pair_into(e[2], any);
      const b = sx_pair_into(e[3], any);
      return a && b && [e[0], e[1], a, b];
    }
    if (h === "cond" && e.slice(1).every((c) => typeof c !== "string" && c.length >= 2)) {
      const cs = e.slice(1).map((c) => last(c as Sx[]));
      return cs.every((c) => c !== null) ? [e[0], ...(cs as Sx[])] : null;
    }
  }
  if (!any) return null;
  return ["let", [["$rp", e]], ["cl:psetq", "$ra", ["tuple-fst", "$rp"], "$rb", ["tuple-snd", "$rp"]]];
}

// The forms whose body can run later than the form itself: a closure made there
// would read $ra and $rb after the frame's psetq has given them the next pair.
const SX_DEFERS = new Set(["lambda", "make-bthunk", "function", "quote", "flet", "labels"]);

// e with (tuple-fst $r) and (tuple-snd $r) read as $ra and $rb; null if e reads
// $r any other way, or reads it in a form that can run later (SX_DEFERS).
function sx_r_apart(e: Sx): Sx | null {
  if (e === "$r") return null;
  if (typeof e === "string") return e;
  if (typeof e[0] === "string" && SX_DEFERS.has(e[0].replace(/^cl:/, ""))) return sx_has(e, (s) => s === "$r") ? null : e;
  if (e.length === 2 && (e[0] === "tuple-fst" || e[0] === "tuple-snd")) {
    let v = e[1];
    while (typeof v !== "string" && v.length === 2 && (v[0] === "bforce" || v[0] === "bpass" || v[0] === "beager")) v = v[1];
    if (v === "$r") return e[0] === "tuple-fst" ? "$ra" : "$rb";
  }
  const out: Sx[] = [];
  for (const y of e) {
    const z = sx_r_apart(y);
    if (z === null) return null;
    out.push(z);
  }
  return out;
}

// For the report. A candidate: a defun of a def's text that calls itself where the call is
// not a jump (a loop's rounds are jumps already).
function framesCands(def: string): string[] {
  if (!REPORTING) return [];
  return sx_parse(def).flatMap((f) =>
    typeof f !== "string" && f[0] === "defun" && typeof f[1] === "string" && f[1].startsWith("$") && sx_count_calls(f, f[1]) > 0 ? [f[1]] : [],
  );
}

export function unwindCl(defTexts: string[]): string[] {
  FRAMES_REPORT = [];
  const skip = (def: string, why: string): string => {
    for (const fn of framesCands(def)) report("frames", fn, `declined: ${why}`);
    return def;
  };
  const control = new Set(["cl:prog", "cl:return", "cl:go", "cl:block", "cl:return-from", "cl:loop", "cl:dolist", "cl:dotimes", "cl:tagbody"]);
  // the inlined functions, read when a hole calls one
  const inlText = new Map<string, string>();
  for (const def of defTexts) {
    const at = def.search(/^\(defun /m);
    if (at < 0) continue;
    for (const m of def.slice(0, at).matchAll(/^\(declaim \(inline (\S+)\)\)$/gm)) inlText.set(m[1], def.slice(at));
  }
  const inlRead = new Map<string, FrameInline | null>();
  const inl = (f: string): FrameInline | null => {
    if (inlRead.has(f)) return inlRead.get(f)!;
    let out: FrameInline | null = null;
    const text = inlText.get(f);
    const forms = text === undefined ? [] : sx_parse(text);
    const form = forms[0];
    if (forms.length === 1 && typeof form !== "string" && form[0] === "defun" && form[1] === f && typeof form[2] !== "string") {
      const params = form[2];
      let rest = form.slice(3);
      const decls: Sx[] = [];
      while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
        decls.push(rest[0]);
        rest = rest.slice(1);
      }
      if (rest.length === 1 && params.every((p) => typeof p === "string" && !p.startsWith("&"))) out = { params: params as string[], decls, body: rest[0] };
    }
    inlRead.set(f, out);
    return out;
  };
  return defTexts.map((def) => {
    const at = def.search(/^\(defun /m);
    if (at < 0) return def;
    if (def.indexOf("\n(defun ", at + 1) >= 0) return skip(def, readBackWhy.several(def));
    const forms = sx_parse(def.slice(at));
    if (forms.length !== 1) return skip(def, readBackWhy.body);
    const form = forms[0] as Sx[];
    const name = form[1];
    const params = form[2];
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return skip(def, readBackWhy.name);
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return skip(def, readBackWhy.lambdaList);
    if (sx_count_calls(form, name) === 0) return def;
    let rest = form.slice(3);
    let decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, readBackWhy.body);
    const body = rest[0];
    let inner: Sx;
    let args = params as string[];
    if (typeof body !== "string" && body[0] === "cl:prog" && body.length === 4 && body[2] === ":loop" && (body[1] as Sx[]).length === 0) {
      inner = body[3];
      if (sx_has(inner, (a) => control.has(a) && a !== "cl:return" && a !== "cl:go"))
        return skip(def, "its loop holds a form the pass does not follow: another loop, a block, or a jump other than to its start");
    } else {
      // not a loop yet: the parameters become $0.., read through a binding made anew each time round
      if (sx_has(body, (a) => control.has(a) || /^\$\d+$/.test(a)))
        return skip(def, "its body holds a loop, a jump, or a name ($0, $1, ...) the pass gives the loop's parameters");
      args = args.map((_, i) => `$${i}`);
      const renamed = new Map((params as string[]).map((p, i) => [p, `$${i}`]));
      const rename = (x: Sx): Sx => (typeof x === "string" ? (renamed.get(x) ?? x) : x.map(rename));
      decls = decls.map(rename);
      inner = ["let*", (params as string[]).map((p, i) => [p, `$${i}`]), sx_tails(body)];
    }
    // the pass's own names: an expression that reads one is left as it is. Its
    // variables are $-names and the emitter's are _-names; a $-name it emits
    // otherwise is a function's, which only a head can hold (sx_has_var).
    const own = (e: Sx): boolean => sx_has_var(e, (a) => /^\$\d+$/.test(a) || ["$r", "$k", "$ra", "$rb", "$rp", "$c"].includes(a));
    // a frame: what is pushed (the hole's variables, or a closure) and the hole
    type Frame = { vals: Sx[]; hole: Sx; closure: boolean };
    let frames: Frame[] = [];
    // the self-calls made a jump: those with a frame and those in tail position
    let heap = 0;
    let bad = false;
    // for the report: why a value the function returns, holding a call of itself, kept it a call
    let stays = new Set<string>();
    // more than one site: each frame has its site's number on top
    let many = false;
    // the function ends in e
    const end = (e: Sx): Sx => ["cl:progn", ["cl:setq", "$r", e], ["cl:go", ":unwind"]];
    const site = (x: Sx[], scope: Set<string>): Sx => {
      if (x.length !== 2) {
        bad = true;
        return x;
      }
      // (the t (f ..)) of f's own call declares what f's ftype already says
      const e = typeof x[1] !== "string" && x[1][0] === "the" && x[1].length === 3 && sx_self_path(x[1][2], name)?.length === 0 ? x[1][2] : x[1];
      const path = sx_self_path(e, name);
      if (path === null || own(e)) {
        if (REPORTING && sx_count_calls(e, name) > 0)
          stays.add(
            path === null
              ? "a call of itself in a value it returns is under a form the pass does not know to evaluate it: a lambda, a thunk, a test, or a call other than of a def, a constructor, cons or arithmetic"
              : "a value it returns around its call of itself reads a name the pass gives its own variables ($0, $r, $k, ...)",
          );
        return end(e);
      }
      const [hole, call] = sx_swap(e, path, "$r");
      if ((call as Sx[]).length - 1 !== args.length) {
        if (REPORTING) stays.add("a call of itself in a value it returns has another number of arguments than it has parameters");
        return end(e);
      }
      heap++;
      const set: Sx[] = ["cl:psetq", ...args.flatMap((a, i) => [a, (call as Sx[])[i + 1]])];
      const jump: Sx[] = [set, ["cl:go", ":loop"]];
      if (path.length === 0) return ["cl:progn", ...jump];
      const free: string[] = [];
      sx_free(hole, new Set(["$r"]), free);
      // a name that looks like a local the walk did not see bound: the closure finds it
      const closure = free.some((a) => !scope.has(a) && /^(_|\$[A-Za-z])/.test(a));
      const vals: Sx[] = closure ? [["cl:lambda", ["$r"], hole]] : free.filter((a) => scope.has(a));
      const tag = frames.length;
      frames.push({ vals, hole, closure });
      const pushes: Sx[] = (vals.length || many ? vals : ["nil"]).map((v) => ["cl:push", v, "$k"]);
      if (many) pushes.push(["cl:push", String(tag), "$k"]);
      return ["cl:progn", ...pushes, ...jump];
    };
    // scope: the names bound where x is
    const walk = (x: Sx, scope: Set<string>): Sx => {
      if (typeof x === "string") return x;
      if (x[0] === "cl:return") return site(x, scope);
      const h = typeof x[0] === "string" ? x[0].replace(/^cl:/, "") : "";
      if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
        const inner = new Set(scope);
        const binds = x[1].map((b) => {
          const out = typeof b === "string" ? b : b.map((y, i) => (i === 0 ? y : walk(y, h === "let*" ? inner : scope)));
          const n = typeof b === "string" ? b : b[0];
          if (typeof n === "string") inner.add(n);
          return out;
        });
        return [x[0], binds, ...x.slice(2).map((y) => walk(y, inner))];
      }
      if ((h === "multiple-value-bind" || h === "lambda") && x.length >= 2) {
        const inner = new Set([...scope, ...sx_bound(x[1])]);
        return x.map((y, i) => (i < 2 ? y : walk(y, h === "multiple-value-bind" && i === 2 ? scope : inner)));
      }
      return x.map((y) => walk(y, scope));
    };
    let out = walk(inner, new Set(args));
    if (frames.length > 1) {
      frames = [];
      heap = 0;
      many = true;
      stays = new Set();
      out = walk(inner, new Set(args));
    }
    if (bad) return skip(def, "a value it returns is not one form");
    if (heap === 0) {
      const why = stays.size > 0 ? [...stays].join("; ") : "no value it returns holds a call of itself: each call's result is bound to a name or tested first";
      return skip(def, why);
    }
    const kept = frames.filter((f) => f.closure).length;
    let loop: Sx;
    let pair = false;
    if (frames.length === 0) {
      // no frame: $k stays nil, and bunwind hands back the value as it is
      const ends = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        const [h, s, g] = x;
        if (h === "cl:progn" && x.length === 3 && typeof s !== "string" && s[0] === "cl:setq" && s[1] === "$r" && typeof g !== "string" && g[1] === ":unwind")
          return ["cl:return", ["bunwind", "$k", s[2]]];
        return x.map(ends);
      };
      loop = ["cl:prog", [["$k", "nil"]], ":loop", ends(out)];
    } else {
      // a pair result, when every hole reads $r apart and ends in a pair being made
      const ftype = def.slice(0, at).match(/^\(declaim \(ftype \(function \(.*\) (\S+|\(values (\S+) &optional\))\) (\S+)\)\)$/m);
      const pairRet = ftype !== null && ftype[3] === name && (ftype[1] === "tuple" || ftype[2] === "tuple");
      const apart = (h: Sx): Sx | null => {
        const into = sx_pair_into(h, false);
        return into && sx_r_apart(into);
      };
      const holes: Sx[] = [];
      if (pairRet && kept === 0) {
        for (const f of frames) {
          const expanded = sx_expand_r(f.hole, inl);
          const h = apart(f.hole) ?? (expanded && apart(expanded));
          if (h === null) break;
          holes.push(h);
        }
      }
      pair = pairRet && kept === 0 && holes.length === frames.length;
      // a value the function ends in, handed to $ra and $rb
      const ret = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        const [h, s, g] = x;
        if (h === "cl:progn" && x.length === 3 && typeof s !== "string" && s[0] === "cl:setq" && s[1] === "$r" && typeof g !== "string" && g[1] === ":unwind")
          return ["cl:progn", sx_pair_into(s[2], true)!, g];
        return x.map(ret);
      };
      if (pair) out = ret(out);
      const step = (f: Frame, i: number): Sx => {
        const fill: Sx = pair ? holes[i] : ["cl:setq", "$r", f.closure ? ["cl:funcall", ["cl:the", "cl:function", "$c"], "$r"] : f.hole];
        const names = f.closure ? ["$c"] : (f.vals as string[]);
        if (names.length === 0) return many ? fill : ["cl:progn", ["cl:pop", "$k"], fill];
        return ["let*", [...names].reverse().map((v) => [v, ["cl:pop", "$k"]]), fill];
      };
      const unwind: Sx = many
        ? ["cl:case", ["cl:pop", "$k"], ...frames.map((f, i) => [i === frames.length - 1 ? "cl:t" : String(i), step(f, i)])]
        : step(frames[0], 0);
      const vars: Sx[] = pair ? [["$k", "nil"], ["$ra", "nil"], ["$rb", "nil"]] : [["$k", "nil"], ["$r", "nil"]];
      const result: Sx = pair ? ["make-tuple", "$ra", "$rb"] : "$r";
      loop = ["cl:prog", vars, ":loop", out, ":unwind", ["cl:when", ["cl:null", "$k"], ["cl:return", result]], unwind, ["cl:go", ":unwind"]];
    }
    const text = `(defun ${name} (${args.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(loop, 2)})\n`;
    FRAMES_REPORT.push([name, heap, sx_count_calls(out, name), kept, pair]);
    report(
      "frames",
      name,
      `applied, calls of itself: ${heap} on the heap (${kept} as closures), ${sx_count_calls(out, name)} on the stack${pair ? ", the pair result carried as two values" : ""}`,
    );
    return def.slice(0, at) + text;
  });
}

// Rewrite only reads of p in expression positions. A string or a quote is
// data, and any other use of p (including shadowing it) rules out the twin.
function peelReader(body: Sx[], p: string): Sx[] | null {
  let head = false;
  let safe = true;
  const readsP = (a: string) => a.toLowerCase() === p;
  const opaque = (x: Sx): Sx => {
    if (sx_has(x, readsP)) safe = false;
    return x;
  };
  const idx = ["the", "fixnum", `${p}_i`];
  const walk = (x: Sx): Sx => {
    if (typeof x === "string" || x.length === 0) return opaque(x);
    const [op, ...args] = x;
    if (typeof op !== "string") return opaque(x);
    const h = op.toLowerCase().replace(/^(?:cl|common-lisp)::?/, "");
    if (h === "quote") return x;
    if (h === "prog") safe = false;
    if (h === "function" || h === "declare" || h === "case" || h === "typecase" || PAIR_BINDERS.has(h)) return opaque(x);
    if (x.length === 2 && x[1] === p) {
      if (op === "bstr-empty-p") return [">=", idx, ["the", "fixnum", `${p}_len`]];
      if (op === "bstr-head") {
        head = true;
        return ["char-code", ["schar", ["the", "bend-str", p], idx]];
      }
    }
    if (h === "cond") return [op, ...args.map((cl) => typeof cl === "string" ? opaque(cl) : cl.map(walk))];
    if (h === "let" || h === "let*") {
      const binds = args[0];
      if (!Array.isArray(binds)) return opaque(x);
      return [op, binds.map((b) => Array.isArray(b) && b.length === 2 && typeof b[0] === "string" ?
        [opaque(b[0]), walk(b[1])] : opaque(b)), ...args.slice(1).map(walk)];
    }
    // These start with a type, a binding list, or a block name, not an expression.
    if (["the", "lambda", "multiple-value-bind", "block", "return-from"].includes(h) && args.length > 0)
      return [op, opaque(args[0]), ...args.slice(1).map(walk)];
    return [opaque(op), ...args.map(walk)];
  };
  const peeled = body.map(walk);
  return safe && head ? peeled : null;
}

export function peelCl(defTexts: string[]): string[] {
  // Pass 1: Identify head-only readers `(defun $f (p0 p1 ...) body)`
  const readers = new Map<string, number>();
  const readerPos = new Map<string, number>();
  const outPass1: string[] = [];

  for (const def of defTexts) {
    outPass1.push(def);
    if (!def.includes("bstr-head")) continue;
    const forms = sx_parse(def, true);
    if (!forms) continue;
    const f = forms.at(-1);
    if (!Array.isArray(f) || f[0] !== "defun" || !forms.slice(0, -1).every((x) => Array.isArray(x) && x[0] === "declaim")) continue;
    const [, fname, params, ...body] = f;
    if (typeof fname !== "string" || !/^\$[a-z0-9_]+$/.test(fname) || !Array.isArray(params) ||
        !params.every((p): p is string => typeof p === "string" && /^[a-z_$][a-z0-9_$-]*$/.test(p))) continue;

    for (let k = 0; k < params.length; k++) {
      const p = params[k];
      const peeledBody = peelReader(body, p);
      if (!peeledBody) continue;

      readers.set(fname, k);
      readerPos.set(fname, outPass1.length);
      const peeledParams = [...params, `${p}_i`, `${p}_len`].join(" ");
      outPass1.push(
        `(declaim (inline ${fname}$peel))\n(defun ${fname}$peel (${peeledParams})\n` +
        peeledBody.map((x) => `  ${sx_show(x, 2)}`).join("\n") + ")\n",
      );
      break;
    }
  }

  // Pass 2: Rewrite tail-call walkers `(defun $g ($0 $1 ...) (cl:prog () :loop ...))`
  const outPass2 = outPass1.map((def, myPos) => {
    // a loop as emitted, or as fwdCl makes one, with its buffer in the prog's variables
    if (!def.includes("(cl:prog ()\n   :loop\n") && !def.includes(FWD_PROG)) return def;
    const m = def.match(/^((?:\(declaim [^\n]+\)\n)*)\(defun (\$[a-z0-9_]+) \(([^)]*)\)\n((?:  \(declare [^\n]+\)\n)*)  \(cl:prog (\(\)|\(\(\$fb ""\) \(\$fp 0\)\)\n   \(declare [^\n]+\))\n   :loop\n([\s\S]*)\)\)\n$/);
    if (!m) return def;
    const [, declPrefix, fname, paramStr, decls, progHead, loopBody] = m;
    // Pass 2 scans raw text. Ignore plain strings for this check only: they
    // cannot look like calls or generated identifiers. Leave any body with
    // ambiguous literal or reader syntax untouched for the structural pass.
    const scanText = loopBody.replace(/"[^"\\()$_]*"/g, "");
    if (/["'`,;|\\]|#(?!x[+-]?[\da-f]+(?=[\s()]|$))|\(\s*(?:[\w-]+::?)?quote(?=[\s()]|$)/i.test(scanText)) return def;
    const params = paramStr.trim().split(/\s+/).filter(Boolean);
    const activeReaders = [...readers].filter(([rf]) => (readerPos.get(rf) ?? Infinity) < myPos);

    for (const v of params) {
      const aliasMatch = loopBody.match(
        new RegExp(`\\((_[a-z0-9_]+) ${v.replace("$", "\\$")}\\)`),
      );
      if (!aliasMatch) continue;
      const P = aliasMatch[1];
      const tailMatch = loopBody.match(
        new RegExp(`\\((_[a-z0-9_]+) \\(bstr-tail ${P}\\)\\)`),
      );
      if (!tailMatch) continue;
      const T = tailMatch[1];

      const emptyForm = `(bstr-empty-p ${P})`;
      const headForm = `(bstr-head ${P})`;
      const tailForm = `(bstr-tail ${P})`;

      // Verify P is only used in alias binding + empty/head/tail, or returned as it is
      const retForm = `(cl:return ${P})`;
      const afterP = loopBody
        .replace(aliasMatch[0], "")
        .split(emptyForm)
        .join("")
        .split(headForm)
        .join("")
        .split(tailForm)
        .join("")
        .split(retForm)
        .join("");
      if (occIdent(afterP, P) !== 0) continue;

      // Verify $v is only used in alias binding and psetq `$v T`
      const vEsc = v.replace("$", "\\$");
      const psetqAssignRe = new RegExp(`${vEsc} ${T}(?=[ )])`, "g");
      const afterV = loopBody.replace(aliasMatch[0], "").replace(psetqAssignRe, "");
      if (occIdent(afterV, v) !== 0) continue;

      // Verify T is only used in psetq `$v T` and reader calls `($r ... T ...)`
      let testT = loopBody.replace(tailMatch[0], "").replace(psetqAssignRe, "");
      for (const [rf, rpos] of activeReaders) {
        testT = replaceCalls(testT, rf, (whole, argStr) => {
          const args = splitSexpArgs(argStr);
          return args[rpos] === T ? "" : whole;
        });
      }
      if (occIdent(testT, T) !== 0) continue;

      // Commit walker peel transformation!
      const vi = `${v}_i`;
      const vlen = `${v}_len`;
      const Pi = `${P}_i`;
      const Ti = `${T}_i`;

      let rewritten = loopBody;
      rewritten = rewritten.replace(aliasMatch[0], `(${Pi} ${vi})`);
      rewritten = rewritten.replace(tailMatch[0], `(${Ti} (the fixnum (1+ ${Pi})))`);
      rewritten = rewritten
        .split(tailForm)
        .join(`(bstr-slice-tail ${v} ${Pi} ${vlen})`)
        .split(emptyForm)
        .join(`(>= ${Pi} ${vlen})`)
        .split(headForm)
        .join(`(char-code (schar ${v} ${Pi}))`)
        .split(retForm)
        .join(`(cl:return (if (>= ${Pi} ${vlen}) "" (make-bstr-slice ${v} ${Pi} ${vlen})))`);

      for (const [rf, rpos] of activeReaders) {
        rewritten = replaceCalls(rewritten, rf, (whole, argStr) => {
          const args = splitSexpArgs(argStr);
          if (args[rpos] !== T) return whole;
          args[rpos] = v;
          return `(${rf}$peel ${args.join(" ")} ${Ti} ${vlen})`;
        });
      }

      rewritten = rewritten.replace(psetqAssignRe, `${vi} ${Ti}`);

      return (
        declPrefix +
        [
          `(defun ${fname} (${params.join(" ")})`,
          ...(decls ? [decls.trimEnd()] : []),
          // a slice is read in place, from its own position to its end: copying
          // it here would cost the rest of the text on every call
          `  (multiple-value-bind (${v} ${vi} ${vlen}) (bstr-span ${v})`,
          `    (declare (ignorable ${v}) (type bend-str ${v}) (type fixnum ${vi} ${vlen}))`,
          `    (cl:prog ${progHead.replace(/\n   /g, "\n     ")}`,
          `     :loop`,
          `${rewritten})))`,
          ``,
        ].join("\n")
      );
    }
    return def;
  });
  // Pass 3: the loops pass 2 left, whose string also goes to calls
  return cursorCl(outPass1, outPass2, readers);
}

// ---- String Cursor Pass (pass 3 of peelCl) ----
// Pass 2 peels a loop whose string is only read at its head and stepped by one. A loop
// whose string also goes to other calls keeps it here as a cursor instead: the string's
// characters (base), the position of its head (index) and the end of its characters,
// the values bstr-span gives. Every use of a string s that is a cursor:
//   - (bstr-empty-p s), (bstr-head s), (bstr-length s): read at the index;
//   - (bstr-tail s), bound to t: t's index is s's plus one;
//   - an argument of a call where the callee takes a cursor (below): the callee's
//     variant that does, `<g>$cur<j>` for the positions j that take one, gets
//     (base index end) there; a reader of pass 1 that takes a cursor gets its $peel variant;
//   - the loop's own string set by its psetq to a cursor of the same string: the
//     index is set;
//   - any other use (stored in a record, put in a list or a rope, captured in a
//     closure or a thunk, passed to a callee that takes no cursor, returned): the
//     slice of base from the index to the end, made there, where the code before
//     the pass held that same slice (the same characters, held through the same base;
//     bstr-store copies it out as it did). A closure's or a thunk's slice is made
//     where the closure is made, and the closure holds it, not the base.
// A callee takes a cursor at parameter j when every use of that parameter, and of the
// names bound to its tails, is one of the first four, or a value it returns: every
// value it can return is then a suffix of that parameter ("" is its suffix at the end),
// and its variant returns the index of that suffix, which a caller binds as the index
// of a name (str.drop: the index after the characters it drops).
// Whether a callee takes a cursor is a greatest fixed point over the defs: a callee
// that passes the string on, to a callee that does not, does not. A call of the def
// itself takes no cursor. A variant is made only for the calls that use it, at most
// CUR_VARIANTS per def; past that a call passes the slice as before. A variant whose
// body cannot be made in cursor form is refused: no call names it, and the fixed point
// is run again without it.
// A loop is peeled when its string parameter's type is bend-string-val (never a
// thunk), it walks it (a bstr-tail or a call that returns a suffix of it), and every
// value its psetq gives it is a cursor of that same string: it then binds the cursor
// with bstr-span on entry, as pass 2 does. A closure never reads the loop's own index
// variable, which the psetq changes: only names bound inside a round.
// The pass reads the defs back as s-expressions; a def whose text holds more than one
// defun, or that it cannot read back, is left as it is.

export const CUR_VARIANTS = 8;

type CurDef = {
  at: number;
  name: string;
  head: string;
  params: string[];
  types: string[] | null;
  ret: Sx | null;
  inline: boolean;
  decls: Sx[];
  body: Sx;
  loop: boolean;
};
// a name that is a cursor: its string's base and end, its index, the parameter it
// comes from (org); conv: the name itself is no longer bound (a let gave its index a
// name instead); mut: the index is the loop's own variable, which its psetq sets
type Cur = { base: string; len: string; idx: Sx; org: string; conv: boolean; mut: boolean };
type CurCtx = { env: Map<string, Cur>; tail: boolean; ret: boolean; lam: boolean; where: string };
type CurRun = {
  def: CurDef;
  K: number[];
  entry: boolean;
  final: boolean;
  suffix: string | null;
  loopK: Set<string>;
  fails: string[];
  mats: string[];
  results: (string | null)[];
  walks: number;
  via: Set<string>;
  broken: boolean;
};

function cursorCl(raw: string[], pass2: string[], readers: Map<string, number>): string[] {
  const defs = new Map<string, CurDef>();
  const unread = new Map<number, string>();
  raw.forEach((text, at) => {
    const d = text.search(/^\(defun /m);
    if (d < 0) return;
    if (text.indexOf("\n(defun ", d + 1) >= 0) return unread.set(at, readBackWhy.several(text));
    if (sx_unreadable(text)) return unread.set(at, readBackWhy.unreadable);
    const head = sx_parse(text.slice(0, d));
    const forms = sx_parse(text.slice(d));
    if (forms.length !== 1 || !head.every((f) => typeof f !== "string" && f[0] === "declaim")) return unread.set(at, readBackWhy.notDeclaim);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string" || !params.every((p) => typeof p === "string" && !p.startsWith("&")))
      return unread.set(at, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return unread.set(at, readBackWhy.body);
    let types: string[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length && ft[1].every((t) => typeof t === "string")) {
          types = ft[1] as string[];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    const body = rest[0];
    const loop = typeof body !== "string" && body[0] === "cl:prog" && body.includes(":loop") && typeof body[1] !== "string";
    defs.set(name, { at, name, head: text.slice(0, d), params: params as string[], types, ret, inline, decls, body, loop });
  });

  const key = (g: string, j: number): string => `${g}#${j}`;
  const STR = "bend-string-val";
  // whether parameter j of g takes a cursor, and whether g then returns a suffix of it
  const ok = new Map<string, boolean>();
  const suf = new Map<string, boolean>();
  for (const d of defs.values()) d.params.forEach((_, j) => {
    const k = key(d.name, j);
    if (d.types?.[j] === STR) suf.set(k, true);
    // A pass-1 reader may lack an ftype. Check its use of the cursor anyway;
    // only a declared string parameter can get a $cur variant.
    if (suf.has(k) || readers.get(d.name) === j) ok.set(k, true);
  });

  // the variants made, by def
  let made = new Map<string, Map<string, number[]>>();
  // the variants whose body could not be made in cursor form: no call takes one, and
  // a caller passes the string to the def itself instead
  const refused = new Set<string>();
  let queue: [CurDef, number[], string][] = [];
  const variantOk = (g: CurDef, name: string, P: number[]): boolean => {
    const m = made.get(g.name) ?? new Map<string, number[]>();
    if (m.has(name)) return true;
    if (m.size >= CUR_VARIANTS) return false;
    m.set(name, P);
    made.set(g.name, m);
    queue.push([g, P, name]);
    return true;
  };
  // the variants a loop asked for, given back when the loop is declined: a variant
  // nothing calls would only take a place under the cap
  const unask = (mark: number): void => {
    for (const [g, , name] of queue.splice(mark)) made.get(g.name)!.delete(name);
  };

  const WRAP = new Set(["bpass", "bforce", "beager"]);
  const SETS = new Set(["setq", "cl:setq", "setf", "cl:setf", "psetf", "cl:psetf", "cl:psetq", "psetq"]);
  const isLambda = (x: Sx): boolean => typeof x !== "string" && (x[0] === "lambda" || x[0] === "cl:lambda") && x.length >= 2;
  const STRUCT = new Set(["let", "let*", "progn", "cl:progn", "if", "cond", "multiple-value-bind"]);
  const describe = (h: string): string => {
    if (defs.has(h)) return `passed to ${reportRef(h)}, which takes no cursor there`;
    if (h === "make-bthunk") return "delayed in a thunk";
    if (h === "cons" || h === "list") return "put in a list";
    if (h === "bstr-con" || h === "bstr-append") return `put in a string by ${h}`;
    if (h.startsWith("make-")) return `stored in a record (${h})`;
    if (h === "funcall") return "passed to a closure";
    return `used by ${h}`;
  };
  const slice = (cur: Cur, idx: Sx): Sx => {
    const at = typeof idx === "string" ? idx : "$cur-i";
    const form: Sx = ["if", [">=", at, cur.len], '""', ["make-bstr-slice", cur.base, at, cur.len]];
    return typeof idx === "string" ? form : ["let", [[at, idx]], form];
  };

  // a parameter of a def by its Bend name, for the report
  const syms = REPORTING ? reportDefSyms() : new Map<string, Name>();
  const pname = (d: CurDef, k: number): string => reportParam(syms, d.name, k, d.params[k]);

  const runDef = (def: CurDef, K: number[], entry: boolean, final: boolean, suffix: string | null): { run: CurRun; body: Sx } => {
    const run: CurRun = { def, K, entry, final, suffix, loopK: new Set(), fails: [], mats: [], results: [], walks: 0, via: new Set(), broken: false };
    const env = new Map<string, Cur>();
    for (const k of K) {
      const p = def.params[k];
      env.set(p, { base: p, len: `${p}_len`, idx: `${p}_i`, org: p, conv: false, mut: def.loop });
      if (def.loop) run.loopK.add(p);
    }

    const hide = (c: CurCtx, names: string[]): CurCtx => {
      if (!names.some((n) => c.env.has(n))) return c;
      const e = new Map(c.env);
      for (const n of names) e.delete(n);
      return { ...c, env: e };
    };
    const at = (c: CurCtx, where?: string): CurCtx => ({ ...c, tail: false, where: where ?? c.where });

    // the callee's positions that take a cursor at this call, and its variant
    type CallPlan = { P: number[]; peel: boolean; name: string; suf: number | null };
    const plan = (x: Sx[], c: CurCtx): CallPlan | null => {
      const g = defs.get(x[0] as string);
      const args = x.slice(1);
      if (!g || g.name === def.name || g.params.length !== args.length) return null;
      const r = readers.get(g.name);
      const cv = args.map((a) => isCv(a, c) !== null);
      if (r !== undefined && cv[r] && ok.get(key(g.name, r)) && cv.filter(Boolean).length === 1)
        return { P: [r], peel: true, name: `${g.name}$peel`, suf: null };
      const P = args.flatMap((_, j) => (cv[j] && g.types?.[j] === STR && ok.get(key(g.name, j)) ? [j] : []));
      if (P.length === 0) return null;
      const name = `${g.name}$cur${P.join("_")}`;
      if (refused.has(name)) return null;
      if (final && !variantOk(g, name, P)) return null;
      const s = P.find((j) => suf.get(key(g.name, j)));
      return { P, peel: false, name, suf: s ?? null };
    };
    const isCv = (e: Sx, c: CurCtx): Cur | null => {
      if (typeof e === "string") return c.env.get(e) ?? null;
      if (e.length === 2 && (WRAP.has(e[0] as string) || e[0] === "bstr-tail")) return isCv(e[1], c);
      if (e.length === 3 && e[0] === "the") return isCv(e[2], c);
      if (typeof e[0] === "string" && defs.has(e[0])) {
        const p = plan(e, c);
        return p && p.suf !== null ? isCv(e[1 + p.suf], c) : null;
      }
      return null;
    };
    const useCur = (cur: Cur, c: CurCtx): void => {
      if (cur.mut && c.lam) run.fails.push("a closure reads the loop's own string, which the loop sets");
    };
    const idxOf = (e: Sx, c: CurCtx): Sx => {
      if (typeof e === "string") {
        const cur = c.env.get(e)!;
        useCur(cur, c);
        return cur.idx;
      }
      if (e.length === 2 && WRAP.has(e[0] as string)) return idxOf(e[1], c);
      if (e.length === 3 && e[0] === "the") return idxOf(e[2], c);
      run.walks++;
      if (e[0] === "bstr-tail") return ["the", "fixnum", ["1+", idxOf(e[1], c)]];
      return call(e, c).form;
    };
    const call = (x: Sx[], c: CurCtx): { form: Sx; suf: Cur | null } => {
      const g = x[0] as string;
      const args = x.slice(1);
      const p = plan(x, c);
      const other = (a: Sx): Sx => W(a, at(c, describe(g)));
      if (!p) return { form: [g, ...args.map(other)], suf: null };
      run.via.add(g);
      if (p.peel) {
        const j = p.P[0];
        const cur = isCv(args[j], c)!;
        const before = args.slice(0, j).map(other);
        const idx = idxOf(args[j], c);
        const after = args.slice(j + 1).map(other);
        // $peel takes the index at the end. A computed index must run before later
        // arguments, but after earlier ones. Bind those arguments as-is, including thunks.
        if (typeof idx !== "string" && after.length) {
          const names = before.map((_, i) => `$cur-arg${i}`);
          const binds = before.map((a, i) => [names[i], a]);
          const form = [p.name, ...names, cur.base, ...after, "$cur-i", cur.len];
          return { form: ["let", [...binds, ["$cur-i", idx]], form], suf: null };
        }
        return { form: [p.name, ...before, cur.base, ...after, idx, cur.len], suf: null };
      }
      const form: Sx[] = [p.name];
      args.forEach((a, i) => {
        if (!p.P.includes(i)) return form.push(other(a));
        const cur = isCv(a, c)!;
        form.push(cur.base, idxOf(a, c), cur.len);
      });
      return { form, suf: p.suf === null ? null : isCv(args[p.suf], c) };
    };
    const decl = (d: Sx[], c: CurCtx): Sx[] | null => {
      const specs = d.slice(1).flatMap((s): Sx[] => {
        if (typeof s === "string") return [s];
        const conv = (n: Sx): boolean => typeof n === "string" && c.env.get(n)?.conv === true;
        if (s[0] === "ignorable" || s[0] === "ignore") return [s.map((n) => (conv(n) ? `${n}_i` : n))];
        const first = s[0] === "type" ? 2 : 1;
        const kept = s.filter((n, i) => i < first || !conv(n));
        return kept.length > first ? [kept] : [];
      });
      return specs.length ? ["declare", ...specs] : null;
    };
    const body = (xs: Sx[], c: CurCtx): Sx[] =>
      xs.flatMap((y, i): Sx[] => {
        if (typeof y !== "string" && y[0] === "declare") {
          const d = decl(y, c);
          return d ? [d] : [];
        }
        return [W(y, i === xs.length - 1 ? c : at(c))];
      });
    // a value the function returns: "" is the suffix of any string at its end ("*")
    const result = (x: Sx, c: CurCtx): Sx => {
      const cur = isCv(x, c);
      const none = !cur && x === '""';
      run.results.push(cur ? cur.org : none ? "*" : null);
      if (!entry && !final && (cur || none)) return x;
      if (!entry && suffix !== null && (none || cur?.org === suffix)) return none ? env.get(suffix)!.len : idxOf(x, c);
      if (!entry && final && suffix !== null) run.broken = true;
      if (cur) {
        const idx = idxOf(x, c);
        run.mats.push("returned");
        return slice(cur, idx);
      }
      return W(x, at(c));
    };

    const W = (x: Sx, c: CurCtx): Sx => {
      if (typeof x === "string") {
        const cur = c.env.get(x);
        if (c.tail) return result(x, c);
        if (!cur) return x;
        useCur(cur, c);
        run.mats.push(c.where);
        return slice(cur, cur.idx);
      }
      if (x.length === 0) return x;
      const h = x[0];
      if (typeof h !== "string") return x.map((y) => W(y, at(c)));
      if (h === "quote") return x;
      if (h === "function") {
        if (sx_has(x, (a) => c.env.has(a))) run.fails.push("it is used inside a function form, which the pass does not follow");
        return x;
      }
      if (h === "declare") return decl(x, c) ?? ["declare"];
      if (c.tail && !STRUCT.has(h)) return result(x, c);
      if (PAIR_BINDERS.has(h)) {
        if (sx_has(x, (a) => c.env.has(a))) run.fails.push(`it is used inside a ${h} form, which the pass does not follow`);
        return x;
      }
      if (h === "cl:return" && x.length === 2) return ["cl:return", W(x[1], { ...c, tail: c.ret })];
      if (h === "let" || h === "let*") {
        if (x.length < 2 || typeof x[1] === "string") return x.map((y) => W(y, at(c)));
        const inner: CurCtx = { ...c, env: new Map(c.env) };
        const binds = x[1].map((b): Sx => {
          if (typeof b === "string") {
            inner.env.delete(b);
            return b;
          }
          const name = b[0] as string;
          const vc = at(h === "let*" ? { ...inner, env: new Map(inner.env) } : c, "bound to a name");
          const cur = b.length === 2 ? isCv(b[1], vc) : null;
          if (cur && !(cur.mut && c.lam)) {
            const idx = idxOf(b[1], vc);
            inner.env.set(name, { base: cur.base, len: cur.len, idx: `${name}_i`, org: cur.org, conv: true, mut: false });
            return [`${name}_i`, idx];
          }
          inner.env.delete(name);
          return [b[0], ...b.slice(1).map((y) => W(y, vc))];
        });
        return [h, binds, ...body(x.slice(2), inner)];
      }
      if (h === "progn" || h === "cl:progn") return [h, ...body(x.slice(1), c)];
      if (h === "if" && x.length >= 3) return [h, W(x[1], at(c)), ...x.slice(2).map((y) => W(y, c))];
      if (h === "cond")
        return [
          h,
          ...x.slice(1).map((cl) => {
            if (typeof cl === "string" || cl.length === 0) return cl;
            if (cl.length === 1) return [W(cl[0], c)];
            return [W(cl[0], at(c)), ...body(cl.slice(1), c)];
          }),
        ];
      if (h === "multiple-value-bind" && x.length >= 3) return [h, x[1], W(x[2], at(c)), ...body(x.slice(3), hide(c, sx_bound(x[1])))];
      if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string") {
        const binds = x[1].map((b) => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => W(y, at(c)))]));
        const ci = { ...hide(c, sx_bound(x[1])), tail: false, ret: false };
        return [h, binds, ...body(x.slice(2), ci)];
      }
      if (isLambda(x)) return closure(x as Sx[], c, "captured in a closure", (f) => f);
      if (h === "make-bthunk" && x.length === 2 && isLambda(x[1])) return closure(x[1] as Sx[], c, "delayed in a thunk", (f) => [h, f]);
      if (SETS.has(h) && x.slice(1).some((a, i) => i % 2 === 0 && typeof a === "string" && c.env.has(a) && !(h.endsWith("psetq") && run.loopK.has(a))))
        run.fails.push(`it sets a name of the string by ${h}, which the pass does not follow`);
      if (h === "cl:psetq" || h === "psetq") {
        const out: Sx[] = [h];
        for (let i = 1; i < x.length; i += 2) {
          const t = x[i] as string;
          const v = x[i + 1] ?? "nil";
          if (!run.loopK.has(t)) {
            out.push(t, W(v, at(c, "kept in a loop variable")));
            continue;
          }
          const cur = isCv(v, c);
          if (!cur || cur.org !== t) {
            run.fails.push(`the loop sets ${pname(def, def.params.indexOf(t))} to ${cur ? "a part of another string" : "a string it did not read from it"}`);
            out.push(t, W(v, at(c)));
            continue;
          }
          out.push(`${t}_i`, idxOf(v, c));
        }
        return out;
      }
      if (x.length === 2 && (h === "bstr-empty-p" || h === "bstr-head" || h === "bstr-length")) {
        const cur = isCv(x[1], c);
        if (cur) {
          const i = idxOf(x[1], c);
          if (h === "bstr-empty-p") return [">=", i, cur.len];
          if (h === "bstr-head") return ["char-code", ["schar", cur.base, i]];
          return ["the", "fixnum", ["max", "0", ["-", cur.len, i]]];
        }
      }
      if (h === "bstr-tail" && x.length === 2) {
        const cur = isCv(x[1], c);
        if (cur) {
          run.mats.push(c.where);
          return slice(cur, idxOf(x, c));
        }
      }
      if (defs.has(h)) {
        const r = call(x, c);
        if (!r.suf) return r.form;
        run.mats.push(c.where);
        return slice(r.suf, r.form);
      }
      const where = WRAP.has(h) || h === "the" || h === "bstr-store" ? c.where : describe(h);
      return [h, ...x.slice(1).map((y) => W(y, at(c, where)))];
    };

    // A closure, or a thunk, outlives the round that makes it: each string it captures
    // is the slice made where it is made, as before the pass, never the cursor, whose
    // base the closure would keep alive (a slice at the end is "", which keeps nothing).
    // Its body is not run; inside it, the names are strings.
    const closure = (lam: Sx[], c: CurCtx, where: string, wrap: (f: Sx) => Sx): Sx => {
      const inner = hide(c, sx_bound(lam[1]));
      const caught = [...inner.env.keys()].filter((n) => lam.slice(2).some((y) => sx_has(y, (a) => a === n)));
      const binds: Sx[] = [];
      for (const n of caught) {
        const cur = inner.env.get(n)!;
        // the loop's own string: the closure would read the variable its psetq sets
        if (cur.mut) {
          run.fails.push("a closure reads the loop's own string, which the loop sets");
          continue;
        }
        run.mats.push(where);
        binds.push([n, slice(cur, cur.idx)]);
      }
      const ci: CurCtx = { ...hide(inner, caught), tail: false, ret: false, lam: true, where };
      const form = wrap([lam[0], lam[1], ...body(lam.slice(2), ci)]);
      return binds.length ? ["let", binds, ["declare", ["ignorable", ...binds.map((b) => (b as Sx[])[0])]], form] : form;
    };

    const top: CurCtx = { env, tail: !def.loop, ret: false, lam: false, where: "returned" };
    let out: Sx;
    if (def.loop) {
      const prog = def.body as Sx[];
      const binds = (prog[1] as Sx[]).map((b) => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => W(y, at(top)))]));
      out = [prog[0], binds, ...body(prog.slice(2), { ...hide(top, sx_bound(prog[1])), tail: false, ret: true })];
    } else out = W(def.body, top);
    return { run, body: out };
  };

  // the greatest fixed point: a parameter takes a cursor until a use shows it cannot.
  // Each round that changes something sets a key of ok or suf from true to false, and
  // none is set back, so it ends after at most as many rounds as there are keys.
  const settle = (): void => {
    for (;;) {
      let changed = false;
      for (const d of defs.values()) {
        d.params.forEach((_, j) => {
          const k = key(d.name, j);
          if (!ok.get(k)) return;
          const { run } = runDef(d, [j], false, false, null);
          const cvs = run.results.filter((o) => o !== null && o !== "*").length;
          const s = cvs > 0 && run.results.every((o) => o !== null);
          const o = run.fails.length === 0 && run.mats.length === 0 && (s || cvs === 0);
          if (!o) {
            ok.set(k, false);
            suf.set(k, false);
            changed = true;
          } else if (suf.get(k) && !s) {
            suf.set(k, false);
            changed = true;
          }
        });
      }
      if (!changed) break;
    }
  };
  settle();
  // for the report: suf before the cap took any key out of it
  const uncapped = new Map(suf);
  let capped = false;

  // the loops: each string parameter it walks; why each one that walks a string is not peeled
  const why = new Map<number, string>();
  type Peeled = { d: CurDef; K: number[]; text: string; run: CurRun };
  for (;;) {
    made = new Map();
    queue = [];
    const peeled = new Map<number, Peeled>();
    why.clear();
    raw.forEach((text, at) => {
      if (pass2[at] !== text || !text.includes("(cl:go :loop)")) return;
      // a loop that steps by bstr-tail is reported even where the pass cannot read it; one
      // that steps only through a callee that returns a suffix is found by runDef below
      const tails = text.includes("(bstr-tail ");
      const d = [...defs.values()].find((x) => x.at === at);
      if (!d) return void (tails && why.set(at, unread.get(at) ?? "its Lisp is not one defun the pass reads"));
      if (!d.loop) return void (tails && why.set(at, "it is not a loop of its own (it is part of a loop that runs several defs)"));
      const strs = d.params.flatMap((_, k) => (d.types?.[k] === STR ? [k] : []));
      const K: number[] = [];
      let first = "";
      for (const k of strs) {
        const { run } = runDef(d, [k], true, false, null);
        if (run.walks > 0 && run.fails.length) first ||= `parameter ${pname(d, k)}: ${run.fails[0]}`;
        else if (run.walks > 0) K.push(k);
      }
      // the string it steps through is read from a record, or is a parameter that may hold a thunk
      if (K.length === 0 && REPORTING && capped && first) {
        // whether the loop steps through a callee whose suffix the cap took away
        const now = new Map(suf);
        uncapped.forEach((v, k) => suf.set(k, v));
        const walked = strs.some((k) => {
          const { run } = runDef(d, [k], true, false, null);
          return run.walks > 0 && run.fails.length === 0;
        });
        now.forEach((v, k) => suf.set(k, v));
        if (walked) first = `a callee it steps through gives back a suffix of its string only through a variant past the cap of ${CUR_VARIANTS} cursor variants per def, so it gives back a string; ${first}`;
      }
      if (K.length === 0) return void ((tails || first) && why.set(at, first || "the string it steps through is not a parameter of its loop that never holds a thunk"));
      const mark = queue.length;
      const { run, body } = runDef(d, K, true, true, null);
      if (run.fails.length) {
        unask(mark);
        return void why.set(at, run.fails[0]);
      }
      let wrapped: Sx = body;
      for (const k of [...K].reverse()) {
        const p = d.params[k];
        wrapped = ["multiple-value-bind", [p, `${p}_i`, `${p}_len`], ["bstr-span", p], ["declare", ["ignorable", p], ["type", "bend-str", p], ["type", "fixnum", `${p}_i`, `${p}_len`]], wrapped];
      }
      const out = `${d.head}(defun ${d.name} (${d.params.join(" ")})\n` + d.decls.map((x) => `  ${sx_flat(x)}\n`).join("") + `  ${sx_show(wrapped, 2)})\n`;
      peeled.set(at, { d, K, text: out, run });
    });
    // the variants the peeled loops call, and those the variants call
    const variants = new Map<number, string[]>();
    let broken: string | null = null;
    let failed: string | null = null;
    while (queue.length > 0) {
      const [g, P, name] = queue.shift()!;
      const s = P.find((j) => suf.get(key(g.name, j)));
      const { run, body } = runDef(g, P, false, true, s === undefined ? null : g.params[s]);
      if (run.broken) {
        broken = key(g.name, s!);
        break;
      }
      // a use its body could not keep in cursor form (its loop's psetq given a string
      // the cap kept from being a cursor, a closure that reads the loop's own string, a
      // form the pass does not follow): the body would be wrong, so there is no variant
      if (run.fails.length) {
        failed = name;
        break;
      }
      const types = g.types!.flatMap((t, j) => (P.includes(j) ? ["bend-str", "fixnum", "fixnum"] : [t]));
      const params = g.params.flatMap((p, j) => (P.includes(j) ? [p, `${p}_i`, `${p}_len`] : [p]));
      const ret = s === undefined ? sx_flat(g.ret!) : "(values fixnum &optional)";
      const text =
        `(declaim (ftype (function (${types.join(" ")}) ${ret}) ${name}))\n` +
        (g.inline ? `(declaim (inline ${name}))\n` : "") +
        `(defun ${name} (${params.join(" ")})\n` +
        g.decls.map((x) => `  ${sx_flat(x)}\n`).join("") +
        `  (declare (ignorable ${P.flatMap((j) => [g.params[j], `${g.params[j]}_i`, `${g.params[j]}_len`]).join(" ")}))\n` +
        `  ${sx_show(body, 2)})\n`;
      variants.set(g.at, [...(variants.get(g.at) ?? []), text]);
    }
    if (broken !== null) {
      // the cap refused a variant this variant's suffix came through: it returns a
      // string, not an index, and so does every callee that returned its suffix in
      // turn; a loop that stepped through one of them keeps its string. Each try sets
      // a key of suf from true to false, so the tries end.
      suf.set(broken, false);
      capped = true;
      settle();
      continue;
    }
    if (failed !== null) {
      // the calls that asked for it pass their string to the def itself, and the fixed
      // point is run again with it gone: a callee that passed its cursor on to it takes
      // none. Each try refuses one more variant, and none comes back, so the tries end.
      refused.add(failed);
      settle();
      continue;
    }
    if (REPORTING) {
      raw.forEach((text, at) => {
        const d = [...defs.values()].find((x) => x.at === at);
        const fn = d?.name ?? text.match(/^\(defun (\S+)/m)?.[1];
        if (!fn) return;
        if (pass2[at] !== text) return report("peel", fn, "applied, its string read in place");
        const p = peeled.get(at);
        if (p) {
          const via = [...p.run.via].map((g) => reportRef(g));
          const mats = [...new Set(p.run.mats)];
          return report(
            "peel",
            fn,
            `applied, string ${p.K.map((k) => pname(p.d, k)).join(", ")} carried as a cursor${via.length ? ` through ${via.join(", ")}` : ""}${mats.length ? `; a slice made where it is ${mats.join("; ")}` : ""}`,
          );
        }
        const w = why.get(at);
        if (w !== undefined) report("peel", fn, `declined: ${w}`);
      });
    }
    return pass2.flatMap((text, at) => [peeled.get(at)?.text ?? text, ...(variants.get(at) ?? [])]);
  }
}

// ---- Pair Values Pass ----
// A Bend pair is a `tuple` struct: one allocation each time a function returns
// one, though most callers take it apart at once. Array.get returns its array
// with the element, so every read of an array allocated one. This pass keeps
// such a pair in two values instead:
//
//   - A function declared to return a tuple gets a twin, `<f>$mv`, that returns
//     the two components as multiple values. Its tails become: (make-tuple a b)
//     -> (values a b); a call to another such function -> that function's twin;
//     array-get, array-swap, their typed -as forms, nat-divmod -> their code,
//     ending in values; anything else -> the pair, read apart. A caller that
//     binds the pair in a let* and reads it only through tuple-fst and
//     tuple-snd binds the twin's two values with multiple-value-bind. A twin
//     declares each component it takes or returns with the type of that
//     component in the pair's Bend type.
//   - A function whose pair parameter is only read apart gets a twin, `<f>$s<i>`,
//     that takes the two components in that parameter's place. "Read apart": the
//     parameter, and every name bound to it (a loop's per-iteration alias, a
//     (bforce p) of a lazy one), is read through tuple-fst and tuple-snd, handed
//     back to the parameter by the loop's psetq, or returned whole. A call whose
//     argument there is a pair being made (make-tuple, or a call that returns a
//     pair) calls the split twin; arguments before the one taken apart that are
//     not a variable or a constant are bound first, so they run in the order they
//     did.
//   - A loop whose lazy pair parameter is set by its psetq to a pair being made
//     goes on, from that iteration, in the twin that takes it apart: the psetq
//     and go become a return of a call to the twin. The first iteration may hold
//     a thunk there, so it stays in the loop that forces it as it did; the twin
//     only ever receives a pair already made, where bforce was the identity.
//
//   - A component that is itself a pair (A & B & C is (A, (B, C))) is taken
//     apart too, to any depth, by the same rules at that depth. A parameter's
//     component: where the body taken apart above it reads it only apart, the
//     parameter's Bend type has a pair there, and every value the psetq gives
//     the parameter has a pair there by what it is (a pair made there, or a call
//     whose Bend return type has one; a mutual loop's arms share the slot). A
//     call takes an argument apart as deep as the twin allows and every end of
//     the argument makes it (prodSh). A $mv twin returns as deep as its caller
//     wants and some tail makes, within its Bend return type (retSh); a tail
//     made less deep is read apart there. A let* binding read only apart binds
//     the leaves its rest reads only apart. A shape (PairSh) says how deep: the
//     leaves of v are v$f, v$s$f, v$s$s, ...; a twin's name gives, past one
//     level, the paths of the deepest components taken apart (`$s1s`,
//     `$mvss`, `$s0fxs`), so one-level twins keep their names. The ftype gives
//     each leaf the type of that component of the pair's Bend type.
//
// Twins combine (`<f>$s1_3$mv`) and are made only for the calls that use them,
// at most PAIR_VARIANTS per function; the original function stays for every
// other caller: the public wrappers, #'f, a pair kept or passed on whole.
// Nothing is evaluated sooner than it was: an argument taken apart is a call or
// make-tuple that ran at that point anyway, and a component read apart is a
// field of a pair made before it, never a thunk.
//
// A record is taken apart as a pair is: a value of an `is Data` type with one
// constructor, emitted as a struct (recordKind). Its maker and its readers stand
// where make-tuple, tuple-fst and tuple-snd do above; it has one leaf per field,
// named by the slot (v$hi, v$lo); and a twin's name gives a field on a path as
// r and its index (`$mvr0`). A Data record is never written into, so its fields
// in values are the record, and its fields are values made before it, never
// thunks: a constructor's argument forces a lazy parameter. An `is Type` record
// stays whole, for the Cell Reuse Pass to fill in place. Each product's kind
// (ProdKind) comes from the Bend type of the parameter or the result
// (PAIR_PARTS); a parameter with none is taken for a pair.
//
// Code takes a pair apart where it gets it and hands a record on, so a record
// parameter may also stand whole where its twin makes no record the caller did
// not make (wholeOk): as an argument that a def of this file takes apart, where
// the call hands on the leaves, and as a field of a product made where that
// product is taken apart, which is such an argument or an end of the body. A
// parameter passed on is then taken apart when the parameter it is passed to
// is: every parameter starts as taken apart, and one whose use fails leaves,
// until none does. A value twin returns a record field of its result as that
// field's leaves, and a let* of a record being made may put it whole into the
// product its body ends in (readsApartEnd). A pair used whole stays a tuple.

export let PAIRS_REPORT: string[] = [];
// The most twins one function gets.
const PAIR_VARIANTS = 8;

// A shape: how far a product (a pair or a record) is taken apart. null: one value,
// a leaf; else the product's kind and the shape of each component. The leaves of
// a pair v whose second component is taken apart too are v$f, v$s$f and v$s$s; a
// record's leaves have its slots' names, v$hi and v$lo.
type PairSh = null | { k: ProdKind; s: PairSh[] };
function sh_flat(k: ProdKind): { k: ProdKind; s: PairSh[] } {
  return { k, s: k.acc.map(() => null) };
}
const PAIR_FLAT = sh_flat(TUPLE);
function sh_eq(a: PairSh, b: PairSh): boolean {
  return a === b || (a !== null && b !== null && a.k === b.k && a.s.every((x, i) => sh_eq(x, b.s[i])));
}
function sh_meet(a: PairSh, b: PairSh): PairSh {
  return a === null || b === null || a.k !== b.k ? null : { k: a.k, s: a.s.map((x, i) => sh_meet(x, b.s[i])) };
}
function sh_join(a: PairSh, b: PairSh): PairSh {
  return a === null ? b : b === null || a.k !== b.k ? a : { k: a.k, s: a.s.map((x, i) => sh_join(x, b.s[i])) };
}
// sh, deeper than one level only where ps, a product type's components, has a product of that kind
function sh_bound(sh: PairSh, ps: PairParts): PairSh {
  if (sh === null) return null;
  return {
    k: sh.k,
    s: sh.s.map((x, i) => {
      const sub = ps?.k === sh.k ? ps.parts[i].sub : null;
      return x && sub?.k === x.k ? sh_bound(x, sub) : null;
    }),
  };
}
// A twin's name piece for a shape: "" for one level; else the paths (a pair's
// components are f and s, a record's r0, r1, ...) of the deepest components taken
// apart, joined by x: a pair whose second component is taken apart -> "s".
function sh_code(sh: PairSh): string {
  const out: string[] = [];
  const walk = (s: PairSh, path: string): void => {
    if (s === null) return;
    if (path && s.s.every((x) => x === null)) out.push(path);
    s.s.forEach((x, i) => walk(x, path + s.k.code[i]));
  };
  walk(sh, "");
  return out.join("x");
}
// A shape as one atom, for a marker; sh_dec gives back the shape of an atom sh_enc made.
const SH_ENC = new Map<string, PairSh>();
function sh_enc(sh: PairSh): string {
  if (sh === null) return "l";
  const out = `p${sh.k.type}(${sh.s.map(sh_enc).join("")})`;
  SH_ENC.set(out, sh);
  return out;
}
function sh_dec(s: string): PairSh {
  const t = s.trim();
  return t === "l" ? null : SH_ENC.get(t)!;
}
function sh_leaves(sh: PairSh, name: string): string[] {
  return sh === null ? [name] : sh.s.flatMap((x, i) => sh_leaves(x, `${name}$${sh.k.leaf[i]}`));
}
// Leaves at hand, as a tree: a form for one value, or a product of trees.
type PairLeaves = { leaf: Sx } | { k: ProdKind; parts: PairLeaves[] };
function sh_names(name: string, sh: PairSh): PairLeaves {
  return sh === null ? { leaf: name } : { k: sh.k, parts: sh.s.map((x, i) => sh_names(`${name}$${sh.k.leaf[i]}`, x)) };
}
function sh_rebuild(t: PairLeaves): Sx {
  return "leaf" in t ? t.leaf : [t.k.make, ...t.parts.map(sh_rebuild)];
}
// The leaves of shape want read from the value of e, a variable.
function sh_reads(e: Sx, want: PairSh): Sx[] {
  return want === null ? [e] : want.s.flatMap((x, i) => sh_reads([want.k.acc[i], e], x));
}
// The leaves of shape want from the leaves t: a leaf read apart, or a product made
// of leaves where want keeps it whole.
function sh_adapt(t: PairLeaves, want: PairSh): Sx[] {
  if (want === null) return [sh_rebuild(t)];
  if ("leaf" in t) return sh_reads(t.leaf, want);
  return t.parts.flatMap((x, i) => sh_adapt(x, want.s[i]));
}
// (PAIR_TAKEN v shape leaf...): a whole use of v, taken apart into its leaves.
// The head is no symbol the reader makes, so it never reaches the output.
const PAIR_TAKEN = " taken";
function pairMarker(v: string, sh: PairSh): Sx {
  return [PAIR_TAKEN, v, ` ${sh_enc(sh)}`, ...sh_leaves(sh, v)];
}

type PairFn = {
  name: string;
  params: string[];
  decls: Sx[];
  body: Sx;
  types: Sx[] | null;
  ret: Sx | null;
  inline: boolean;
  split: Set<number>;
  lazy: Set<number>;
  loop: boolean;
  // a string parameter the loop keeps as a cursor (bstr-span on entry), with the
  // variable its psetq sets in the parameter's place: the index
  spans: Map<string, string>;
  pairRet: boolean;
  // the kind of each parameter, were it a product, and of the result
  kinds: ProdKind[];
  retK: ProdKind;
  at: number;
  // per split parameter, the shape its twins take it apart to at most
  shapes: PairSh[];
};

// The runtime's functions that return a pair, as code that ends in values.
const PAIR_RUNTIME: Record<string, (a: Sx[]) => Sx> = {
  "array-get": ([a, i]) => [
    "let",
    [["$ga", a], ["$gi", i]],
    ["values", "$ga", ["aref", "$ga", ["logand", "$gi", ["1-", ["length", "$ga"]]]]],
  ],
  "array-swap": ([a, i, v]) => [
    "let*",
    [["$ga", a], ["$gi", i], ["$gv", v], ["$gx", ["logand", "$gi", ["1-", ["length", "$ga"]]]], ["$go", ["aref", "$ga", "$gx"]]],
    ["setf", ["aref", "$ga", "$gx"], "$gv"],
    ["values", "$ga", "$go"],
  ],
  "array-get-as": ([ty, a, i]) => [
    "let",
    [["$ga", a], ["$gi", i]],
    ["values", "$ga", ["the", ty, ["aref", "$ga", ["logand", "$gi", ["1-", ["length", "$ga"]]]]]],
  ],
  "array-swap-as": ([ty, a, i, v]) => [
    "let*",
    [["$ga", a], ["$gi", i], ["$gv", v], ["$gx", ["logand", "$gi", ["1-", ["length", "$ga"]]]], ["$go", ["the", ty, ["aref", "$ga", "$gx"]]]],
    ["setf", ["aref", "$ga", "$gx"], "$gv"],
    ["values", "$ga", "$go"],
  ],
  "nat-divmod": ([a, b]) => [
    "let",
    [["$ga", a], ["$gb", b]],
    ["declare", ["type", "integer", "$ga", "$gb"]],
    ["if", ["=", "$gb", "0"], ["values", "0", "$ga"], ["truncate", "$ga", "$gb"]],
  ],
};
const PAIR_RUNTIME_ARITY: Record<string, number> = { "array-get": 2, "array-swap": 3, "nat-divmod": 2, "array-get-as": 3, "array-swap-as": 4 };

// Forms that hold a block of their own, or code run later: a cl:return in one
// does not return from the loop around it.
const PAIR_NEST = new Set(["cl:prog", "prog", "cl:lambda", "lambda", "block", "cl:block", "dolist", "dotimes", "loop", "cl:loop", "make-bthunk", "quote", "function"]);

// Which component of v, a product of kind k, x reads: its index, or -1.
function sx_read_of(x: Sx, v: string, k: ProdKind): number {
  return typeof x !== "string" && x.length === 2 && x[1] === v && typeof x[0] === "string" ? k.acc.indexOf(x[0]) : -1;
}

// x with every (beager y) replaced by y: beager is the identity.
function sx_drop_eager(x: Sx): Sx {
  if (typeof x === "string") return x;
  if (x.length === 2 && x[0] === "beager") return sx_drop_eager(x[1]);
  if (x[0] === "quote") return x;
  return x.map(sx_drop_eager);
}

// The variable a (bforce v) or (bpass v) passes on, or x itself.
function sx_unwrap(x: Sx): Sx {
  return typeof x !== "string" && x.length === 2 && (x[0] === "bforce" || x[0] === "bpass") && typeof x[1] === "string" ? x[1] : x;
}

// Forms that bind names the analyses here do not follow: one that meets such a
// form holding a name it tracks gives up rather than read the name in the wrong scope.
const PAIR_BINDERS = new Set([
  "flet", "labels", "macrolet", "symbol-macrolet", "dolist", "dotimes", "do", "do*", "loop", "cl:loop",
  "destructuring-bind", "prog*", "handler-case", "handler-bind", "with-output-to-string",
]);

// The names a binding list or lambda list binds.
function sx_bound(list: Sx): string[] {
  if (typeof list === "string") return [];
  return list.flatMap((b) => (typeof b === "string" ? [b] : typeof b[0] === "string" ? [b[0]] : []));
}

// How parameter p is used: null unless it is only read apart (see the pass's
// comment); "lazy" when it is read through bforce. strictPair: an expression that
// evaluates to a pair, never a thunk.
//
// Names are followed lexically: an alias of p, or a name bound to a pair, is
// known only inside the form that binds it, and a binding of the same name
// inside it hides it; sibling arms do not see each other's. Every value the
// loop's psetq gives p, in every arm, is p unchanged (an alias) or a pair already
// made, or p is not split: arms of a mutual loop share p's slot, and another
// arm's function may hold something else there.
type PairEnv = { aliases: Set<string>; pairVars: Set<string> };
type PairPassOn = { ends: boolean; whole: (x: Sx[], j: number, here: boolean) => boolean; apart: (x: Sx[], j: number, here: boolean) => boolean };
//
// deep, when given, must hold too of every value the psetq gives p that is not p
// unchanged. A marker of a name taken apart above (PAIR_TAKEN) stands where that
// name's whole use was allowed, so it is allowed here. passOn, when given, says
// where p may stand whole (see wholeOk in pairCl): whole, as argument j of the
// form x; apart, that argument j of x is a product made there and taken apart
// there. here: x itself is such an argument, or, with ends, a value the
// function returns.
function pairParamUse(
  body: Sx,
  decls: Sx[],
  p: string,
  k: ProdKind,
  pairRet: boolean,
  strictPair: (e: Sx) => boolean,
  deep?: (v: Sx) => boolean,
  why?: { why?: string },
  passOn?: PairPassOn,
): "strict" | "lazy" | null {
  let lazy = false;
  // for the report: the heads of the forms around the one walked, and the first check
  // that failed, in words; reportRef marks a Lisp name the report gives its Bend name
  const where: string[] = [];
  const no = (w: string): false => {
    if (why) why.why ??= w;
    return false;
  };
  const whole = (): false => no(`it is used whole, ${pairUseAt(where.at(-1))}`);
  const declOk = (d: Sx[], env: PairEnv): boolean =>
    d.slice(1).every((s) => typeof s === "string" || !sx_has(s, (a) => env.aliases.has(a)) || s[0] === "ignorable" || s[0] === "ignore") ||
    no("the Lisp declares its type in the body");
  const top: PairEnv = { aliases: new Set([p]), pairVars: new Set() };
  if (!decls.every((d) => declOk(d as Sx[], top))) return null;
  const copy = (env: PairEnv): PairEnv => ({ aliases: new Set(env.aliases), pairVars: new Set(env.pairVars) });
  const hide = (env: PairEnv, names: string[]): PairEnv => {
    if (!names.some((n) => env.aliases.has(n) || env.pairVars.has(n))) return env;
    const out = copy(env);
    for (const n of names) {
      out.aliases.delete(n);
      out.pairVars.delete(n);
    }
    return out;
  };
  // tail: x is a value the function returns; ret: a cl:return here returns from the
  // function; at: x is an argument taken apart where it is made (passOn.apart)
  const walk = (x: Sx, tail: boolean, ret: boolean, env: PairEnv, at = false): boolean => {
    const isAlias = (y: Sx): boolean => typeof y === "string" && env.aliases.has(y);
    if (typeof x === "string") return !env.aliases.has(x) || (tail && pairRet) || whole();
    if (x.length === 0) return true;
    const h = x[0];
    if (h === PAIR_TAKEN) return true;
    if (x.length === 2 && typeof h === "string" && k.acc.includes(h) && isAlias(x[1])) return true;
    if (x.length === 2 && (h === "bforce" || h === "bpass") && isAlias(x[1])) {
      if (h === "bforce") lazy = true;
      return (tail && pairRet) || whole();
    }
    const all = (ys: Sx[], r: boolean, e: PairEnv = env): boolean => ys.every((y) => walk(y, false, r, e));
    const body = (ys: Sx[], e: PairEnv): boolean =>
      ys.slice(0, -1).every((y) => walk(y, false, ret, e)) && (ys.length === 0 || walk(ys.at(-1)!, tail, ret, e, at));
    if (typeof h !== "string") return all(x, ret);
    if (h === "quote" || h === "function") return true;
    if (h === "declare") return declOk(x, env);
    if (PAIR_BINDERS.has(h)) return !sx_has(x, (a) => env.aliases.has(a)) || no(`it is used inside a ${h} form, which the pass does not follow`);
    if (h === "cl:return" && x.length === 2) return walk(x[1], ret, ret, env);
    if (h === "cl:prog" && x.length >= 2 && typeof x[1] !== "string")
      return x[1].every((b) => typeof b === "string" || all(b.slice(1), false)) && all(x.slice(2), tail, hide(env, sx_bound(x[1])));
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2 && typeof x[1] !== "string")
      return all(x.slice(2), false, hide(env, sx_bound(x[1])));
    if (h === "prog" && x.length >= 2 && typeof x[1] !== "string")
      return x[1].every((b) => typeof b === "string" || all(b.slice(1), false)) && all(x.slice(2), false, hide(env, sx_bound(x[1])));
    if (PAIR_NEST.has(h)) {
      where.push(h);
      const ok = all(x.slice(1), false);
      where.pop();
      return ok;
    }
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
      // inner: the scope of the body. A let* binding's value is read in the scope
      // so far, a let binding's in the scope outside.
      const inner = copy(env);
      for (const b of x[1]) {
        const at = h === "let*" ? copy(inner) : env;
        const name = typeof b === "string" ? b : b[0];
        if (typeof name !== "string") return no("a let binds a name the pass does not read");
        inner.aliases.delete(name);
        inner.pairVars.delete(name);
        if (typeof b === "string") continue;
        const u = sx_unwrap(b[1] ?? "nil");
        if (b.length === 2 && typeof u === "string" && at.aliases.has(u)) {
          inner.aliases.add(name);
          if ((b[1] as Sx[])[0] === "bforce") lazy = true;
          continue;
        }
        if (b.length === 2 && strictPair(b[1])) inner.pairVars.add(name);
        if (!all(b.slice(1), ret, at)) return false;
      }
      return body(x.slice(2), inner);
    }
    if (h === "progn" || h === "cl:progn") return body(x.slice(1), env);
    if (h === "if" && x.length >= 3) return walk(x[1], false, ret, env) && x.slice(2).every((y) => walk(y, tail, ret, env, at));
    if (h === "cond")
      return x
        .slice(1)
        .every((c) => typeof c === "string" || (c.length === 1 ? walk(c[0], false, ret, env) : walk(c[0], false, ret, env) && body(c.slice(1), env)));
    if (h === "multiple-value-bind" && x.length >= 3) return walk(x[2], false, ret, env) && body(x.slice(3), hide(env, sx_bound(x[1])));
    if (h === "the" && x.length === 3) return walk(x[2], tail, ret, env, at);
    if (h === "cl:psetq") {
      for (let i = 1; i < x.length; i += 2) {
        const v = x[i + 1] ?? "nil";
        if (x[i] === p) {
          const u = sx_unwrap(v);
          if (isAlias(u)) continue;
          if (!strictPair(v) && !(typeof u === "string" && env.pairVars.has(u))) return no(`the loop sets it to ${pairValue(u)}, which is not known to be a ${prodNoun(k)} made there`);
          if (deep && !deep(v)) return no("the loop sets it to a value with no pair in that component");
        }
        if (!walk(v, false, ret, env)) return false;
      }
      return true;
    }
    where.push(h);
    const here = at || (tail && passOn?.ends === true);
    const ok = x.slice(1).every((y, j) => {
      const u = sx_unwrap(y);
      if (passOn && isAlias(u) && passOn.whole(x, j, here)) {
        if (u !== y && (y as Sx[])[0] === "bforce") lazy = true;
        return true;
      }
      return walk(y, false, ret, env, passOn?.apart(x, j, here) ?? false);
    });
    where.pop();
    return ok;
  };
  if (!walk(body, true, false, top)) return null;
  return lazy ? "lazy" : "strict";
}

// For the report: where a pair is used whole, by the head of the form around it, in words.
function pairUseAt(h: string | undefined): string {
  if (h === undefined) return "not only through its two components";
  if (h.startsWith("$")) return `passed to ${reportRef(h)}`;
  if (h === "make-tuple") return "put into a pair";
  if (h === "lambda" || h === "cl:lambda" || h === "function") return "inside a closure";
  if (h === "make-bthunk") return "inside a thunk";
  if (h === "funcall") return "passed to a closure";
  if (h.startsWith("make-")) return "stored in a record";
  return `in the Lisp form ${h}`;
}
// For the report: a value, a variable or the head of a form, in words.
function pairValue(u: Sx): string {
  if (typeof u === "string") return /^[-0-9]/.test(u) || u === "nil" ? `the constant ${u}` : reportLocal(u);
  const h = typeof u[0] === "string" ? u[0] : "";
  if (h.startsWith("$")) return `the result of ${reportRef(h)}`;
  if (h === "make-bthunk") return "a thunk";
  return `the value of the Lisp form ${h}`;
}

// The values a body can end in: the forms it hands back, through let, if, cond
// and the returns of its loop.
function sx_pair_tails(x: Sx, out: Sx[]): void {
  if (typeof x !== "string" && typeof x[0] === "string") {
    const h = x[0];
    if ((h === "let" || h === "let*" || h === "progn" || h === "cl:progn") && x.length >= 3) return sx_pair_tails(x.at(-1)!, out);
    if (h === "multiple-value-bind" && x.length >= 4) return sx_pair_tails(x.at(-1)!, out);
    if (h === "if" && x.length === 4) {
      sx_pair_tails(x[2], out);
      return sx_pair_tails(x[3], out);
    }
    if (h === "cond" && x.slice(1).every((c) => typeof c !== "string" && c.length >= 2)) {
      for (const c of x.slice(1)) sx_pair_tails((c as Sx[]).at(-1)!, out);
      return;
    }
    if (h === "cl:prog") {
      const rets = (y: Sx): void => {
        if (typeof y === "string") return;
        if (y[0] === "cl:return" && y.length === 2) out.push(y[1]);
        else if (!PAIR_NEST.has(y[0] as string)) y.forEach(rets);
      };
      x.slice(2).forEach(rets);
      return;
    }
  }
  out.push(x);
}

// For the report: why a pass that reads a def's Lisp back did not read it.
const readBackWhy = {
  several: (def: string): string =>
    `its Lisp text also holds ${[...def.matchAll(/^\(defun (\S+)/gm)].slice(1).map((m) => m[1]).join(", ")}, and the pass reads only a def emitted alone`,
  unreadable: "a symbol in its Lisp holds | or \\, which the pass cannot read back",
  notDeclaim: "its Lisp has a form beside the defun that is not a declaration",
  name: "its defun has a name or a parameter list the pass does not read",
  lambdaList: "its defun has a lambda-list keyword (&optional, &rest, ...)",
  body: "its body is more than one form",
};

function pairCl(defTexts: string[]): string[] {
  PAIRS_REPORT = [];
  PAIR_TWIN_KINDS = new Map();
  // For the report. A candidate: a def whose Bend type has a pair parameter or a pair
  // result. Its lines, with the index of its text, are sorted by that index at the end.
  const recs: { at: number; fn: string; text: string }[] = [];
  const pairShape = (name: string): { params: number[]; ret: boolean } | null => {
    const pp = PAIR_PARTS.get(name);
    if (!pp) return null;
    const params = pp.params.flatMap((x, i) => (x ? [i] : []));
    return params.length > 0 || pp.ret ? { params, ret: pp.ret !== null } : null;
  };
  const skip = (def: string, at: number, why: string): void => {
    if (!REPORTING) return;
    for (const m of def.matchAll(/^\(defun (\S+)/gm)) if (pairShape(m[1])) recs.push({ at, fn: m[1], text: `declined: ${why}` });
  };
  const flush = (): void => {
    recs.sort((a, b) => a.at - b.at);
    for (const r of recs) report("pairs", r.fn, r.text);
  };
  // The functions this file defines, read back.
  const fns = new Map<string, PairFn>();
  const prefix: string[] = defTexts.map(() => "");
  defTexts.forEach((def, at) => {
    const d = def.search(/^\(defun /m);
    if (d < 0) return;
    if (def.indexOf("\n(defun ", d + 1) >= 0) return skip(def, at, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, at, readBackWhy.unreadable);
    const head = sx_parse(def.slice(0, d));
    const forms = sx_parse(def.slice(d));
    if (forms.length !== 1 || !head.every((f) => typeof f !== "string" && f[0] === "declaim")) return skip(def, at, readBackWhy.notDeclaim);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return skip(def, at, readBackWhy.name);
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return skip(def, at, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, at, readBackWhy.body);
    let types: Sx[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length) {
          types = ft[1];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    const pp = PAIR_PARTS.get(name);
    const retK = pp?.ret?.k ?? TUPLE;
    const pairRet = ret !== null && (ret === retK.type || (typeof ret !== "string" && ret[0] === "values" && ret[1] === retK.type));
    const kinds = params.map((_, i) => pp?.params[i]?.k ?? TUPLE);
    // (beager x) only told the strictness pass that x is no thunk; that is
    // settled, and here x itself shows whether it makes a pair.
    const body = sx_drop_eager(rest[0]);
    // a loop of peelCl's: the cursor of a string parameter bound around the prog
    const spans = new Map<string, string>();
    let inner: Sx = body;
    for (;;) {
      if (typeof inner === "string" || inner[0] !== "multiple-value-bind" || inner.length < 4) break;
      const [, vars, span] = inner;
      const p = typeof vars === "string" ? null : vars[0];
      if (typeof vars === "string" || vars.length !== 3 || typeof p !== "string" || !params.includes(p) || sx_flat(span) !== `(bstr-span ${p})` || vars[1] !== `${p}_i`) break;
      spans.set(p, vars[1]);
      inner = inner.at(-1)!;
    }
    const loop = typeof inner !== "string" && inner[0] === "cl:prog" && typeof inner[1] !== "string" && inner[1].length === 0;
    prefix[at] = def.slice(0, d);
    fns.set(name, { name, params: params as string[], decls, body, types, ret, inline, split: new Set(), lazy: new Set(), loop, spans, pairRet, kinds, retK, at, shapes: [] });
  });

  // the kind e makes: a call of a kind's maker
  const makers = new Map<string, ProdKind>([[TUPLE.make, TUPLE]]);
  for (const k of RECORD_KINDS.values()) if (k) makers.set(k.make, k);
  const makeK = (e: Sx): ProdKind | null => {
    const k = typeof e !== "string" && typeof e[0] === "string" ? makers.get(e[0]) : undefined;
    return k && (e as Sx[]).length === k.acc.length + 1 ? k : null;
  };
  const isMake = (e: Sx): boolean => makeK(e) !== null;
  const isRuntime = (e: Sx): boolean => typeof e !== "string" && typeof e[0] === "string" && PAIR_RUNTIME_ARITY[e[0]] === e.length - 1;
  const localCall = (e: Sx): PairFn | null => {
    if (typeof e === "string" || typeof e[0] !== "string") return null;
    const f = fns.get(e[0]);
    return f && f.params.length === e.length - 1 ? f : null;
  };
  // The forms e ends in, through let, let*, progn, multiple-value-bind, if,
  // cond and the: an argument computed before the call (beager) is often a let*.
  const ends = (e: Sx): Sx[] => {
    if (typeof e === "string" || typeof e[0] !== "string") return [e];
    const h = e[0];
    if ((h === "let" || h === "let*") && e.length >= 3 && typeof e[1] !== "string") return ends(e.at(-1)!);
    if ((h === "progn" || h === "cl:progn") && e.length >= 2) return ends(e.at(-1)!);
    if (h === "multiple-value-bind" && e.length >= 4) return ends(e.at(-1)!);
    if (h === "if" && e.length === 4) return [...ends(e[2]), ...ends(e[3])];
    if (h === "cond" && e.length >= 2 && e.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return e.slice(1).flatMap((cl) => ends((cl as Sx[]).at(-1)!));
    if (h === "the" && e.length === 3) return ends(e[2]);
    return [e];
  };
  // evaluates to a product of kind k, never to a thunk
  const strictOf =
    (k: ProdKind) =>
    (e: Sx): boolean =>
      ends(e).every((t) => {
        const g = localCall(t);
        return makeK(t) === k || (k === TUPLE && isRuntime(t)) || (g !== null && g.pairRet && g.retK === k);
      });
  // the one kind of product e evaluates to, never to a thunk
  const strictKind = (e: Sx): ProdKind | null => {
    const t = ends(e)[0];
    const g = localCall(t);
    const k = makeK(t) ?? (isRuntime(t) ? TUPLE : g?.pairRet ? g.retK : null);
    return k && strictOf(k)(e) ? k : null;
  };
  // for the report: why each parameter not split is not
  const useWhy = new Map<string, (string | undefined)[]>();
  // Where a record parameter may stand whole and its twin still makes no more
  // records than the caller did: as an argument a def of this file takes apart
  // (the call hands on the leaves), and as a field of a product made where it is
  // taken apart: as such an argument, or, with ends, at an end of the body (made
  // there once, where the caller made its own). A pair is taken apart where it
  // is used, so a pair used whole stays a pair.
  const passKind = (k: ProdKind): boolean => k !== TUPLE;
  // argument j of x takes a product of kind k apart, or is a field of a product taken apart (here)
  const takes = (x: Sx[], j: number, here: boolean, k: ProdKind | null): boolean => {
    const g = localCall(x);
    return g ? k !== null && g.split.has(j) && g.kinds[j] === k : here && isMake(x);
  };
  const wholeOk = (k: ProdKind, ends: boolean): PairPassOn | undefined =>
    passKind(k)
      ? { ends, whole: (x, j, here) => takes(x, j, here, k), apart: (x, j, here) => isMake(x[j + 1]) && takes(x, j, here, makeK(x[j + 1])) }
      : undefined;
  // A parameter passed on is taken apart when the parameter it is passed to is:
  // every parameter starts as taken apart, and one whose use fails leaves, until
  // none does.
  for (const f of fns.values()) f.params.forEach((_, i) => f.split.add(i));
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns.values()) {
      for (const i of [...f.split]) {
        const k = f.kinds[i];
        const why: { why?: string } = {};
        const use = pairParamUse(f.body, f.decls, f.params[i], k, f.pairRet && f.retK === k, strictOf(k), undefined, why, wholeOk(k, true));
        if (use === "lazy" && f.loop) f.lazy.add(i);
        if (use) continue;
        f.split.delete(i);
        f.lazy.delete(i);
        useWhy.set(f.name, Object.assign(useWhy.get(f.name) ?? [], { [i]: why.why }));
        changed = true;
      }
    }
  }

  // A body with the names in vars taken apart one level: (tuple-fst v) -> v$f, a
  // whole use of v -> (PAIR_TAKEN v ...), and a name bound to one of them, (a v) or
  // (a (bforce v)) -> (a$f v$f) (a$s v$s), joins vars inside the form that binds
  // it, with v's shape. Any other binding of a name in vars hides it there.
  // pairParamUse follows names the same way, so the names taken apart here are
  // those it found read apart. A marker is left as it is: its name was taken
  // apart at an outer level, and it names every leaf it stands for.
  const takeApart = (x: Sx, vars: Map<string, PairSh>): Sx => {
    if (typeof x === "string") return vars.has(x) ? pairMarker(x, vars.get(x)!) : x;
    if (x.length === 0) return x;
    const h = x[0];
    const v = x[1];
    if (h === PAIR_TAKEN) return x;
    if (x.length === 2 && typeof v === "string" && vars.has(v)) {
      const vk = vars.get(v)!.k;
      const i = typeof h === "string" ? vk.acc.indexOf(h) : -1;
      if (i >= 0) return `${v}$${vk.leaf[i]}`;
      if (h === "bforce" || h === "bpass") return pairMarker(v, vars.get(v)!);
    }
    const each = (ys: Sx[], vs: Map<string, PairSh>): Sx[] => ys.map((y) => takeApart(y, vs));
    const hide = (names: string[]): Map<string, PairSh> => {
      if (!names.some((n) => vars.has(n))) return vars;
      const out = new Map(vars);
      for (const n of names) out.delete(n);
      return out;
    };
    if (typeof h !== "string") return each(x, vars);
    if (h === "quote" || h === "function") return x;
    if (h === "cond") return [h, ...x.slice(1).map((cl) => (typeof cl === "string" ? cl : each(cl, vars)))];
    if (h === "cl:psetq") return [h, ...x.slice(1).map((y, i) => (i % 2 === 0 ? y : takeApart(y, vars)))];
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") {
      // inner: the scope of the body; a let* binding's value is read in the scope so far
      const inner = new Map(vars);
      const made = new Map<string, string>();
      const binds = x[1].flatMap((b): Sx[] => {
        const at = h === "let*" ? inner : vars;
        const name = typeof b === "string" ? b : b[0];
        if (typeof b !== "string" && b.length === 2 && typeof name === "string") {
          const u = sx_unwrap(b[1]);
          if (typeof u === "string" && at.has(u)) {
            const leaf = at.get(u)!.k.leaf;
            inner.set(name, at.get(u)!);
            for (const l of leaf) made.set(`${name}$${l}`, name);
            return leaf.map((l): Sx => [`${name}$${l}`, `${u}$${l}`]);
          }
        }
        const out = typeof b === "string" ? b : [b[0], ...each(b.slice(1), at)];
        if (typeof name === "string") inner.delete(name);
        return [out];
      });
      const body = each(x.slice(2), inner);
      // a component nothing reads is not bound: a binding of a variable to a variable runs nothing
      const kept = binds.filter((b, i) => {
        const whole = typeof b === "string" ? undefined : made.get(b[0] as string);
        if (whole === undefined) return true;
        const later = [...binds.slice(i + 1), ...body];
        return later.some((y) => sx_has(y, (a) => a === b[0] || a === whole));
      });
      return [h, kept, ...body];
    }
    if (h === "multiple-value-bind" && x.length >= 3) return [h, x[1], takeApart(x[2], vars), ...each(x.slice(3), hide(sx_bound(x[1])))];
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2) return [h, x[1], ...each(x.slice(2), hide(sx_bound(x[1])))];
    if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string")
      return [
        h,
        x[1].map((b) => (typeof b === "string" ? b : [b[0], ...each(b.slice(1), vars)])),
        ...each(x.slice(2), hide(sx_bound(x[1]))),
      ];
    if (h === "declare")
      return [
        "declare",
        ...x.slice(1).map((s) =>
          typeof s !== "string" && (s[0] === "ignorable" || s[0] === "ignore")
            ? ["ignorable", ...s.slice(1).flatMap((p) => (typeof p === "string" && vars.has(p) ? vars.get(p)!.k.leaf.map((l) => `${p}$${l}`) : [p]))]
            : s,
        ),
      ];
    return [h, ...each(x.slice(1), vars)];
  };
  // x with the names in vars taken apart to their shapes, one level at a time:
  // v, then v$f and v$s where the shape takes them apart too.
  const takeApartDeep = (x: Sx, vars: Map<string, PairSh>): Sx => {
    let cur = new Map([...vars].filter(([, sh]) => sh !== null));
    while (cur.size > 0) {
      x = takeApart(x, cur);
      const next = new Map<string, PairSh>();
      for (const [v, sh] of cur) {
        sh!.s.forEach((x, i) => {
          if (x) next.set(`${v}$${sh!.k.leaf[i]}`, x);
        });
      }
      cur = next;
    }
    return x;
  };

  // The functions whose $mv twin saves something: some tail makes a pair, reads
  // an array, or calls another such function.
  const good = new Set<string>();
  const isGoodCall = (e: Sx): boolean => good.has(localCall(e)?.name ?? "");
  const tails = new Map<string, Sx[]>();
  for (const f of fns.values()) {
    if (!f.pairRet) continue;
    const out: Sx[] = [];
    sx_pair_tails(f.body, out);
    tails.set(f.name, out);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [k, ts] of tails) {
      if (!good.has(k) && ts.some((t) => isMake(t) || isRuntime(t) || isGoodCall(t))) {
        good.add(k);
        changed = true;
      }
    }
  }
  const producer = (e: Sx): boolean => ends(e).every((t) => isMake(t) || isRuntime(t) || isGoodCall(t));

  // How deep a value is made apart. retSh: what the $mv twin of a good function
  // can return as values: the shapes of its tails joined (a tail made deeper
  // gives its leaves; another is read apart there, which makes nothing), kept to
  // the components its Bend return type says are pairs. prodSh: the shape every
  // end of a producer makes, met (undefined for an expression that is no
  // producer); a component of a make-tuple that is a producer itself is made
  // apart too.
  const retSh = new Map<string, PairSh>([...good].map((k) => [k, sh_flat(fns.get(k)!.retK)]));
  const tailSh = (t: Sx, c?: Ctx): PairSh | undefined => {
    const k = makeK(t);
    if (k) return { k, s: (t as Sx[]).slice(1).map((e) => compSh(e, c)) };
    // a record at hand in leaves, in the scope c
    const tk = c ? taken(t, c) : null;
    if (tk?.[1] && passKind(tk[1].k)) return tk[1];
    if (isRuntime(t)) return PAIR_FLAT;
    if (isGoodCall(t)) return retSh.get(localCall(t)!.name)!;
    return undefined;
  };
  const compSh = (e: Sx, c?: Ctx): PairSh => prodSh(e, c) ?? null;
  const prodSh = (e: Sx, c?: Ctx): PairSh | undefined => {
    let out: PairSh | undefined;
    for (const t of ends(e)) {
      const s = tailSh(t, c);
      if (s === undefined) return undefined;
      out = out === undefined ? s : sh_meet(out, s);
    }
    return out;
  };
  // The records in a product type, each taken apart to its fields: a twin returns
  // a record field of its result as that field's leaves, which it has at hand or
  // reads there, and a read makes nothing.
  const recSh = (ps: PairParts, self: boolean): PairSh =>
    ps === null || (self && !passKind(ps.k)) ? null : { k: ps.k, s: ps.parts.map((x) => recSh(x.sub, true)) };
  for (let changed = true, round = 0; changed && round < 100; round++) {
    changed = false;
    for (const [k, ts] of tails) {
      if (!good.has(k)) continue;
      let s: PairSh = sh_flat(fns.get(k)!.retK);
      for (const t of ts) {
        const x = tailSh(t);
        if (x) s = sh_join(s, x);
      }
      s = sh_join(s, recSh(PAIR_PARTS.get(k)?.ret ?? null, false));
      s = sh_bound(s, PAIR_PARTS.get(k)?.ret ?? null);
      if (!sh_eq(s, retSh.get(k)!)) {
        retSh.set(k, s);
        changed = true;
      }
    }
  }

  // v evaluates to a value with a product at each component on path (the
  // components' indexes), never a thunk there: a pair made there, or a call whose
  // Bend return type has a pair there. A mutual loop's arms share a slot, so
  // only what each value is, not the type of the function at hand, says so.
  const pairAt = (v: Sx, path: number[]): boolean =>
    ends(v).every((t) => {
      if (path.length === 0) return isMake(t) || isRuntime(t) || Boolean(localCall(t)?.pairRet);
      if (isMake(t)) return pairAt((t as Sx[])[path[0] + 1], path.slice(1));
      const g = localCall(t);
      if (!g?.pairRet) return false;
      let ps = PAIR_PARTS.get(g.name)?.ret ?? null;
      for (const i of path) {
        if (!ps) return false;
        ps = ps.parts[i]?.sub ?? null;
      }
      return ps !== null;
    });

  // The shape of a split parameter: one level, and a component deeper where it is
  // read apart in the body taken apart above it, its Bend type is a pair, and
  // every value the loop's psetq gives the parameter has a pair there, by the
  // same rules pairParamUse applies to the parameter itself.
  for (const f of fns.values()) {
    for (const i of f.split) {
      const k0 = f.kinds[i];
      const p = f.params[i];
      const rec = (body: Sx, decls: Sx[], name: string, path: number[], k: ProdKind, ps: PairParts): PairSh => {
        const one = new Map<string, PairSh>([[name, sh_flat(k)]]);
        const b1 = takeApart(body, one);
        const d1 = decls.map((d) => takeApart(d, one));
        const out: PairSh[] = k.acc.map(() => null);
        k.acc.forEach((_, j) => {
          const sub = ps?.k === k ? ps.parts[j].sub : null;
          if (!sub) return;
          const cn = `${name}$${k.leaf[j]}`;
          const cp = [...path, j];
          if (!sx_has(b1, (a) => a === cn)) return;
          if (pairParamUse(f.body, f.decls, p, k0, f.pairRet && f.retK === k0, strictOf(k0), (v) => pairAt(v, cp), undefined, wholeOk(k0, true)) === null) return;
          if (pairParamUse(b1, d1, cn, sub.k, f.pairRet && f.retK === sub.k, strictOf(sub.k), undefined, undefined, wholeOk(sub.k, true)) !== "strict") return;
          out[j] = rec(b1, d1, cn, cp, sub.k, sub);
        });
        return { k, s: out };
      };
      f.shapes[i] = rec(f.body, f.decls, p, [], k0, PAIR_PARTS.get(f.name)?.params[i] ?? null);
    }
  }

  // The shape the forms in x read v apart to, at most ps: one level, as
  // readsApart found, and each component deeper where the rest reads it only
  // apart (pairParamUse's rule, with no whole use allowed).
  const letShape = (x: Sx, v: string, k: ProdKind, ps: PairSh): { k: ProdKind; s: PairSh[] } => {
    if (ps === null) return sh_flat(k);
    const rec = (form: Sx, name: string, ps: { k: ProdKind; s: PairSh[] }): { k: ProdKind; s: PairSh[] } => {
      const out: PairSh[] = ps.s.map(() => null);
      ps.s.forEach((sub, j) => {
        if (!sub) return;
        const cn = `${name}$${ps.k.leaf[j]}`;
        if (!sx_has(form, (a) => a === cn)) return;
        if (pairParamUse(form, [], cn, sub.k, false, strictOf(sub.k), undefined, undefined, wholeOk(sub.k, false)) !== "strict") return;
        out[j] = rec(takeApart(form, new Map([[cn, sh_flat(sub.k)]])), cn, sub);
      });
      return { k: ps.k, s: out };
    };
    return rec(x, v, ps);
  };

  // f, S, mv: the function and variant being written: S the shape of each split
  // parameter, mv the shape returned as values (null: one value). vars: the names
  // taken apart here by letForm, with their shapes; each is now its leaves
  // (<v>$f, <v>$s$f, ...). params: the split parameters' names and shapes.
  // pairVars: names bound to a product that is never a thunk, with its kind. ret: a cl:return here
  // returns from the body of a $mv twin, as values of shape rsh. vars and
  // pairVars hold the names of the scope at hand: a form that binds names gets a
  // copy, so a binding is seen only inside its own form.
  type Ctx = {
    f: PairFn | null;
    S: Map<number, PairSh>;
    mv: PairSh;
    vars: Map<string, PairSh>;
    params: Map<string, PairSh>;
    pairVars: Map<string, ProdKind>;
    ret: boolean;
    rsh: PairSh;
    n: { i: number };
  };
  const variants = new Set<string>();
  const queue: [PairFn, Map<number, PairSh>, PairSh, string][] = [];
  const perFn = new Map<string, number>();
  // for the report: the split parameters ("mv": the result) of a twin refused by the cap
  const capped = new Map<string, Set<number | "mv">>();
  const variant = (f: PairFn, S: Map<number, PairSh>, mv: PairSh): string | null => {
    if (S.size === 0 && !mv) return f.name;
    const keys = [...S.keys()].sort((a, b) => a - b);
    const name = f.name + (keys.length ? `$s${keys.map((i) => `${i}${sh_code(S.get(i)!)}`).join("_")}` : "") + (mv ? `$mv${sh_code(mv)}` : "");
    if (variants.has(name)) return name;
    const n = perFn.get(f.name) ?? 0;
    if (n >= PAIR_VARIANTS) {
      const c = capped.get(f.name) ?? new Set();
      for (const i of keys) c.add(i);
      if (mv) c.add("mv");
      capped.set(f.name, c);
      return null;
    }
    perFn.set(f.name, n + 1);
    variants.add(name);
    queue.push([f, new Map(keys.map((i) => [i, S.get(i)!])), mv, name]);
    return name;
  };
  const trivial = (x: Sx): boolean =>
    typeof x === "string" || (x[0] === "bpass" && x.length === 2 && typeof x[1] === "string") || x[0] === "quote";
  // A whole use of a name taken apart, and its shape: a marker takeApart left,
  // or a name letForm took apart.
  const taken = (x: Sx, c: Ctx): [string, PairSh] | null => {
    if (typeof x !== "string" && x[0] === PAIR_TAKEN) return [x[1] as string, sh_dec(x[2] as string)];
    const u = sx_unwrap(x);
    return typeof u === "string" && c.vars.has(u) ? [u, c.vars.get(u)!] : null;
  };
  // c with the names a form binds hidden in its body
  const hideIn = (c: Ctx, names: string[]): Ctx => {
    if (!names.some((v) => c.vars.has(v) || c.pairVars.has(v))) return c;
    const out = { ...c, vars: new Map(c.vars), pairVars: new Map(c.pairVars) };
    for (const v of names) {
      out.vars.delete(v);
      out.pairVars.delete(v);
    }
    return out;
  };

  const fallback = (e: Sx, c: Ctx, sh: PairSh): Sx => {
    const v = R(e, c);
    if (typeof v === "string") return ["values", ...sh_reads(v, sh)];
    return ["let", [["$pr", v]], ["values", ...sh_reads("$pr", sh)]];
  };

  // form returns the leaves of shape have as values; the same with the leaves of want.
  const adaptMv = (form: Sx, have: PairSh, want: PairSh, c: Ctx): Sx => {
    if (sh_eq(have, want)) return form;
    const ts = sh_leaves(have, "").map(() => `$t${++c.n.i}`);
    let j = 0;
    const tree = (s: PairSh): PairLeaves => (s === null ? { leaf: ts[j++] } : { k: s.k, parts: s.s.map(tree) });
    return ["multiple-value-bind", ts, form, ["values", ...sh_adapt(tree(have), want)]];
  };

  // The values a, which is a pair, gives in shape sh, in the order they run: a
  // whole value (one), forms that read leaves already at hand (forms), or an
  // expression whose values are leaves (mv). reads: a variable is read apart in
  // place; top: a's own (bforce v) is the variable v, which holds a pair.
  type Item = { k: "one"; e: Sx } | { k: "forms"; forms: Sx[] } | { k: "mv"; e: Sx; sh: PairSh };
  const plan = (a: Sx, sh: PairSh, c: Ctx, reads: boolean, top: boolean): Item[] => {
    if (sh === null) return [{ k: "one", e: a }];
    const tk = taken(a, c);
    if (tk) return [{ k: "forms", forms: sh_adapt(sh_names(tk[0], tk[1]), sh) }];
    if (makeK(a) === sh.k) return (a as Sx[]).slice(1).flatMap((y, i) => plan(y, sh.s[i], c, true, false));
    const u = top ? sx_unwrap(a) : a;
    if (reads && typeof u === "string") return [{ k: "forms", forms: sh_reads(u, sh) }];
    return [{ k: "mv", e: a, sh }];
  };
  // (head v...) with the values items give, which still run in the order they
  // did: a value before the last mv item that is not a variable or a constant is
  // bound first.
  const spread = (head: string, items: Item[], c: Ctx): Sx => {
    const last = Math.max(-1, ...items.map((it, k) => (it.k === "mv" ? k : -1)));
    const wraps: ((inner: Sx) => Sx)[] = [];
    const out: Sx[] = [];
    const hold = (v: Sx, k: number): Sx => {
      if (k >= last || trivial(v)) return v;
      const t = `$t${++c.n.i}`;
      wraps.push((inner) => ["let", [[t, v]], inner]);
      return t;
    };
    items.forEach((it, k) => {
      if (it.k === "one") return out.push(hold(R(it.e, c), k));
      if (it.k === "forms") return out.push(...it.forms);
      const ts = sh_leaves(it.sh, "").map(() => `$t${++c.n.i}`);
      const m = M(it.e, c, it.sh);
      wraps.push((inner) => ["multiple-value-bind", ts, m, inner]);
      out.push(...ts);
    });
    return wraps.reduceRight((inner, w) => w(inner), [head, ...out] as Sx);
  };

  // A call of variant `name` of f, whose parameters in S take apart the pairs args
  // gives there; the arguments still run in the order they did.
  const callWith = (f: PairFn, name: string, args: Sx[], S: Map<number, PairSh>, c: Ctx): Sx =>
    spread(name, args.flatMap((a, j): Item[] => (S.has(j) ? plan(a, S.get(j)!, c, true, true) : [{ k: "one", e: a }])), c);

  // A call of a function of this file: to a split twin where an argument it takes
  // apart is a pair being made, as deep as it is made; to the $mv twin where the
  // caller wants values, as deep as both want and the twin can give.
  const call = (x: Sx[], mv: PairSh, c: Ctx): Sx => {
    const f = localCall(x)!;
    const args = x.slice(1);
    let S = new Map<number, PairSh>();
    for (const i of [...f.split].sort((a, b) => a - b)) {
      const ps = prodSh(args[i], c);
      const m = ps === undefined ? null : sh_meet(f.shapes[i], ps);
      if (m) S.set(i, m);
    }
    const want = mv && sh_meet(mv, retSh.get(f.name) ?? sh_flat(mv.k));
    let name = variant(f, S, want);
    if (name === null) {
      S = new Map();
      name = variant(f, S, want);
      if (name === null) return mv ? fallback(x, { ...c, ret: false }, mv) : [f.name, ...args.map((a) => R(a, c))];
    }
    const out = callWith(f, name, args, S, c);
    return mv ? adaptMv(out, want, mv, c) : out;
  };

  // Every occurrence of v, a product of kind k, in x is read apart: through k's readers, or
  // handed whole to a loop parameter that is or will be taken apart, or, a record,
  // to a parameter of a def of this file that is taken apart, alone or as a field
  // of a record made there. Any other
  // occurrence, a binding of v among them, answers no: so v is never bound again
  // inside x, and x reads only the v it is asked about.
  const readsApart = (x: Sx, v: string, k: ProdKind, c: Ctx): boolean => {
    if (typeof x === "string") return x !== v;
    if (sx_read_of(x, v, k) >= 0) return true;
    const g = passKind(k) ? localCall(x) : null;
    if (g) {
      // v as a field of a record made as an argument that is taken apart
      const inMake = (y: Sx): boolean => (y as Sx[]).slice(1).every((z) => sx_unwrap(z) === v || (isMake(z) ? inMake(z) : readsApart(z, v, k, c)));
      return x.slice(1).every((y, j) =>
        sx_unwrap(y) === v ? g.split.has(j) && g.kinds[j] === k : isMake(y) && g.split.has(j) && g.kinds[j] === makeK(y) ? inMake(y) : readsApart(y, v, k, c),
      );
    }
    if (x[0] === "cl:psetq" && c.f) {
      for (let i = 1; i < x.length; i += 2) {
        const val = x[i + 1] ?? "nil";
        const t = c.f.params.indexOf(x[i] as string);
        if (sx_unwrap(val) === v && t >= 0 && (c.S.has(t) || c.f.lazy.has(t))) continue;
        if (!readsApart(val, v, k, c)) return false;
      }
      return true;
    }
    return x.every((y) => readsApart(y, v, k, c));
  };

  // The same of x, an end of a let's body that is wanted as the leaves of sh: v, a
  // record, may also stand as a field of a product x makes, where sh takes that
  // field apart: its leaves are then values of the result.
  const readsApartEnd = (x: Sx, v: string, k: ProdKind, c: Ctx, sh: PairSh): boolean => {
    if (sh === null || !passKind(k) || typeof x === "string" || typeof x[0] !== "string") return readsApart(x, v, k, c);
    const h = x[0];
    if (makeK(x) === sh.k) return x.slice(1).every((z, i) => (sx_unwrap(z) === v ? sh.s[i]?.k === k : readsApartEnd(z, v, k, c, sh.s[i])));
    if ((h === "let" || h === "let*" || h === "progn" || h === "cl:progn") && x.length >= 3)
      return x.slice(1, -1).every((y) => readsApart(y, v, k, c)) && readsApartEnd(x.at(-1)!, v, k, c, sh);
    if (h === "if" && x.length === 4) return readsApart(x[1], v, k, c) && readsApartEnd(x[2], v, k, c, sh) && readsApartEnd(x[3], v, k, c, sh);
    if (h === "the" && x.length === 3) return readsApartEnd(x[2], v, k, c, sh);
    return readsApart(x, v, k, c);
  };

  const bind = (b: Sx, c: Ctx): Sx => (typeof b === "string" ? b : [b[0], ...b.slice(1).map((y) => R(y, c))]);

  // A let or let*: a binding to a pair being made that the rest only reads apart
  // becomes multiple-value-bind, of the leaves of the shape letShape finds. tail
  // rewrites the last body form, in the scope it is given; want: the shape tail
  // wants that form's leaves in, where it wants values.
  const letForm = (x: Sx[], c: Ctx, tail: (e: Sx, c: Ctx) => Sx, want: PairSh = null): Sx => {
    const h = x[0] as string;
    const binds = x[1] as Sx[];
    const body = x.slice(2);
    // after[j]: the scope once bindings 0..j-1 are made; a let* binding's value
    // is read in after[j], a let binding's in c, the body in after[binds.length]
    const after: Ctx[] = [c];
    for (const b of binds) {
      const name = typeof b === "string" ? b : b[0];
      let next = after.at(-1)!;
      if (typeof name === "string") {
        next = hideIn(next, [name]);
        const bk = typeof b !== "string" && b.length === 2 ? strictKind(b[1]) : null;
        if (bk) {
          next = next === after.at(-1)! ? { ...next, pairVars: new Map(next.pairVars) } : next;
          next.pairVars.set(name, bk);
        }
      }
      after.push(next);
    }
    const at = (j: number): Ctx => (h === "let*" ? after[j] : c);
    const inner = after[binds.length];
    const plain = (): Sx => [
      h,
      binds.map((b, j) => bind(b, at(j))),
      ...body.slice(0, -1).map((y) => R(y, inner)),
      ...body.slice(-1).map((y) => tail(y, inner)),
    ];
    const declared = body.some((y) => typeof y !== "string" && y[0] === "declare");
    if (declared || body.length === 0 || (h === "let" && binds.length !== 1)) return plain();
    const i = binds.findIndex((b, j) => {
      if (typeof b === "string" || b.length !== 2 || typeof b[0] !== "string" || !producer(b[1])) return false;
      const v = b[0];
      const k = prodSh(b[1])?.k;
      return (
        k !== undefined &&
        binds.slice(j + 1).every((y) => readsApart(y, v, k, c)) &&
        body.slice(0, -1).every((y) => readsApart(y, v, k, c)) &&
        readsApartEnd(body.at(-1)!, v, k, c, want)
      );
    });
    if (i < 0) return plain();
    const [v, e] = binds[i] as [string, Sx];
    const made = prodSh(e, at(i))!;
    const k = made!.k;
    const take = (y: Sx): Sx => {
      const r = sx_read_of(y, v, k);
      return r >= 0 ? `${v}$${k.leaf[r]}` : typeof y === "string" ? y : y.map(take);
    };
    const pre = binds.slice(0, i).map((b, j) => bind(b, at(j)));
    let restBinds = binds.slice(i + 1).map(take);
    let restBody = body.map(take);
    const wrap: Sx[] = restBinds.length ? [h, restBinds, ...restBody] : ["progn", ...restBody];
    const sh = letShape(wrap, v, k, made);
    if (sh.s.some((x) => x !== null)) {
      const comps = new Map<string, PairSh>();
      sh.s.forEach((x, j) => {
        if (x) comps.set(`${v}$${k.leaf[j]}`, x);
      });
      const w = takeApartDeep(wrap, comps) as Sx[];
      if (restBinds.length) {
        restBinds = w[1] as Sx[];
        restBody = w.slice(2);
      } else restBody = w.slice(1);
    }
    const m = M(e, at(i), sh);
    const cv: Ctx = { ...after[i + 1], vars: new Map(after[i + 1].vars).set(v, sh) };
    const rest: Sx[] = restBinds.length
      ? [letForm([h, restBinds, ...restBody], cv, tail, want)]
      : [...restBody.slice(0, -1).map((y) => R(y, cv)), tail(restBody.at(-1)!, cv)];
    const lv = sh_leaves(sh, v);
    const mvb: Sx = ["multiple-value-bind", lv, m, ["declare", ["ignorable", ...lv]], ...rest];
    return pre.length ? [h, pre, mvb] : mvb;
  };

  // The loop's psetq and go, when it sets a lazy pair parameter not taken apart
  // here to a pair being made: a return of a call to the twin that takes it apart.
  const jump = (x: Sx[], c: Ctx): Sx | null => {
    const f = c.f;
    if (!f || !f.loop || f.lazy.size === 0 || x.length !== 3) return null;
    const [, set, go] = x;
    if (typeof set === "string" || set[0] !== "cl:psetq" || typeof go === "string" || go[0] !== "cl:go" || go[1] !== ":loop") return null;
    if (set.length !== 1 + 2 * f.params.length || !f.params.every((p, i) => set[1 + 2 * i] === p || set[1 + 2 * i] === f.spans.get(p))) return null;
    // a string kept as a cursor goes to the twin as the slice from its index, which
    // the twin's bstr-span takes apart again: one slice for the jump
    const vals = f.params.map((p, i): Sx => {
      const v = set[2 + 2 * i];
      if (set[1 + 2 * i] === p) return v;
      const at = typeof v === "string" ? v : "$cur-i";
      const s: Sx = ["if", [">=", at, `${p}_len`], '""', ["make-bstr-slice", p, at, `${p}_len`]];
      return typeof v === "string" ? s : ["let", [[at, v]], s];
    });
    const safe = (v: Sx, k: ProdKind): boolean => {
      const u = sx_unwrap(v);
      return strictOf(k)(v) || taken(v, c)?.[1]?.k === k || (typeof u === "string" && c.pairVars.get(u) === k);
    };
    const S = new Map(c.S);
    for (const i of f.lazy) if (!S.has(i) && safe(vals[i], f.kinds[i])) S.set(i, f.shapes[i]);
    if (S.size === c.S.size) return null;
    const name = variant(f, S, c.mv);
    if (name === null) return null;
    const sorted = new Map([...S.keys()].sort((a, b) => a - b).map((i) => [i, S.get(i)!]));
    return ["cl:return", callWith(f, name, vals, sorted, { ...c, ret: false })];
  };

  // x in a place that wants one value.
  const R = (x: Sx, c: Ctx): Sx => {
    if (typeof x === "string") return c.vars.has(x) ? sh_rebuild(sh_names(x, c.vars.get(x)!)) : x;
    if (x.length === 0) return x;
    const h = x[0];
    const tk = taken(x, c);
    if (tk) return sh_rebuild(sh_names(tk[0], tk[1]));
    if (typeof h !== "string") return x.map((y) => R(y, c));
    if (h === "quote" || h === "function" || h === "declare") return x;
    if (h === "cl:return" && c.ret && x.length === 2) return ["cl:return", M(x[1], c, c.rsh)];
    if (PAIR_NEST.has(h) && c.ret) return R(x, { ...c, ret: false });
    if (PAIR_BINDERS.has(h)) return [h, ...x.slice(1).map((y) => R(y, { ...c, pairVars: new Map() }))];
    if (h === "cl:progn") {
      const j = jump(x, c);
      if (j) return j;
    }
    if (h === "cl:psetq" && x.some((t, i) => i % 2 === 1 && typeof t === "string" && c.params.has(t))) {
      const out: Sx[] = [];
      let multi = false;
      for (let i = 1; i < x.length; i += 2) {
        const t = x[i] as string;
        const v = x[i + 1] ?? "nil";
        if (!c.params.has(t)) {
          out.push(t, R(v, c));
          continue;
        }
        const psh = c.params.get(t)!;
        const targets = sh_leaves(psh, t);
        let j = 0;
        for (const it of plan(v, psh, c, false, true)) {
          if (it.k === "one") out.push(targets[j++], R(it.e, c));
          else if (it.k === "forms") for (const fm of it.forms) out.push(targets[j++], fm);
          else {
            multi = true;
            const n = sh_leaves(it.sh, "").length;
            out.push(["values", ...targets.slice(j, j + n)], M(it.e, c, it.sh));
            j += n;
          }
        }
      }
      return [multi ? "cl:psetf" : "cl:psetq", ...out];
    }
    if ((h === "let" || h === "let*") && x.length >= 2 && typeof x[1] !== "string") return letForm(x, c, (y, ci) => R(y, ci));
    if ((h === "cl:prog" || h === "prog") && x.length >= 2 && typeof x[1] !== "string") {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1].map((b) => bind(b, c)), ...x.slice(2).map((y) => R(y, ci))];
    }
    if ((h === "lambda" || h === "cl:lambda") && x.length >= 2) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], ...x.slice(2).map((y) => R(y, ci))];
    }
    if (h === "multiple-value-bind" && x.length >= 3) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], R(x[2], c), ...x.slice(3).map((y) => R(y, ci))];
    }
    if (h === "cond") return [h, ...x.slice(1).map((cl) => (typeof cl === "string" ? cl : cl.map((y) => R(y, c))))];
    if (localCall(x)) return call(x, null, c);
    return [h, ...x.slice(1).map((y) => R(y, c))];
  };

  // x, which evaluates to a pair, in a place that wants the leaves of shape sh as values.
  const M = (x: Sx, c: Ctx, sh: PairSh): Sx => {
    const tk = taken(x, c);
    if (tk) return ["values", ...sh_adapt(sh_names(tk[0], tk[1]), sh)];
    if (typeof x === "string" || typeof x[0] !== "string") return fallback(x, c, sh);
    const h = x[0];
    if (sh !== null && makeK(x) === sh.k) return spread("values", x.slice(1).flatMap((y, i) => plan(y, sh.s[i], c, true, false)), c);
    if (isRuntime(x)) return adaptMv(PAIR_RUNTIME[h](x.slice(1).map((a) => R(a, c))), PAIR_FLAT, sh, c);
    if ((h === "let" || h === "let*") && x.length >= 3 && typeof x[1] !== "string") return letForm(x, c, (y, ci) => M(y, ci, sh), sh);
    if ((h === "progn" || h === "cl:progn") && x.length >= 2) return [h, ...x.slice(1, -1).map((y) => R(y, c)), M(x.at(-1)!, c, sh)];
    if (h === "multiple-value-bind" && x.length >= 4) {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1], R(x[2], c), ...x.slice(3, -1).map((y) => R(y, ci)), M(x.at(-1)!, ci, sh)];
    }
    if (h === "if" && x.length === 4) return ["if", R(x[1], c), M(x[2], c, sh), M(x[3], c, sh)];
    if (h === "cond" && x.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return ["cond", ...x.slice(1).map((cl) => [...(cl as Sx[]).slice(0, -1).map((y) => R(y, c)), M((cl as Sx[]).at(-1)!, c, sh)])];
    if (h === "the" && x.length === 3) return M(x[2], c, sh);
    if (h === "cl:prog" && x.length >= 2 && typeof x[1] !== "string") {
      const ci = hideIn(c, sx_bound(x[1]));
      return [h, x[1].map((b) => bind(b, c)), ...x.slice(2).map((y) => R(y, { ...ci, ret: true, rsh: sh }))];
    }
    if (isGoodCall(x)) return call(x, sh, c);
    return fallback(x, c, sh);
  };

  const show = (name: string, params: string[], decls: Sx[], body: Sx): string =>
    `(defun ${name} (${params.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(body, 2)})\n`;
  const ctx = (f: PairFn, S: Map<number, PairSh>, mv: PairSh): Ctx => ({
    f,
    S,
    mv,
    vars: new Map(),
    params: new Map([...S].map(([i, sh]) => [f.params[i], sh])),
    pairVars: new Map(),
    ret: false,
    rsh: null,
    n: { i: 0 },
  });

  const out = defTexts.slice();
  const bodies = new Map<string, Sx>();
  for (const f of fns.values()) {
    const body = R(f.body, ctx(f, new Map(), null));
    bodies.set(f.name, body);
    if (sx_flat(body) !== sx_flat(f.body)) out[f.at] = prefix[f.at] + show(f.name, f.params, f.decls, body);
  }
  const twins: PairTwin[] = [];
  // for the report: each twin made, what it takes apart, and the leaves it declares t
  const made: { f: PairFn; S: number[]; mv: boolean; name: string; leafT: string[] }[] = [];
  while (queue.length > 0) {
    const [f, S, mv, name] = queue.shift()!;
    const leafT: string[] = [];
    made.push({ f, S: [...S.keys()], mv: mv !== null, name, leafT });
    const holds = (sh: PairSh, rec: boolean): boolean => sh !== null && ((sh.k !== TUPLE) === rec || sh.s.some((x) => holds(x, rec)));
    const kindsOf = (shs: PairSh[]): { rec: boolean; pair: boolean } => ({ rec: shs.some((x) => holds(x, true)), pair: shs.some((x) => holds(x, false)) });
    if (S.size) PAIR_TWIN_KINDS.set(mv ? name.slice(0, name.lastIndexOf("$mv")) : name, kindsOf([...S.values()]));
    if (mv) PAIR_TWIN_KINDS.set(name, kindsOf([mv]));
    const vars = new Map([...S].map(([i, sh]) => [f.params[i], sh]));
    const body0 = takeApartDeep(f.body, vars);
    const decls = f.decls.map((d) => takeApartDeep(d, vars));
    const c = ctx(f, S, mv);
    const body = mv ? M(body0, c, mv) : R(body0, c);
    if (sx_has(body, (a) => a === PAIR_TAKEN)) throw new Error(`pairCl: ${name} kept a marker`);
    const params = f.params.flatMap((p, i) => (S.has(i) ? sh_leaves(S.get(i)!, p) : [p]));
    if (S.size) decls.push(["declare", ["ignorable", ...[...S].flatMap(([i, sh]) => sh_leaves(sh, f.params[i]))]]);
    const lines: string[] = [];
    if (f.types && f.ret) {
      // a pair's components are values made before the pair, never thunks: they
      // have the types of A and B in A & B, even where the pair parameter is lazy
      const parts = PAIR_PARTS.get(f.name);
      const leafTypes = (ps: PairParts, sh: PairSh, at: string): string[] =>
        sh!.s.flatMap((s, j) => {
          const part = ps?.k === sh!.k ? ps.parts[j] : undefined;
          if (s === null) return [part?.t ?? "t"];
          // a leaf declared t because the Bend type has no product there, for the report
          if (!part?.sub) leafT.push(at + sh!.k.code[j]);
          return leafTypes(part?.sub ?? null, s, at + sh!.k.code[j]);
        });
      const types = f.types.flatMap((t, i) => (S.has(i) ? leafTypes(parts?.params[i] ?? null, S.get(i)!, "") : [t]));
      const ret = mv ? `(values ${leafTypes(parts?.ret ?? null, mv, "").join(" ")} &optional)` : sx_flat(f.ret);
      lines.push(`(declaim (ftype (function (${types.map(sx_flat).join(" ")}) ${ret}) ${name}))\n`);
    }
    twins.push({ name, f, head: lines.join(""), def: show(name, params, decls, body), body });
    PAIRS_REPORT.push(name);
  }
  if (REPORTING) {
    const syms = reportDefSyms();
    for (const f of fns.values()) {
      const pname = (i: number): string => reportParam(syms, f.name, i, f.params[i]);
      const sh = pairShape(f.name);
      if (!sh) continue;
      const rec = (text: string): number => recs.push({ at: f.at, fn: f.name, text });
      const mine = made.filter((t) => t.f === f);
      for (const t of mine) {
        const what = [
          ...(t.S.length ? [`takes ${t.S.map(pname).join(" and ")} apart`] : []),
          ...(t.mv ? ["returns the result as values"] : []),
        ];
        const leaf = t.leafT.length ? `, declaring t below the ${t.leafT.join(", ")} component, where the Bend type has no pair` : "";
        rec(`applied, twin ${t.name} ${what.join(" and ")}${leaf}`);
      }
      const cap = `${PAIR_VARIANTS} twins already made for this def`;
      for (const i of sh.params) {
        if (mine.some((t) => t.S.includes(i))) continue;
        const p = `parameter ${pname(i)}`;
        if (!f.split.has(i)) rec(`declined: ${p}: ${useWhy.get(f.name)?.[i] ?? "it is not only read apart"}`);
        else if (capped.get(f.name)?.has(i)) rec(`declined: ${p}: ${cap}`);
        else rec(`declined: ${p}: no call passes it a ${prodNoun(f.kinds[i])} made at the call`);
      }
      if (sh.ret && !mine.some((t) => t.mv)) {
        if (!f.pairRet) rec(`declined: the result: its Lisp type is ${f.ret === null ? "not declared" : sx_flat(f.ret)}, not a ${prodNoun(f.retK)}`);
        else if (!good.has(f.name))
          rec(
            f.retK === TUPLE
              ? "declined: the result: no end of the body makes a pair (a pair made there, an array read or swap, a Nat division, or a call of a def that makes one)"
              : "declined: the result: no end of the body makes a record (a record made there, or a call of a def that makes one)",
          );
        else if (capped.get(f.name)?.has("mv")) rec(`declined: the result: ${cap}`);
        else rec("declined: the result: no call takes it apart where it is made");
      }
    }
    flush();
  }
  const inline = pairInline(twins, fns, bodies);
  const extra = new Map<number, string[]>();
  for (const t of twins) {
    const decl = inline.has(t.name) ? `(declaim (inline ${t.name}))\n` : "";
    extra.set(t.f.at, [...(extra.get(t.f.at) ?? []), t.head + decl + t.def]);
  }
  return out.flatMap((t, i) => [t, ...(extra.get(i) ?? [])]);
}

// ---- Cell Reuse Pass ----
// A value of a Type-kinded record (`type W is Type`, one constructor, no
// parameters) is never copied: Bend is affine, and a Data-kinded value cannot
// hold one. So a function that takes such a parameter apart, reading its
// fields at the head of its body and using it nowhere else, holds the only
// reference to that cell once the fields are read. Where its result is a new
// record of the same type, it fills in the cell it was given instead of
// making one; where its result comes from a function that makes one (a
// maker), it calls that function's twin, `f$r`, which takes the cell as its
// first argument and fills it in wherever f would make a record.
// A record handed in by the host is filled in too, as an Array passed to
// Array.set is: the host must not use a value after passing it in.
// --arena switches the pass off: a heap cell must not come to point into an arena.

export let REUSE_REPORT: string[] = [];
let REUSED = new Set<string>();
// bend: the type's name in Bend, for the report
type ReuseType = { sym: string; slots: string[]; bend: string };

// The record types the pass fills in, and, when it is off for the unit, why (the types
// are then found only for the report).
function reuseTypes(defs: Name[]): { types: Map<string, ReuseType>; off: string | null } {
  const out = new Map<string, ReuseType>();
  const unsafe = defs.find((k) => { const t = tld_of(k); return t?.$ === "Def" && t.u === true; });
  const off =
    ARENA
      ? "with --arena the pass is off: a cell on the heap must not come to point into an arena"
      : unsafe !== undefined
        ? // an @unsafe def may use a Type value twice
          `the core has an @unsafe def, ${REPORTING ? reportRef(name_id("$", unsafe)) : unsafe}, which may use a record twice`
        : null;
  if (off && !REPORTING) return { types: out, off };
  for (const [k, t] of Object.entries(FL.book.tlds)) {
    if (t.$ !== "ADT" || t.n !== 0 || t.c.length !== 1) continue;
    const T = t.T as HTerm;
    if (T.$ !== "Typ" || T.g.$ !== "Qua" || T.g.q.$ !== "Lone") continue;
    if (CL_OPTIMIZED[k] || WORDS[k] || RUNTIME_BUILTINS.has(k)) continue;
    const ck = t.c[0].k;
    const ctr = FL.book.ctrs[ck];
    if (!ctr || isExtern(ck, "ctor") || isBuiltinCtr(ck)) continue;
    const flds = ctr_live(ctr);
    if (flds.length === 0) continue;
    const sym = ctorName(ck);
    const rt = { sym, slots: flds.map(([, f]) => clSlotSym(f)), bend: js_tag(k) };
    out.set(sym, rt);
    // ftypes name the type, which is its own deftype when it differs from the constructor
    out.set(typeName(k), rt);
  }
  return { types: out, off };
}

// For the report: the first use of p in the let* body b that is neither a read of one of
// its fields (slots of S) bound at the head nor an end of b, in words.
function reuseStray(b: Sx[], p: string, S: string, slots: string[]): string {
  const marked = (typeof b[1] === "string" ? b : [b[0], (b[1] as Sx[]).map((bd) => {
    if (typeof bd === "string" || bd.length !== 2) return bd;
    const init = bd[1];
    return typeof init !== "string" && init.length === 2 && init[1] === p && slots.some((s) => init[0] === `${S}-${s}`) ? [bd[0], "nil"] : bd;
  }), ...b.slice(2)]) as Sx[];
  let found: string | undefined | null = null;
  const walk = (y: Sx, h: string | undefined, end: boolean): void => {
    if (found !== null) return;
    if (typeof y === "string") {
      if (y === p && !end) found = h;
      return;
    }
    const hh = typeof y[0] === "string" ? y[0] : undefined;
    // the forms an end of y is: as mapEnds walks them
    const tail = (j: number): boolean => {
      if (!end || hh === undefined) return false;
      if ((hh === "let" || hh === "let*" || hh === "progn" || hh === "cl:progn") && j === y.length - 1) return true;
      if (hh === "if" && y.length === 4 && j >= 2) return true;
      if (hh === "the" && y.length === 3 && j === 2) return true;
      return false;
    };
    if (hh === "cond" && end)
      return y.slice(1).forEach((cl) => (typeof cl === "string" ? undefined : cl.forEach((z, j) => walk(z, "cond", j === cl.length - 1))));
    y.forEach((z, j) => walk(z, j === 0 ? h : hh, tail(j)));
  };
  walk(marked, undefined, true);
  if (found === null) return "it is used whole";
  const slot = slots.find((s) => found === `${S}-${s}`);
  if (slot !== undefined) return `its field ${slot} is read past the head of the body`;
  return `it is ${pairUseAt(found)}`;
}

type ReuseFn = { name: string; params: string[]; decls: Sx[]; body: Sx; orig: Sx; types: Sx[] | null; ret: Sx | null; inline: boolean; at: number };

function reuseCl(defTexts: string[], rt: { types: Map<string, ReuseType>; off: string | null }): string[] {
  REUSE_REPORT = [];
  REUSED = new Set();
  const types = rt.types;
  if (types.size === 0) return defTexts;

  // For the report. A candidate: a parameter of a record type the pass fills in, of a def
  // that reads a field of it and builds a record of that type (makes one, or calls a def
  // that returns one) as its result. A def the pass does not read back is a candidate
  // where its Bend type takes and returns such a record. Lines are sorted by text index.
  const recs: { at: number; fn: string; text: string }[] = [];
  const syms = REPORTING ? reportDefSyms() : new Map<string, Name>();
  const byBend = new Map<string, ReuseType>([...types.values()].map((t) => [t.bend, t]));
  const skip = (def: string, at: number, why: string): void => {
    if (!REPORTING) return;
    for (const m of def.matchAll(/^\(defun (\S+)/gm)) {
      const k = syms.get(m[1]);
      if (k === undefined) continue;
      const { live, ret } = fun_of(k);
      const r = ty_adt(ret)?.k;
      if (r === undefined || !byBend.has(js_tag(r))) continue;
      for (const [, p, A] of live) if (ty_adt(A)?.k === r) recs.push({ at, fn: m[1], text: `declined: parameter ${p}: ${rt.off ?? why}` });
    }
  };
  const flush = (): void => {
    recs.sort((a, b) => a.at - b.at);
    for (const r of recs) report("reuse", r.fn, r.text);
  };

  const fns = new Map<string, ReuseFn>();
  const prefix: string[] = defTexts.map(() => "");
  defTexts.forEach((def, at) => {
    const d = def.search(/^\(defun /m);
    if (d < 0) return;
    if (def.indexOf("\n(defun ", d + 1) >= 0) return skip(def, at, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, at, readBackWhy.unreadable);
    const head = sx_parse(def.slice(0, d));
    const forms = sx_parse(def.slice(d));
    if (forms.length !== 1 || !head.every((f) => typeof f !== "string" && f[0] === "declaim")) return skip(def, at, readBackWhy.notDeclaim);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || !name.startsWith("$") || typeof params === "string") return skip(def, at, readBackWhy.name);
    if (!params.every((p) => typeof p === "string" && !p.startsWith("&"))) return skip(def, at, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, at, readBackWhy.body);
    let ftypes: Sx[] | null = null;
    let ret: Sx | null = null;
    let inline = false;
    for (const f of head as Sx[][]) {
      const spec = f[1];
      if (typeof spec === "string") continue;
      if (spec[0] === "ftype" && spec[2] === name && typeof spec[1] !== "string" && spec[1][0] === "function") {
        const ft = spec[1];
        if (typeof ft[1] !== "string" && ft[1].length === params.length) {
          ftypes = ft[1];
          ret = ft[2];
        }
      }
      if (spec[0] === "inline" && spec.includes(name)) inline = true;
    }
    prefix[at] = def.slice(0, d);
    fns.set(name, { name, params: params as string[], decls, body: rest[0], orig: rest[0], types: ftypes, ret, inline, at });
  });

  const retSym = (f: ReuseFn): string | null => {
    const r = f.ret;
    const s = typeof r === "string" ? r : r && r[0] === "values" && r.length === 3 && r[2] === "&optional" ? r[1] : null;
    return typeof s === "string" && types.has(s) ? types.get(s)!.sym : null;
  };
  const isMake = (e: Sx, S: string): boolean =>
    typeof e !== "string" && e[0] === `make-${S}` && e.length - 1 === types.get(S)!.slots.length;
  const callOf = (e: Sx): ReuseFn | null => {
    if (typeof e === "string" || typeof e[0] !== "string") return null;
    const g = fns.get(e[0]);
    return g && g.params.length === e.length - 1 ? g : null;
  };
  // The forms e ends in, rewritten by fn, through let, let*, progn, if, cond and the.
  const mapEnds = (e: Sx, fn: (x: Sx) => Sx): Sx => {
    if (typeof e === "string" || typeof e[0] !== "string") return fn(e);
    const h = e[0];
    const last = (): Sx => [...e.slice(0, -1), mapEnds(e.at(-1)!, fn)];
    if ((h === "let" || h === "let*") && e.length >= 3 && typeof e[1] !== "string") return last();
    if ((h === "progn" || h === "cl:progn") && e.length >= 2) return last();
    if (h === "if" && e.length === 4) return [h, e[1], mapEnds(e[2], fn), mapEnds(e[3], fn)];
    if (h === "cond" && e.length >= 2 && e.slice(1).every((cl) => typeof cl !== "string" && cl.length >= 2))
      return [h, ...e.slice(1).map((cl) => [...(cl as Sx[]).slice(0, -1), mapEnds((cl as Sx[]).at(-1)!, fn)])];
    if (h === "the" && e.length === 3) return [h, e[1], mapEnds(e[2], fn)];
    return fn(e);
  };
  const endsOf = (e: Sx): Sx[] => {
    const xs: Sx[] = [];
    mapEnds(e, (x) => (xs.push(x), x));
    return xs;
  };

  // The report's candidates of f: the indices of its parameters of a record type S that
  // it reads a field of, where it returns an S and builds one.
  const candidates = (f: ReuseFn): number[] => {
    const S = retSym(f);
    if (!REPORTING || !S || !f.types) return [];
    const builds = sx_has(f.orig, (a) => a === `make-${S}` || (fns.has(a) && retSym(fns.get(a)!) === S));
    if (!builds) return [];
    const reads = (p: string): boolean => {
      const walk = (x: Sx): boolean =>
        typeof x !== "string" && ((x.length === 2 && x[1] === p && types.get(S)!.slots.some((s) => x[0] === `${S}-${s}`)) || x.some(walk));
      return walk(f.orig);
    };
    return f.params.flatMap((p, i) => {
      const t = f.types![i];
      return typeof t === "string" && types.has(t) && types.get(t)!.sym === S && reads(p) ? [i] : [];
    });
  };
  const pname = (f: ReuseFn, i: number): string => reportParam(syms, f.name, i, f.params[i]);
  const declineAll = (why: (f: ReuseFn) => string): void => {
    for (const f of fns.values()) for (const i of candidates(f)) recs.push({ at: f.at, fn: f.name, text: `declined: parameter ${pname(f, i)}: ${why(f)}` });
  };
  if (rt.off) {
    declineAll(() => rt.off!);
    flush();
    return defTexts;
  }

  // Makers of S: functions returning S, not loops, some end of which makes an
  // S or calls a maker of S. Their other ends stay as they are: the twin
  // then returns that value and the cell it was given is dropped.
  const makers = new Map<string, string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns.values()) {
      const S = retSym(f);
      if (!S || makers.has(f.name)) continue;
      if (typeof f.orig !== "string" && f.orig[0] === "cl:prog") continue;
      if (endsOf(f.orig).some((x) => isMake(x, S) || makers.get(callOf(x)?.name ?? "") === S)) {
        makers.set(f.name, S);
        changed = true;
      }
    }
  }
  if (makers.size === 0) {
    declineAll((f) => `no def of this core that is not a loop returns a ${types.get(retSym(f)!)!.bend} it makes`);
    flush();
    return defTexts;
  }

  const want: string[] = [];
  // Fill in cell c of type S where e makes an S; known maps a variable to the
  // slot of c it was read from, so storing it back is skipped.
  const reuseEnd = (S: string, c: string, known: Map<string, string>) => (e: Sx): Sx => {
    if (isMake(e, S)) {
      const { slots } = types.get(S)!;
      const binds: Sx[] = [];
      const sets: Sx[] = [];
      (e as Sx[]).slice(1).forEach((a, i) => {
        if (typeof a === "string" && known.get(a) === slots[i]) return;
        const v = typeof a === "string" ? a : `$u${binds.length}`;
        if (typeof a !== "string") binds.push([v, a]);
        sets.push([`${S}-${slots[i]}`, c], v);
      });
      REUSED.add(S);
      const body: Sx[] = sets.length ? [["setf", ...sets], c] : [c];
      return binds.length ? ["let", binds, ...body] : ["cl:progn", ...body];
    }
    const g = callOf(e);
    if (g && makers.get(g.name) === S) {
      want.push(g.name);
      return [`${g.name}$r`, c, ...(e as Sx[]).slice(1)];
    }
    return e;
  };

  const out = defTexts.slice();
  const show = (name: string, params: string[], decls: Sx[], body: Sx): string =>
    `(defun ${name} (${params.join(" ")})\n` + decls.map((d) => `  ${sx_flat(d)}\n`).join("") + `  ${sx_show(body, 2)})\n`;
  const binders = (x: Sx, m = new Map<string, number>()): Map<string, number> => {
    if (typeof x === "string") return m;
    const h = x[0];
    const add = (v: Sx) => {
      const n = typeof v === "string" ? v : v[0];
      if (typeof n === "string") m.set(n, (m.get(n) ?? 0) + 1);
    };
    if ((h === "let" || h === "let*" || h === "multiple-value-bind" || h === "lambda" || h === "cl:lambda" || h === "cl:prog") && typeof x[1] !== "string")
      (x[1] as Sx[]).forEach(add);
    x.forEach((y) => binders(y, m));
    return m;
  };
  const count = (x: Sx, p: string): number => (typeof x === "string" ? (x === p ? 1 : 0) : x.reduce((n: number, y) => n + count(y, p), 0));

  // Consumers: a parameter p of type S whose every use is an init form
  // (S-slot p) of the let* the body starts with, or an end of the body.
  for (const f of fns.values()) {
    const b = f.body;
    const cands = candidates(f);
    const rec = (i: number, text: string): void => {
      if (cands.includes(i)) recs.push({ at: f.at, fn: f.name, text });
    };
    const no = (i: number, why: string): void => rec(i, `declined: parameter ${pname(f, i)}: ${why}`);
    if (!f.types || typeof b === "string" || b[0] !== "let*" || b.length < 3 || typeof b[1] === "string") {
      for (const i of cands) no(i, "the body does not start by reading its fields in a let");
      continue;
    }
    const binds = b[1] as Sx[];
    let filled: number | null = null;
    for (let i = 0; i < f.params.length; i++) {
      const S0 = f.types[i];
      if (typeof S0 !== "string" || !types.has(S0)) continue;
      const S = types.get(S0)!.sym;
      const p = f.params[i];
      if (filled !== null) {
        no(i, `the def already fills in ${pname(f, filled)}`);
        continue;
      }
      const known = new Map<string, string>();
      let reads = 0;
      for (const bd of binds) {
        if (typeof bd === "string" || bd.length !== 2 || typeof bd[0] !== "string") continue;
        const init = bd[1];
        if (typeof init === "string" || init.length !== 2 || init[1] !== p || typeof init[0] !== "string") continue;
        const slot = types.get(S)!.slots.find((s) => init[0] === `${S}-${s}`);
        if (slot === undefined) continue;
        known.set(bd[0], slot);
        reads++;
      }
      // an end that is p itself, as the Rebuild Pass leaves a record made from p's
      // own slots, is the record that end would fill in with them
      const whole = endsOf(b).filter((x) => x === p).length;
      if (reads === 0) {
        no(i, "no binding at the head of the body reads one of its fields");
        continue;
      }
      if (count(b, p) !== reads + whole) {
        no(i, `it is used other than by reading its fields at the head of the body or being returned whole: ${REPORTING ? reuseStray(b, p, S, types.get(S)!.slots) : ""}`);
        continue;
      }
      // a variable bound again inside the body may no longer hold the slot's value
      const bound = binders(b);
      for (const v of [...known.keys()]) if ((bound.get(v) ?? 0) > 1) known.delete(v);
      const before = sx_flat(b);
      let nb = mapEnds(b, reuseEnd(S, p, known));
      if (sx_flat(nb) === before) {
        no(i, `no end of the body makes a ${types.get(S)!.bend} or calls a def that returns one it makes`);
        continue;
      }
      // a slot read whose value is no longer stored back nor used goes
      if (typeof nb !== "string" && nb[0] === "let*") {
        const all = nb;
        const keep = (all[1] as Sx[]).filter((bd) => typeof bd === "string" || typeof bd[0] !== "string" || !known.has(bd[0]) || count(all, bd[0]) > 1);
        nb = ["let*", keep, ...all.slice(2)];
      }
      f.body = nb;
      out[f.at] = prefix[f.at] + show(f.name, f.params, f.decls, nb);
      REUSE_REPORT.push(`${f.name} ${p}`);
      const twins = endsOf(nb).flatMap((x) => (typeof x !== "string" && typeof x[0] === "string" && x[0].endsWith("$r") && x[1] === p ? [x[0]] : []));
      rec(i, `applied, fills in ${pname(f, i)}${twins.length ? `, handing it to ${[...new Set(twins)].join(", ")}` : ""}`);
      filled = i;
    }
  }
  flush();

  // Twins of the makers asked for, and of the makers they ask for.
  const extra = new Map<number, string>();
  const done = new Set<string>();
  while (want.length > 0) {
    const k = want.shift()!;
    if (done.has(k)) continue;
    done.add(k);
    const g = fns.get(k)!;
    const S = makers.get(k)!;
    const name = `${k}$r`;
    // from the body as emitted: where g fills in its own parameter, its twin fills in $cell
    const body = mapEnds(g.orig, reuseEnd(S, "$cell", new Map()));
    let head = "";
    if (g.types && g.ret) head += `(declaim (ftype (function (${S} ${g.types.map(sx_flat).join(" ")}) ${sx_flat(g.ret)}) ${name}))\n`;
    if (g.inline) head += `(declaim (inline ${name}))\n`;
    extra.set(g.at, head + show(name, ["$cell", ...g.params], g.decls, body));
    REUSE_REPORT.push(name);
  }
  return out.flatMap((t, i) => (extra.has(i) ? [t, extra.get(i)!] : [t]));
}

type PairTwin = { name: string; f: PairFn; head: string; def: string; body: Sx };

// The twins declared inline. A twin of an inline function is inline, as its
// original. A twin of a function refused only as a single-call node of a huge unit
// (TWIN_INLINE) is inline when its own body is within INLINE_MAX and its expansion
// within INLINE_EXP_MAX, and each caller's expansion with it stays within the
// caller's budget: INLINE_EXP_MAX for an inline caller, INLINE_CALLER_MAX for any
// other. Its original is no self or forward callee (NO_INLINE), and every call of
// a twin sits in a caller of the original or a twin of one, defined after it.
// Expansion, as cl_def counts it: the body's characters, plus the cost of each
// call of an inline function. A caller's growth is not passed on to its own
// callers, whose budgets cl_def has spent.
function pairInline(twins: PairTwin[], fns: Map<string, PairFn>, bodies: Map<string, Sx>): Set<string> {
  const inline = new Set<string>();
  const cost = new Map<string, number>(INLINE_COST);
  const added = new Set<string>(); // twins inline beyond cl_def's accounting
  const known = new Set<string>([...fns.keys(), ...twins.map((t) => t.name)]);
  const calls = (body: Sx): string[] =>
    [...sx_flat(body).matchAll(/\((\$[a-z0-9_$]+)(?=[\s)])/g)].map((m) => m[1]).filter((c) => known.has(c));
  const twinCalls = new Map(twins.map((t) => [t.name, calls(t.body)]));
  const sum = (cs: string[], from: Map<string, number>, only?: Set<string>): number =>
    cs.reduce((s, c) => s + (only && !only.has(c) ? 0 : (from.get(c) ?? 0)), 0);
  const twinExp = (t: PairTwin): number => sx_show(t.body, 2).length + sum(twinCalls.get(t.name)!, cost);
  const callers: { cs: string[]; exp: () => number; limit: () => number }[] = [
    ...[...fns.values()].map((f) => {
      const cs = calls(bodies.get(f.name) ?? f.body);
      return { cs, exp: () => (EXP_COST.get(f.name) ?? 0) + sum(cs, cost, added), limit: () => (INLINE_COST.has(f.name) ? INLINE_EXP_MAX : INLINE_CALLER_MAX) };
    }),
    ...twins.map((t) => ({ cs: twinCalls.get(t.name)!, exp: () => twinExp(t), limit: () => (t.f.inline ? INLINE_EXP_MAX : INLINE_CALLER_MAX) })),
  ];
  const order = twins.map((t, i) => [t, i] as const).sort((a, b) => a[0].f.at - b[0].f.at || a[1] - b[1]);
  for (const [t] of order) {
    if (t.f.inline) {
      inline.add(t.name);
      cost.set(t.name, twinExp(t));
      continue;
    }
    if (!TWIN_INLINE.has(t.f.name)) continue;
    const exp = twinExp(t);
    if (sx_show(t.body, 2).length > INLINE_MAX || exp > INLINE_EXP_MAX) continue;
    cost.set(t.name, exp);
    added.add(t.name);
    if (callers.every((c) => !c.cs.includes(t.name) || c.exp() <= c.limit())) inline.add(t.name);
    else {
      cost.delete(t.name);
      added.delete(t.name);
    }
  }
  return inline;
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
      const k = PAIR_TWIN_KINDS.get(twin);
      return k?.rec ? (k.pair ? "pair and record parameters split" : "record parameters split") : "pair parameters split";
    },
  ],
  [
    /^mv(?:[fsx]|r\d+)*$/,
    (twin) => {
      const k = PAIR_TWIN_KINDS.get(twin);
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
  for (const [key, id] of FL.ids) {
    if (key.startsWith("$") && tld_of(key.slice(1))?.$ === "Def") symDef.set(id, key.slice(1));
  }
  const rootReal = fs.realpathSync(ROOT_DIR);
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
  if (!DEBUG) return [POLICY, ``];
  const rt = RUNTIME_PKG!.toUpperCase();
  return [
    POLICY_DEBUG,
    `(eval-when (:compile-toplevel :load-toplevel :execute)`,
    `  (unless (find-symbol "${DEBUG_MARK.toUpperCase()}" "${rt}")`,
    `    (error "bend: ${pkg} was emitted with --debug and its runtime ${RUNTIME_PKG} was not: write it with --runtime <outdir> --runtime-package ${RUNTIME_PKG} --debug")))`,
    ``,
  ];
}

export function configure(o: { runtimePackage?: string; basePackage?: string; iface?: string }): void {
  RUNTIME_PKG = o.runtimePackage ?? null;
  BASE_PKG = o.basePackage ?? null;
  IFACE_DIR = null;
  if (o.iface) ifaceDir(o.iface);
}

export async function emitCl(
  corePath: string,
  outDir: string,
  pkgOverride?: string,
  opts?: { arena?: boolean; report?: readonly string[]; debug?: boolean },
): Promise<{ lispPath: string; exports: string[]; pub: Record<Name, string>; report: string[] }> {
  ARENA = Boolean(opts?.arena);
  DEBUG = Boolean(opts?.debug);
  ARENA_REPORT = [];
  const wanted = opts?.report ?? [];
  for (const p of wanted) if (!(REPORT_PASSES as readonly string[]).includes(p)) die(`unknown pass for the report: ${p} (known: ${REPORT_PASSES.join(", ")})`);
  REPORT = [];
  REPORTING = wanted.length > 0;
  THUNK_WHY = new Map();
  THUNK_WHY_FIRST = new Map();
  const fullPath = path.resolve(corePath);
  const ifaceSource = BASE_SELF ? "Base" : fullPath;
  EXPORTED = EXPORTS ? new Set(EXPORTS[ifaceSource] ?? []) : null;
  ifaceLoad();
  const source = IFACE_DIR ? sourceHash(ifaceSource) : undefined;
  IFACE_EMIT = IFACE_DIR ? { emitter: emitterHash(), imports: new Map(), uses: new Map() } : null;
  ROOT_DIR = path.dirname(fullPath);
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

  FL = file_new(book);
  DEFPARAMS.clear();

  // Collect all public non-IO, non-Base definitions
  // (for Base itself: every function of Base that runs and the runtime does not have)
  const outs = [...new Set(FL.book.order)].filter((k) => {
    const t = tld_of(k);
    if (isExtern(k, "def")) return false;
    if (BASE_SELF) return false;
    if (!done_live(t) || t.b || t.x !== 0) return false;
    if (isIOType(t.T)) return false;
    return true;
  });
  if (BASE_SELF) {
    // the book holds Base and nothing else: its data types, and with --iface every function
    // that runs and the runtime does not have
    for (const k of Object.keys(FL.book.tlds)) {
      const t = FL.book.tlds[k];
      if (t?.$ === "ADT" && t.c.length > 0 && baseData(k, "type")) FL.usedAdts.add(k);
      if (IFACE_DIR && fun_runs(t) && t.x === 0 && !intr_of(k) && !isIOType(t.T)) outs.push(k);
    }
  }

  // Also include all constructors of public ADTs declared in the root module
  for (const k of FL.book.order) {
    const t = tld_of(k);
    if (t?.$ === "ADT" && !t.b && !k.includes(":")) {
      for (const c of t.c) {
        if (!CL_OPTIMIZED[k] && !WORDS[k]) {
          FL.usedCtrs.add(c.k);
        }
      }
    }
  }

  // Standalone, the file carries only what the entry module's public functions reach. With
  // --iface a module's package is the same for every importer, so it keeps every function.
  file_book(IFACE_DIR ? outs : outs.filter((k) => !k.includes(":")));

  // Emit all reachable defs in topological post-order (callees before callers)
  // so SBCL can inline `(declaim (inline ...))` leaf helpers into loops.
  // Visit dependencies of an entire mutual tail-loop SCC together so none of
  // its helpers are defined after a member of the SCC that inlines it.
  const visitedTopo = new Set<Name>();
  const topoOrder: Name[] = [];
  const visitTopo = (k: Name) => {
    if (visitedTopo.has(k) || !FL.srcs.has(k)) return;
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
      if (FL.srcs.has(m)) topoOrder.push(m);
    }
  };
  for (const k of FL.srcs) visitTopo(k);

  const reachableDefs = topoOrder
    .map((k) => [k, tld_of(k)] as [Name, Bend.Def])
    .filter(([, d]) => fun_runs(d));

  // An @unsafe def that may use a non-Data value twice is refused; one of Base's
  // is emitted as a function that signals, so Base still builds.
  DUP_STUBS = new Map();
  for (const [k, d] of reachableDefs) {
    if (d.u !== true || intr_of(k)) continue;
    const why = dup_check(k);
    if (why === null) continue;
    if (d.b === true) DUP_STUBS.set(k, why);
    else die(why);
  }

  F32_WORK = f32Work(reachableDefs.map(([k]) => k));

  const defPos = new Map<Name, number>(reachableDefs.map(([k], i) => [k, i]));
  NO_INLINE = new Set<Name>();
  PAIR_PARTS = new Map();
  RECORD_KINDS = new Map();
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
          if (j >= i) NO_INLINE.add(s.k);
        }
      }
      return false;
    });
  }
  SINGLE_CALL = new Set<Name>();
  if (reachableDefs.length > HUGE_UNIT_DEFS) {
    for (const [k] of reachableDefs) {
      if ((refCount.get(k) ?? 0) < 2) SINGLE_CALL.add(k);
    }
  }

  const updateLazy = (): boolean => {
    let changed = false;
    for (const [d, { params, body }] of ANALYSIS) {
      const old = LAZY.get(d) ?? params.map(() => false);
      const tree = sx_parse(body);
      const now = params.map((q, j) => old[j] || !tree.some((t) => sx_strict(t, q)));
      if (now.some((v, j) => v !== old[j])) changed = true;
      LAZY.set(d, now);
      const fname = name_id("$", d);
      if (loop_of(d).length === 0 && tree.length === 1) {
        const budget = { n: CHEAP_MAX };
        if (cheapSx(tree[0], budget)) CHEAP_DEFS.set(fname, CHEAP_MAX - budget.n);
      }
    }
    ANALYSIS.clear();
    return changed;
  };

  // Emit until the lazy parameters stop changing. A parameter only ever
  // turns lazy, so this ends. Updating after each def lets callees' laziness
  // propagate up topological order in the same round.
  LAZY = new Map();
  THUNKFREE = new Map();
  FORCE_TYPES = new Map();
  CHEAP_DEFS = new Map();
  let rawDefTexts: string[] = [];
  // Each round that changes something turns a parameter lazy, turns one not
  // thunk-free, or drops a def from SINGLE_CALL; CHEAP_DEFS follows from those.
  const paramCount = reachableDefs.reduce((n, [k]) => n + fun_of(k).live.length, 0);
  const maxRounds = Math.max(100, (reachableDefs.length + 2 * paramCount) * 2 + 20);
  for (let round = 0; ; round++) {
    INLINE_COST = new Map();
    EXP_COST = new Map();
    TWIN_INLINE = new Set();
    LITS_TABLES = new Map();
    ANALYSIS = new Map();
    THUNKED = new Map();
    THUNK_WHY = new Map();
    PICK_SEEN = new Map();
    const lastCheap = CHEAP_DEFS;
    CHEAP_DEFS = new Map();
    let changed = false;
    rawDefTexts = [];
    for (const [k] of reachableDefs) {
      const def = cl_def(k);
      if (def) rawDefTexts.push(def);
      if (updateLazy()) changed = true;
    }
    if (CHEAP_DEFS.size !== lastCheap.size || [...CHEAP_DEFS].some(([f, n]) => lastCheap.get(f) !== n)) changed = true;
    // A parameter some call site passed a thunk is no longer thunk-free.
    for (const [k, v] of THUNKED) {
      const tf = THUNKFREE.get(k) ?? [];
      v.forEach((got, i) => {
        if (got && tf[i] !== false) {
          tf[i] = false;
          const first = THUNK_WHY_FIRST.get(k) ?? [];
          first[i] = THUNK_WHY.get(k)?.[i];
          THUNK_WHY_FIRST.set(k, first);
          if (LAZY.get(k)?.[i]) changed = true;
        }
      });
      THUNKFREE.set(k, tf);
    }
    // A single-call helper whose caller is inlined and called from several
    // places is expanded wherever the caller is: it has as many call sites, so
    // it is no table node; it may be inlined too (the next round decides). A
    // caller that is itself single-call does not count, so a chain of table
    // nodes under an inlined function stays out of line.
    for (const k of SINGLE_CALL) {
      const c = lastCaller.get(k);
      if (c !== undefined && (refCount.get(c) ?? 0) >= 2 && INLINE_COST.has(name_id("$", c))) {
        SINGLE_CALL.delete(k);
        changed = true;
      }
    }
    if (!changed) break;
    if (round > maxRounds) die(`lazy parameters did not settle in ${maxRounds} rounds`);
  }
  reportPicks(reachableDefs.map(([k]) => k));
  // Eager arguments: each lazy parameter, thunk-free or not, and why not.
  for (const [k] of reachableDefs) {
    const lz = LAZY.get(k) ?? [];
    fun_of(k).live.forEach(([, p], i) => {
      if (!lz[i]) return;
      const fn = name_id("$", k);
      if (thunkFree(k, i)) return report("eager", fn, `applied, parameter ${p} never holds a thunk`);
      const why =
        openAbi(k)
          ? `parameter ${p} may hold a thunk: with --iface a core of another module may call ${reportRef(fn)} and pass one`
          : (THUNK_WHY.get(k)?.[i] ?? THUNK_WHY_FIRST.get(k)?.[i] ?? `parameter ${p} may hold a thunk: a call passed one`);
      report("eager", fn, `declined: ${why}`);
    });
  }
  const defTexts = forceTypesCl(loopTypesCl(buildCl(reuseCl(pairCl(unwindCl(rebuildCl(peelCl(fwdCl(rawDefTexts)), rebuildCtors()))), reuseTypes(reachableDefs.map(([k]) => k))))));

  // Also ensure any ADT referenced in public wrapper signatures is emitted.
  // (Base has no public functions: a core calls Base's by their own symbols)
  const rootOuts = BASE_SELF ? [] : outs.filter((k) => !k.includes(":"));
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
  const usedAdts = new Set<Name>(FL.usedAdts);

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
  for (const ck of FL.usedCtrs) {
    const ctr = FL.book.ctrs[ck];
    if (ctr && !isExtern(ck, "ctor") && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f] && !RUNTIME_BUILTINS.has(ctr.f)) {
      usedAdts.add(ctr.f);
    }
  }
  for (const adtName of usedAdts) {
    const adt = tld_of(adtName);
    if (adt?.$ === "ADT") {
      for (const c of adt.c) FL.usedCtrs.add(c.k);
    }
  }

  for (const ck of FL.usedCtrs) {
    if (isExtern(ck, "ctor") || isBuiltinCtr(ck) || emittedTags.has(ck)) continue;
    emittedTags.add(ck);

    const ctr = FL.book.ctrs[ck];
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
          return `  (${s.name} ${init}${typeSpec}${REUSED.has(sym) ? "" : " :read-only t"})`;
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
    if (ARENA) {
      let why: string | null = null;
      for (const [, n, A] of live) {
        const w: string | null = why ? null : arenaBar(A, true);
        if (w) why = `parameter ${n} holds ${w}`;
      }
      if (!why) {
        const w = arenaBar(ret, false);
        if (w) why = `the result holds ${w}`;
      }
      ARENA_REPORT.push([k, why]);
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
    BASE_SELF
      ? `;;;; Generated by bend-emit-cl: Base's data types${IFACE_DIR ? " and functions" : ""}, the same to every emitted core. Do not edit; rebuild.`
      : `;;;; Generated by bend-emit-cl from ${path.basename(corePath)}. Do not edit; rebuild.`,
    `(defpackage #:${pkgName}`,
    RUNTIME_PKG ? `  (:use #:cl #:${RUNTIME_PKG})` : `  (:use #:cl)`,
    shadowClause + `  (:export`,
    exportsList,
    `   ))`,
    ``,
    `(in-package #:${pkgName})`,
    ``,
    ...(RUNTIME_PKG ? debugRuntimeCheck(pkgName) : [`; ---- Runtime ----`, clRuntime(), ...(FWD_USED ? [``, CL_FWD_RUNTIME] : []), ``]),
    `; ---- Data Structures ----`,
    ...structLines,
    ...deftypeLines,
    ``,
    ...(LITS_TABLES.size > 0 ? [`; ---- Tables ----`, ...LITS_TABLES.values()] : []),
    `; ---- Compiled Definitions ----`,
    ...originLines(defTexts, origin, origins),
    `; ---- Public Exports ----`,
    ...originLines(pubLines, origin, origins),
  ].join("\n");

  if (IFACE_DIR && (source === undefined || source !== sourceHash(ifaceSource))) {
    die(`${ifaceSource} changed during emit: emit it again`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const lispPath = path.join(path.resolve(outDir), `${stem}.lisp`);
  fs.writeFileSync(lispPath, lisp);
  writeOriginMap(lispPath, pkgName, origins);
  if (IFACE_DIR && IFACE_EMIT && source !== undefined) {
    const st = symtab();
    const iface: Iface = { package: pkgName, source: ifaceSource, fns: {}, ctors: {}, types: {}, pubs: pubName, uses: {} };
    for (const [k] of reachableDefs) {
      const lz = LAZY.get(k) ?? [];
      iface.fns[k] = { sym: name_id("$", k), lazy: fun_of(k).live.map((_, i) => Boolean(lz[i])), f32: F32_WORK.has(k) };
      if (EXPORTED && !EXPORTED.has(k)) iface.fns[k].closed = true;
    }
    for (const from of [...IFACE_EMIT.uses.keys()].sort()) iface.uses[from] = [...IFACE_EMIT.uses.get(from)!].sort();
    for (const k of emittedTags) iface.ctors[k] = st.ctor.get(k) ?? clCtorSym(js_tag(k));
    for (const k of usedAdts) {
      const adt = tld_of(k);
      if (adt?.$ === "ADT" && adt.c.length > 0) iface.types[k] = st.type.get(k) ?? clCtorSym(js_tag(k));
    }
    const imports = [...IFACE_EMIT.imports].map(([source, hash]) => ({ source, hash }));
    imports.sort((a, b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0);
    iface.fingerprint = {
      schema: IFACE_SCHEMA, emitter: IFACE_EMIT.emitter, options: ifaceOptions(BASE_SELF), source, imports,
    };
    // Emitters run side by side and each reads every interface in the directory: the file
    // gets its name only when it is whole.
    const to = path.join(IFACE_DIR, `${pkgName}.iface.json`);
    fs.writeFileSync(`${to}.${process.pid}.tmp`, JSON.stringify(iface, null, 1) + "\n");
    fs.renameSync(`${to}.${process.pid}.tmp`, to);
  }
  const reportOut = reportLines(wanted, origin);
  REPORT = [];
  REPORTING = false;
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
    REPORT.filter((r) => r.pass === p).map((r) => `${p} ${def(r.fn)} [${r.fn}]: ${refs(r.text)}`),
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
  IFACE_EMIT = null;
  ifaceLoad();
  ROOT_DIR = path.dirname(path.resolve(corePath));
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
  FL = file_new(book);
  DEFPARAMS.clear();
  const adts: Record<string, AdtD> = {};
  const tyOf = (A: HTerm | null, depth = 0): Ty => {
    if (depth > 20) return { k: "no", why: "deep" };
    const adt = ty_adt(A);
    if (!adt) return { k: "no", why: A ? Bend.term_wnf(FL.book, A).$ : "null" };
    const xs = adt.x.filter((x) => Bend.term_wnf(FL.book, x).$ !== "Qua");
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
        const q = adt.x.map((x) => Bend.term_wnf(FL.book, x)).find((x) => x.$ === "Qua") as { q: { $: string } } | undefined;
        const p: Ty = { k: "pair", a: tyOf(a, depth + 1), b: tyOf(Bend.term_wnf(FL.book, Bend.App(b, DUMMY)), depth + 1) };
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
  for (const k of new Set(FL.book.order)) {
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
      BASE_PKG = args[++i];
    } else if (a === "--runtime-package") {
      if (i + 1 >= args.length) die("--runtime-package requires an argument");
      RUNTIME_PKG = args[++i];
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
        EXPORTS = JSON.parse(fs.readFileSync(file, "utf8"));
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
    if (!RUNTIME_PKG || pos.length > 0) die("--runtime <outdir> needs --runtime-package <pkg> and no core");
    DEBUG = debug;
    fs.mkdirSync(runtimeOut, { recursive: true });
    const file = path.join(path.resolve(runtimeOut), "runtime.lisp");
    fs.writeFileSync(file, runtimeFile(RUNTIME_PKG));
    writeOriginMap(file, RUNTIME_PKG, new Map());
    console.log(`wrote ${file}`);
    process.exit(0);
  }
  if (baseOut !== undefined) {
    if (!BASE_PKG || !IFACE_DIR || pos.length > 0) die("--base <outdir> needs --base-package <pkg>, --iface <dir> and no core");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-base-"));
    fs.writeFileSync(path.join(tmp, "base.bend"), "import Base\n");
    BASE_SELF = true;
    try {
      const res = await emitCl(path.join(tmp, "base.bend"), baseOut, BASE_PKG, { debug });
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
      console.log(`arena: ${ARENA_REPORT.filter(([, why]) => !why).length} of ${ARENA_REPORT.length} public functions`);
      for (const [k, why] of ARENA_REPORT) if (why) console.log(`arena: ${k} stays on the heap: ${why}`);
    }
    for (const l of res.report) console.log(l);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
