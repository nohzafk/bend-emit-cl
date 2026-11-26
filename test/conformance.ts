#!/usr/bin/env bun
// conform: the emitted Lisp of a core against bend's native build of the same core,
// on the same generated inputs.
//
//   bun test/conformance.ts <dir/core.bend> [--cases N] [--seed S] [--keep] [--timeout S] [--fn-timeout S] [--budget S] [--case-jobs N] [--modules <dir>] [--no-record] [--variant <json>] [--debug]
//
// With --modules, the core is tested as emitted in the image at <dir>. NAMES.json
// gives its package and the files to load, in order through the core itself.
//
// For every public function of the core whose parameters and result are data
// the harness can build and print (Nat, U32, Char, Bool, String, Cmp, F32,
// lists, pairs, and data types made of those), it generates N inputs from a
// seeded generator (a function with no parameters: one call) and writes them twice:
//   <dir>/_conform_<pid>_<rand>.bend
//                         main() -> Out{[f(x1), ...], ...}, built with `bend -o`
//                         and run; in the core's directory so its imports resolve,
//                         under a name of this run's own so runs on one directory at
//                         once do not overwrite each other's
//   <tmp>/conform.lisp    the same calls on the emitted package, printed in
//                         bend's own output format by a printer that reads the
//                         result's type
// The printed values are compared byte for byte. Differences are reported per
// function, with the input that produced them. A differing answer containing a
// non-scalar character escape is counted as not a character only when the rest agrees,
// or the Lisp rejects the character code itself.
//
// The reference is bend's native build: strict, with a Nat cap of 2^48-1, the semantics
// the emitter promises. `bend <file>` (the checker's normalizer: by need, Nats unary and
// unbounded) is not asked. The whole file is built and run once; if that fails, each
// function alone; the cases of a function that fails alone are each asked alone when
// they are compared (the witness). Each run is split into drivers of up to 200 result
// fields, and further where the build names an arity over 247. A build that fails does not
// fail the run: for the whole file, the functions are built one by one; for one function,
// its cases are not run, and a line names it.
// A run is limited to 10 s for the whole file, --fn-timeout (10 s) for one function and
// 5 s for one case; --timeout (120 s) limits each build and the Lisp lane's run. When the
// reference has a value and the Lisp times out, the Lisp gets one retry of 10 s for that
// case alone.
//
// A failing function leaves a record: for each kind of failure (bend against the Lisp or
// a case the Lisp lane cannot run), its first failing case, shrunk to a local minimum,
// is written to test/repros/<name>/ with a copy of the core.
// With --no-record, a failure is named (NOT RECORDED <kind> <function>) and not
// shrunk or written. With --variant <json>, a record holds that JSON as its "variant": the
// template, settings and seed of a generated core (test/variants.ts).
//
//   bun test/conformance.ts --repro <record dir>
// runs a record's shrunk case again on its two lanes: exit 1 while it still fails, 0 once
// they agree, 2 when bend cannot run it.
//
// Exit 0: no failing cases. Exit 1: a difference, a lane failed, or no
// function could be compared. The last line, `summary …`, counts what was
// compared and what was skipped or not run; test.sh adds those lines up.

import { compareAnswer, decideAnswer, type Limit, printedLiteral } from "./conformance-answer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "./setup-env.ts";
import { NAMES_FILE, configure, describe, emitCl, type AdtD, type CtorD, type FnD, type Names, type Ty } from "../src/emit-cl.ts";
import { emittedFrames, readMap, readMaps, type OriginMap } from "../src/backtrace.ts";
import * as Bend from "../vendor/bend/bend2/bend.ts";

const ROOT = path.resolve(import.meta.dir, "..");
// bend: $BEND, else the toolchain of the version in BEND_VERSION, else bend on PATH
const BEND = (() => {
  if (process.env.BEND) return process.env.BEND;
  const ver = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
  const toolchain = path.join(os.homedir(), `projects/.toolchains/bend-${ver}/bin/bend`);
  if (fs.existsSync(toolchain)) return toolchain;
  const onPath = Bun.which("bend");
  if (onPath) return onPath;
  throw new Error(`bend not found (set BEND or install bend ${ver})`);
})();
const SBCL = (() => {
  const r = Bun.spawnSync(["sh", path.join(ROOT, "tools", "check-sbcl.sh")], { stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(1);
  return r.stdout.toString().trim();
})();
let PKG = "conform.core";

// ---- arguments ----
const argv = process.argv.slice(2);
let corePath = "";
let N = 20;
let SEED = 1;
let KEEP = false;
let TIMEOUT = 120_000;
let FN_TIMEOUT = 10_000;
let CASE_JOBS = 4;
// --budget S: what the run may spend looking for reference answers. Each child has a limit of its
// own, but a file whose functions bend's native build cannot finish pays a function's limit and its
// cases' limits for every one of them, and the sum has no bound. Once S seconds have passed since the
// start, no further function is given to the native build alone and no further witness is asked of
// it: those cases are not run, and are counted as such. What already has an answer is compared.
let BUDGET = Infinity;
const STARTED = Date.now();
const spent = (): boolean => Date.now() - STARTED > BUDGET;
let pastBudget = 0; // functions the native build was not given alone
let unasked = 0; // witnesses the native build was not asked for
// the limits of a run of the native build (not of its build, which --timeout limits)
const FILE_TIMEOUT = 10_000;
const CASE_TIMEOUT = 5_000;
const CASE_SECS = 2; // one Lisp call; a call over it prints <lisp: timeout>
const RETRY_SECS = 10;
let MODULES = ""; // a directory of emitted packages, one per core
let REPRO = ""; // a record directory to run again
let NO_RECORD = false; // name each failure, record none
let VARIANT: unknown = null; // the generated core's template, settings and seed, kept in its records
let DEBUG = false; // emit with --debug; a Lisp failure is shown with its backtrace, translated to Bend
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--cases") N = Number(argv[++i]);
  else if (a === "--seed") SEED = Number(argv[++i]);
  else if (a === "--keep") KEEP = true;
  else if (a === "--timeout") TIMEOUT = Number(argv[++i]) * 1000;
  else if (a === "--fn-timeout") FN_TIMEOUT = Number(argv[++i]) * 1000;
  else if (a === "--case-jobs") CASE_JOBS = Number(argv[++i]);
  else if (a === "--budget") BUDGET = Number(argv[++i]) * 1000;
  else if (a === "--modules") MODULES = path.resolve(argv[++i]);
  else if (a === "--repro") REPRO = path.resolve(argv[++i]);
  else if (a === "--no-record") NO_RECORD = true;
  else if (a === "--variant") VARIANT = JSON.parse(argv[++i]);
  else if (a === "--debug") DEBUG = true;
  else corePath = a;
}
if (!Number.isFinite(FN_TIMEOUT) || FN_TIMEOUT < 1 || !Number.isSafeInteger(CASE_JOBS) || CASE_JOBS < 1) {
  console.error("--fn-timeout requires a positive number of seconds (at least 0.001); --case-jobs requires a positive integer");
  process.exit(2);
}
// --repro: the record says the core, the function, its lanes and its case
type Kind = "diff" | "lisp-fail";
type ReproRecord = {
  core: string; // relative to the record when selfContained, else the original path
  selfContained: boolean;
  modules: string | null;
  function: string;
  kind: Kind;
  seed: number;
  cases: number;
  input: { original: CaseRec; shrunk: CaseRec };
};
// values: the arguments as JSON (toJson); bend: the arguments as bend source; bendCall and
// lisp: the call as each driver wrote it
type CaseRec = { values: unknown[]; bend: string; bendCall: string; lisp: string };
let record: ReproRecord | null = null;
if (REPRO) {
  record = JSON.parse(fs.readFileSync(path.join(REPRO, "record.json"), "utf8")) as ReproRecord;
  corePath = record.selfContained ? path.join(REPRO, record.core) : record.core;
  MODULES = record.modules ?? "";
  SEED = record.seed;
  N = record.cases;
}
if (!corePath) {
  console.error("usage: bun test/conformance.ts <dir/core.bend> [--cases N] [--seed S] [--keep] [--timeout S] [--fn-timeout S] [--budget S] [--case-jobs N] [--modules <dir>] [--no-record] [--variant <json>] [--debug] | --repro <record dir>");
  process.exit(2);
}
corePath = path.resolve(corePath);
const coreDir = path.dirname(corePath);
const coreFile = path.basename(corePath);

// ---- the core's functions and data ----
// With --modules: the core's package and public names, and the files to load, every file up
// to the core's own, from NAMES.json.
let modulePubs: Record<string, string> | null = null;
let moduleFiles: string[] = [];
if (MODULES) {
  if (!fs.existsSync(path.join(MODULES, NAMES_FILE))) {
    console.error(`--modules: ${MODULES} has no ${NAMES_FILE}`);
    process.exit(2);
  }
  const names = JSON.parse(fs.readFileSync(path.join(MODULES, NAMES_FILE), "utf8")) as Names;
  const at = names.modules.findIndex((m) => m.source === corePath);
  if (at < 0) {
    console.error(`${corePath} is not among the modules of the image in ${MODULES}`);
    process.exit(2);
  }
  const own = names.modules[at]!;
  configure({ names: MODULES });
  PKG = own.package;
  modulePubs = own.pubs;
  moduleFiles = [names.runtime.file, ...names.modules.slice(0, at + 1).map((m) => m.file)].map((f) => f.replace(/\.lisp$/, ""));
}
const { fns, adts } = await describe(corePath);
// A symbol the emitter gave: in the core's package, unless it names its own.
const q = (sym: string, form: (name: string) => string = (name) => name): string => {
  const i = sym.indexOf("::");
  return i >= 0 ? `${sym.slice(0, i)}::${form(sym.slice(i + 2))}` : `${PKG}::${form(sym)}`;
};

// A type declared `is Type` holds values used at most once; one declared `is Data` may
// be copied. Bend's book says which: the kind its declaration ends in.
const book = Bend.book_nil();
await Bend.book_load(book, corePath, "", new Map());
const typeKinded = new Map<string, boolean>();
function adtIsType(key: string): boolean {
  let k = typeKinded.get(key);
  if (k === undefined) {
    const kind = Bend.term_wnf(book, Bend.tele_unbind(book, book.tlds[key].T).ret);
    const g = kind.$ === "Typ" ? Bend.term_wnf(book, kind.g) : null;
    k = g?.$ === "Qua" && g.q.$ === "Lone";
    typeKinded.set(key, k);
  }
  return k;
}
// A value of Type kind: a linear pair, a record of a type declared `is Type`, or a
// list or Maybe of such values. When a quantity is unavailable, use &1 for Type
// arguments (which cannot be used at &2), and &2 for Data arguments.
function isTy(t: Ty): boolean {
  switch (t.k) {
    case "pair": return !!t.lin;
    case "list": return isTy(t.e);
    case "adt": {
      const d = adts[t.id];
      return d.args.length ? d.args.some(isTy) : adtIsType(d.key);
    }
    default: return false;
  }
}
const qty = (t: Ty) => (isTy(t) ? "&1" : "&2");

// describe gives F32 as a type it does not describe; the harness builds and prints it
const isF32 = (t: Ty): boolean => t.k === "no" && t.why === "F32";

function supported(t: Ty, seen = new Set<string>()): boolean {
  switch (t.k) {
    case "no":
      return isF32(t);
    case "list":
      return supported(t.e, seen);
    case "pair":
      return supported(t.a, seen) && supported(t.b, seen);
    case "adt": {
      if (seen.has(t.id)) return true;
      seen.add(t.id);
      const d = adts[t.id];
      if (d.args.length > 0 && d.key !== "Maybe") return false;
      return d.ctors.length > 0 && d.ctors.every((c) => c.fields.every((f) => supported(f.ty, seen)));
    }
    default:
      return true;
  }
}

// A fixture leaves a function out of the comparison, and says why, with a line
//   # conformance: skip <def> [<def> ...] -- <why>
// The function is counted as skipped, with that reason.
const SKIP = new Map<string, string>();
for (const line of fs.readFileSync(corePath, "utf8").split("\n")) {
  const m = /^#\s*conformance:\s*skip\s+(.*?)\s+--\s+(.+)$/.exec(line.trim());
  if (!m) continue;
  for (const k of m[1].split(/\s+/).filter(Boolean)) {
    if (!fns.some((f) => f.key === k)) {
      console.error(`${corePath}: "# conformance: skip" names ${k}, which is not a public function of the core`);
      process.exit(1);
    }
    SKIP.set(k, `skipped by the fixture: ${m[2].trim()}`);
  }
}

const skipped: { fn: string; why: string }[] = [];
const tested: FnD[] = [];
for (const f of fns) {
  if (SKIP.has(f.key)) skipped.push({ fn: f.key, why: SKIP.get(f.key)! });
  else if (f.erased > 0) skipped.push({ fn: f.key, why: "erased parameters" });
  else if (![...f.params.map((p) => p.ty), f.ret].every((t) => supported(t))) skipped.push({ fn: f.key, why: "a type the harness cannot build or print" });
  else tested.push(f);
}
// --repro: the record's function alone, skipped by the fixture or not
if (record) {
  const f = fns.find((g) => g.key === record!.function);
  if (!f || f.erased > 0 || ![...f.params.map((p) => p.ty), f.ret].every((t) => supported(t))) {
    console.error(`${corePath}: ${record.function} is not a function the harness can compare`);
    process.exit(2);
  }
  tested.splice(0, tested.length, f);
}

// Whether a type holds an F32 anywhere: its driver builds F32 arguments from their bits.
function hasF32(t: Ty, seen = new Set<string>()): boolean {
  switch (t.k) {
    case "no": return isF32(t);
    case "list": return hasF32(t.e, seen);
    case "pair": return hasF32(t.a, seen) || hasF32(t.b, seen);
    case "adt": {
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      return adts[t.id].ctors.some((c) => c.fields.some((f) => hasF32(f.ty, seen)));
    }
    default: return false;
  }
}
const nativeFn = (f: FnD): boolean => [...f.params.map((p) => p.ty), f.ret].some((t) => hasF32(t));

// ---- names in Bend source ----
const mods = new Map<string, string>();
function qual(key: string, base: boolean): string {
  const i = key.indexOf(":");
  if (i >= 0) {
    const m = key.slice(0, i);
    if (!mods.has(m)) mods.set(m, `M${mods.size}`);
    return `${mods.get(m)}.${key.slice(i + 1)}`;
  }
  return base ? key : `K.${key}`;
}

function bty(t: Ty): string {
  switch (t.k) {
    case "nat": return "Nat";
    case "u32": return "U32";
    case "char": return "Char";
    case "bool": return "Bool";
    case "string": return "String";
    case "cmp": return "Cmp";
    case "list": return `List<${t.qty ?? qty(t.e)}, ${bty(t.e)}>`;
    case "pair":
      // & is right-associative: a linear pair on the left needs parentheses
      if (t.lin) return `${t.a.k === "pair" && t.a.lin ? `(${bty(t.a)})` : bty(t.a)} & ${bty(t.b)}`;
      return `+Sigma<${bty(t.a)}, _ => ${bty(t.b)}>`;
    case "adt": {
      const d = adts[t.id];
      const n = qual(d.key, d.base);
      const args = d.args.map(bty);
      if (d.quantities) {
        for (const { index, value } of d.quantities) args.splice(index, 0, value);
      } else if (args.length) args.unshift(d.args.some(isTy) ? "&1" : "&2");
      return args.length ? `${n}<${args.join(", ")}>` : n;
    }
    case "no":
      if (isF32(t)) return "F32";
      throw new Error("unsupported type");
  }
}

// A result is collected in Out, which is Type: it holds a result of any kind as it is,
// a linear pair or a record of a type declared `is Type` included, and bend prints
// each one whole. Every call is written with its own arguments, so no Type value is
// shared between calls.

// ---- generated values ----
let rs = SEED >>> 0 || 1;
function rnd(): number {
  rs = (rs + 0x6d2b79f5) >>> 0;
  let t = rs;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
const below = (n: number) => Math.floor(rnd() * n);

const NATS = () => (rnd() < 0.7 ? below(6) : rnd() < 0.7 ? below(40) : pick([100, 255, 256, 1000, 65535]));
const U32S = () => (rnd() < 0.6 ? below(6) : pick([10, 13, 32, 44, 65, 255, 256, 65535, 2 ** 31, 2 ** 32 - 1]));
// Characters printed the same way in a string and in a character literal.
const CHARS = ["a", "b", "z", "A", "0", "9", " ", ",", ":", ";", "-", "_", "{", "}", "[", "]", "/", "é", "ß", "中", "😀", "\n", "\r", "\t", "\"", "\\", "\u0001"];
const CHARS_C = CHARS.filter((c) => c !== "\"" && c !== "\\");
// An F32 is generated as its bits, which say it exactly: NaNs, -0 and subnormals too.
const f32Bits = (x: number): number => {
  const v = new DataView(new ArrayBuffer(4));
  v.setFloat32(0, x);
  return v.getUint32(0);
};
const F32_SPECIAL = [
  0, 0x80000000, // 0, -0
  0x7fc00000, 0x7f800001, 0xffc00000, // quiet NaN, signalling NaN, negative NaN
  0x7f800000, 0xff800000, // inf, -inf
  0x00000001, 0x007fffff, 0x80000001, 0x00800000, // subnormals, the smallest normal
  0x7f7fffff, 0xff7fffff, // the largest finite, both signs
];
// doubles that round when stored as F32, very large and very small ones among them
const F32_ROUNDED = [0.1, -0.1, 1 / 3, 2 / 3, 0.3, 16777217, -16777219, Math.PI, Math.E, 1e-40, -1e-42, 1e30, 3.4e38, 1e-7, 2.5e-3, 123456.789, 1e21, 1e-6];
const F32S = () =>
  rnd() < 0.3
    ? pick(F32_SPECIAL)
    : rnd() < 0.4
      ? f32Bits(pick(F32_ROUNDED))
      : f32Bits(rnd() < 0.5 ? below(11) - 5 : rnd() < 0.5 ? (below(41) - 20) / 4 : (rnd() - 0.5) * 2 ** below(40));

type V =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "list"; xs: V[] }
  | { t: "pair"; a: V; b: V }
  | { t: "cmp"; v: "LT" | "EQ" | "GT" }
  | { t: "ctr"; c: CtorD; xs: V[] };

function weight(t: Ty, seen = new Set<string>()): number {
  if (t.k === "list") return 1;
  if (t.k === "pair") return weight(t.a, seen) + weight(t.b, seen);
  if (t.k !== "adt") return 0;
  return 1;
}

// A fixture states the Nats its functions are meant for with a line
//   # conformance: nat-max <N> [<def> ...]
// (no def named: every function of the core). A generated Nat above N becomes N;
// the generator draws the same random numbers either way, so a cap on one
// function leaves every other function's inputs as they were.
const NAT_MAX = new Map<string, number>();
for (const line of fs.readFileSync(corePath, "utf8").split("\n")) {
  const m = /^#\s*conformance:\s*nat-max\s+(\d+)\s*(.*)$/.exec(line.trim());
  if (!m) continue;
  const names = m[2].split(/\s+/).filter(Boolean);
  for (const k of names.length ? names : ["*"]) NAT_MAX.set(k, Number(m[1]));
}
for (const k of NAT_MAX.keys()) {
  if (k !== "*" && !fns.some((f) => f.key === k)) {
    console.error(`${corePath}: "# conformance: nat-max" names ${k}, which is not a public function of the core`);
    process.exit(1);
  }
}
let natCap = Infinity;

// A Nat parameter that counts rounds (FnD.params[i].counts: the function recurses on its
// predecessor) is at most COUNT_MAX: it is a number of rounds, or a depth with 2^n work, so
// 65535 is a run no lane finishes, and 2^12 rounds is instant on every lane. A nat-max line
// that names the function replaces this cap; the line for every function does not.
const COUNT_MAX = 12;
const countCap = (f: FnD): number => (NAT_MAX.has(f.key) ? Infinity : COUNT_MAX);

function gen(t: Ty, depth: number): V {
  switch (t.k) {
    case "nat": return { t: "num", v: Math.min(NATS(), natCap) };
    case "u32": return { t: "num", v: U32S() };
    case "char": return { t: "num", v: pick(CHARS_C).codePointAt(0)! };
    case "bool": return { t: "bool", v: rnd() < 0.5 };
    case "cmp": return { t: "cmp", v: pick(["LT", "EQ", "GT"] as const) };
    case "string": {
      const n = depth <= 0 ? below(2) : pick([0, 1, 2, 3, 5, 8]);
      let s = "";
      for (let i = 0; i < n; i++) s += pick(CHARS);
      return { t: "str", v: s };
    }
    case "list": {
      const n = depth <= 0 ? 0 : pick([0, 1, 1, 2, 3, 4]);
      return { t: "list", xs: Array.from({ length: n }, () => gen(t.e, depth - 1)) };
    }
    case "pair": return { t: "pair", a: gen(t.a, depth - 1), b: gen(t.b, depth - 1) };
    case "no":
      if (isF32(t)) return { t: "num", v: F32S() };
      throw new Error("unsupported type");
    case "adt": {
      const d = adts[t.id];
      let cs = d.ctors;
      if (depth <= 0) {
        const w = (c: CtorD) => c.fields.reduce((s, f) => s + weight(f.ty), 0);
        const min = Math.min(...cs.map(w));
        cs = cs.filter((c) => w(c) === min);
      }
      const c = pick(cs);
      return { t: "ctr", c, xs: c.fields.map((f) => gen(f.ty, depth - 1)) };
    }
  }
}

// A value as JSON, and back: a constructor is written as its key, and read back by the
// type it is a value of. An F32 is its bits.
function toJson(v: V): unknown {
  switch (v.t) {
    case "list": return { t: "list", xs: v.xs.map(toJson) };
    case "pair": return { t: "pair", a: toJson(v.a), b: toJson(v.b) };
    case "ctr": return { t: "ctr", c: v.c.key, xs: v.xs.map(toJson) };
    default: return v;
  }
}
function fromJson(t: Ty, j: any): V {
  switch (t.k) {
    case "list": return { t: "list", xs: j.xs.map((x: unknown) => fromJson(t.e, x)) };
    case "pair": return { t: "pair", a: fromJson(t.a, j.a), b: fromJson(t.b, j.b) };
    case "adt": {
      const c = adts[t.id].ctors.find((c) => c.key === j.c);
      if (!c) throw new Error(`no constructor ${j.c} in ${adts[t.id].key}`);
      return { t: "ctr", c, xs: j.xs.map((x: unknown, i: number) => fromJson(c.fields[i].ty, x)) };
    }
    default: return j as V;
  }
}

// ---- shrinking ----
// One step smaller, every way, keeping the type and the generator's domain: numbers
// toward 0, a Char toward the first of the generator's characters, a list or string
// with elements left out or made smaller, a pair or constructor with a smaller part, a
// constructor replaced by a part of its own type or by the least value of a constructor
// with fewer fields. Each candidate is strictly smaller, so steps end.
const ints = (x: number): number[] => {
  const out: number[] = [];
  for (let d = x; d >= 1; d = Math.floor(d / 2)) if (!out.includes(x - d)) out.push(x - d);
  return out;
};
const tyEq = (a: Ty, b: Ty) => JSON.stringify(a) === JSON.stringify(b);
const fieldsWeight = (c: CtorD) => c.fields.reduce((s, f) => s + weight(f.ty), 0);
// the least value of a type, or null where it has none within a few levels
function least(t: Ty, depth = 4): V | null {
  switch (t.k) {
    case "nat": case "u32": return { t: "num", v: 0 };
    case "char": return { t: "num", v: CHARS_C[0].codePointAt(0)! };
    case "bool": return { t: "bool", v: false };
    case "cmp": return { t: "cmp", v: "LT" };
    case "string": return { t: "str", v: "" };
    case "list": return { t: "list", xs: [] };
    case "pair": {
      const a = least(t.a, depth - 1);
      const b = least(t.b, depth - 1);
      return a && b ? { t: "pair", a, b } : null;
    }
    case "no": return isF32(t) ? { t: "num", v: 0 } : null;
    case "adt": {
      if (depth <= 0) return null;
      const cs = [...adts[t.id].ctors].sort((x, y) => fieldsWeight(x) - fieldsWeight(y) || x.fields.length - y.fields.length);
      for (const c of cs) {
        const xs = c.fields.map((f) => least(f.ty, depth - 1));
        if (xs.every(Boolean)) return { t: "ctr", c, xs: xs as V[] };
      }
      return null;
    }
  }
}
function shrinkV(t: Ty, v: V): V[] {
  switch (t.k) {
    case "nat": case "u32": return ints((v as any).v).map((n) => ({ t: "num", v: n }));
    case "no": return isF32(t) ? ints((v as any).v).map((n) => ({ t: "num", v: n })) : [];
    case "char": {
      const codes = CHARS_C.map((c) => c.codePointAt(0)!);
      const at = codes.indexOf((v as any).v);
      return (at < 0 ? [codes[0]] : codes.slice(0, at)).map((n) => ({ t: "num", v: n }));
    }
    case "bool": return (v as any).v ? [{ t: "bool", v: false }] : [];
    case "cmp": {
      const order = ["LT", "EQ", "GT"] as const;
      return order.slice(0, order.indexOf((v as any).v)).map((c) => ({ t: "cmp", v: c }));
    }
    case "string": {
      const cs = [...(v as any).v as string];
      const out: string[] = [];
      if (cs.length) out.push("");
      if (cs.length > 2) out.push(cs.slice(cs.length >> 1).join(""), cs.slice(0, cs.length >> 1).join(""));
      for (let i = 0; i < cs.length; i++) out.push([...cs.slice(0, i), ...cs.slice(i + 1)].join(""));
      for (let i = 0; i < cs.length; i++) if (cs[i] !== CHARS[0]) out.push([...cs.slice(0, i), CHARS[0], ...cs.slice(i + 1)].join(""));
      return out.map((s) => ({ t: "str", v: s }));
    }
    case "list": {
      const xs = (v as Extract<V, { t: "list" }>).xs;
      const out: V[][] = [];
      if (xs.length) out.push([]);
      if (xs.length > 2) out.push(xs.slice(xs.length >> 1), xs.slice(0, xs.length >> 1));
      for (let i = 0; i < xs.length; i++) out.push([...xs.slice(0, i), ...xs.slice(i + 1)]);
      for (let i = 0; i < xs.length; i++) for (const y of shrinkV(t.e, xs[i])) out.push([...xs.slice(0, i), y, ...xs.slice(i + 1)]);
      return out.map((ys) => ({ t: "list", xs: ys }));
    }
    case "pair": {
      const { a, b } = v as Extract<V, { t: "pair" }>;
      return [...shrinkV(t.a, a).map((x): V => ({ t: "pair", a: x, b })), ...shrinkV(t.b, b).map((y): V => ({ t: "pair", a, b: y }))];
    }
    case "adt": {
      const { c, xs } = v as Extract<V, { t: "ctr" }>;
      const out: V[] = [];
      c.fields.forEach((f, i) => tyEq(f.ty, t) && out.push(xs[i]));
      for (const d of adts[t.id].ctors) {
        // smaller: fewer fields of list or data type, or as many and fewer fields
        const [wd, wc] = [fieldsWeight(d), fieldsWeight(c)];
        if (!(wd < wc || (wd === wc && d.fields.length < c.fields.length))) continue;
        const ys = d.fields.map((f) => least(f.ty));
        if (ys.every(Boolean)) out.push({ t: "ctr", c: d, xs: ys as V[] });
      }
      c.fields.forEach((f, i) => {
        for (const y of shrinkV(f.ty, xs[i])) out.push({ t: "ctr", c, xs: [...xs.slice(0, i), y, ...xs.slice(i + 1)] });
      });
      return out;
    }
  }
}
// Every argument list one step smaller than vs, each once.
function shrinkArgs(f: FnD, vs: V[]): V[][] {
  const seen = new Set<string>();
  const out: V[][] = [];
  f.params.forEach((p, i) => {
    for (const x of shrinkV(p.ty, vs[i])) {
      const ws = [...vs.slice(0, i), x, ...vs.slice(i + 1)];
      const k = JSON.stringify(ws.map(toJson));
      if (!seen.has(k)) {
        seen.add(k);
        out.push(ws);
      }
    }
  });
  return out;
}

// ---- values as Bend source ----
function escChar(ch: string, q: string): string {
  const c = ch.codePointAt(0)!;
  if (ch === "\\") return "\\\\";
  if (ch === q) return "\\" + q;
  if (c === 10) return "\\n";
  if (c === 13) return "\\r";
  if (c === 9) return "\\t";
  if (c < 32) return `\\u{${c.toString(16)}}`;
  return ch;
}
const escStr = (s: string, q: string) => [...s].map((ch) => escChar(ch, q)).join("");

function bval(t: Ty, v: V): string {
  switch (t.k) {
    case "nat": return `${(v as any).v}n`;
    case "u32": return `${(v as any).v}`;
    case "char": return `'${escStr(String.fromCodePoint((v as any).v), "'")}'`;
    case "bool": return (v as any).v ? "True{}" : "False{}";
    case "cmp": return `${(v as any).v}{}`;
    case "string": return `"${escStr((v as any).v, "\"")}"`;
    case "list": return `[${(v as any).xs.map((x: V) => bval(t.e, x)).join(", ")}]`;
    case "pair": return `(${bval(t.a, (v as any).a)}, ${bval(t.b, (v as any).b)})`;
    case "adt": {
      const d = adts[t.id];
      const { c, xs } = v as Extract<V, { t: "ctr" }>;
      return `${qual(c.key, d.base)}{${xs.map((x, i) => bval(c.fields[i].ty, x)).join(", ")}}`;
    }
    case "no":
      if (isF32(t)) return `f32_of_bits(${(v as any).v})`;
      throw new Error("unsupported type");
  }
}

// ---- values as Lisp source ----
const P = `${PKG}::`;
function lval(t: Ty, v: V): string {
  switch (t.k) {
    case "nat":
    case "u32":
    case "char": return `${(v as any).v}`;
    case "bool": return (v as any).v ? "t" : "nil";
    case "cmp": return `${P}+${(v as any).v.toLowerCase()}+`;
    case "string": return `(str '(${[...(v as any).v].map((c: string) => c.codePointAt(0)).join(" ")}))`;
    case "list": return `(list ${(v as any).xs.map((x: V) => lval(t.e, x)).join(" ")})`;
    case "pair": return `(${P}make-tuple ${lval(t.a, (v as any).a)} ${lval(t.b, (v as any).b)})`;
    case "adt": {
      const { c, xs } = v as Extract<V, { t: "ctr" }>;
      return c.fields.length === 0
        ? q(c.sym, (n) => `+${n}+`)
        : `(${q(c.sym, (n) => `make-${n}`)} ${xs.map((x, i) => lval(c.fields[i].ty, x)).join(" ")})`;
    }
    case "no":
      if (isF32(t)) return `(${P}f32-from-bits ${(v as any).v})`;
      throw new Error("unsupported type");
  }
}

// Type descriptors read by the Lisp printer.
function ldesc(t: Ty): string {
  switch (t.k) {
    case "list": return `(:list ${ldesc(t.e)})`;
    case "pair": return `(:pair ${ldesc(t.a)} ${ldesc(t.b)})`;
    case "adt": return `(:adt ${JSON.stringify(t.id)})`;
    case "no": return isF32(t) ? "(:f32)" : "(:no)";
    default: return `(:${t.k})`;
  }
}

// ---- the emitted package ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "conform-"));
const { lispPath, pub } = modulePubs ? { lispPath: "", pub: modulePubs } : DEBUG ? await emitCl(corePath, tmp, PKG, { debug: true }) : await emitCl(corePath, tmp, PKG);
// --debug: the origin maps of the Lisp lane, the module directory's with --modules
const MAPS: OriginMap[] = !DEBUG ? [] : MODULES ? readMaps(MODULES) : [readMap(lispPath.replace(/\.lisp$/, ".map.json"))];

// ---- the cases ----
type Case = { bend: string; lisp: string; input: string; vs: V[] };
function mkCase(f: FnD, vs: V[]): Case {
  const bargs = f.params.map((p, j) => bval(p.ty, vs[j]));
  const head = bargs.slice(0, f.declared).join(", ");
  const rest = bargs.slice(f.declared).map((a) => `(${a})`).join("");
  return {
    bend: `${qual(f.key, false)}(${head})${rest}`,
    lisp: `(${P}${pub[f.key] ?? f.pub} ${f.params.map((p, j) => lval(p.ty, vs[j])).join(" ")})`,
    input: bargs.join(", "),
    vs,
  };
}
const cases = new Map<string, Case[]>();
for (const f of tested) {
  if (record) {
    cases.set(f.key, [mkCase(f, record.input.shrunk.values.map((j, i) => fromJson(f.params[i].ty, j)))]);
    continue;
  }
  const cs: Case[] = [];
  natCap = NAT_MAX.get(f.key) ?? NAT_MAX.get("*") ?? Infinity;
  // a function with no parameters answers the same each call: it is called once
  for (let i = 0; i < (f.params.length ? N : 1); i++) {
    const depth = 1 + (i % 4);
    cs.push(mkCase(f, f.params.map((p) => {
      const v = gen(p.ty, depth);
      // the cap is put on the value drawn, so no other input changes
      return p.counts && p.ty.k === "nat" && v.t === "num" ? { t: "num", v: Math.min(v.v, countCap(f)) } : v;
    })));
  }
  cases.set(f.key, cs);
}

// ---- the Bend side ----
// A selection of functions, each with some of its cases.
type Sel = { f: FnD; js: number[] }[];
function bendSrc(sel: Sel): string {
  const body = [
    "",
    ...(sel.some(({ f }) => nativeFn(f))
      ? ["def f32_of_bits(u: U32) -> F32:", "  match u:", "    case U32{w}:", "      F32{w}", ""]
      : []),
    "type Out is Type:",
    `  Out{${sel.map(({ f }, i) => `f${i}: List<&1, ${bty(f.ret)}>`).join(", ")}}`,
    "",
    // a case is a def of its own, and so is a function's row of them: bend's native build limits what
    // one def builds (an arity over 247), and two rows of 20 calls in main are past it
    ...sel.flatMap(({ f, js }, i) => js.flatMap((j) => [`def c${i}_${j}() -> ${bty(f.ret)}:`, `  ${cases.get(f.key)![j].bend}`, ""])),
    ...sel.flatMap(({ f, js }, i) => [`def r${i}() -> List<&1, ${bty(f.ret)}>:`, `  [${js.map((j) => `c${i}_${j}()`).join(", ")}]`, ""]),
    "def main() -> Out:",
    `  Out{${sel.map((_, i) => `r${i}()`).join(", ")}}`,
    "",
  ].join("\n");
  // Return types can qualify names that none of the generated arguments use.
  return ["import Base", `import ./${coreFile} as K`, ...[...mods].map(([m, a]) => `import ${m}.bend as ${a}`), body].join("\n");
}
// the driver's name, this run's own: runs on cores of one directory may run at once
const bendName = `_conform_${process.pid}_${Math.random().toString(16).slice(2, 10)}.bend`;
const bendFile = path.join(coreDir, bendName);

// ---- the Lisp side ----
// bend prints a constructor of an imported module as <module path>.<Name>, the
// path relative to the root file without ".bend".
function printed(c: CtorD, d: AdtD): string {
  if (d.base) return c.tag;
  const i = c.key.indexOf(":");
  const stem = i >= 0 ? c.key.slice(0, i) : path.basename(coreFile, ".bend");
  return `${stem}.${c.tag}`;
}
const adtTable = Object.values(adts)
  .map(
    (d: AdtD) =>
      `(setf (gethash ${JSON.stringify(d.id)} *adts*) (list ${d.ctors
        .map(
          (c) =>
            `(list (lambda (x) (typep x '${q(c.sym)})) ${JSON.stringify(printed(c, d))} (list ${c.fields
              .map((f) => `(list (lambda (x) (${q(f.acc)} x)) '${ldesc(f.ty)})`)
              .join(" ")}))`,
        )
        .join(" ")}))`,
  )
  .join("\n");
const FASL = path.join(tmp, "core.fasl");
// --debug: the driver writes each case's error and backtrace between these lines, under the
// case's label, on the error output
const TRACE_START = ";; bend-emit-cl backtrace ";
const TRACE_END = ";; bend-emit-cl end of backtrace";
const traceLabel = (key: string, j: number) => `${key}#${j}`;
// the error output without the traced cases, and the traced cases by label, first trace each
function splitTraces(err: string): { rest: string; traces: Map<string, string> } {
  const traces = new Map<string, string>();
  const rest = err.replace(new RegExp(`^${TRACE_START}(\\S+)\\n([\\s\\S]*?)^${TRACE_END}\\n?`, "gm"), (_m, label: string, text: string) => {
    if (!traces.has(label)) traces.set(label, text);
    return "";
  });
  return { rest, traces };
}
// a backtrace, translated and cut to the frames of emitted code, indented under a report line
const traceLines = (text: string, maps: OriginMap[]): string =>
  emittedFrames(text, maps)
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => `    ${l.trim()}`)
    .join("\n");
const lispSrc = (sel: Sel, compile: boolean, caseSecs: number) => `(setf *compile-verbose* nil *compile-print* nil)
(handler-bind ((warning #'muffle-warning))
  ${
    MODULES
      ? moduleFiles
          .map((id) => {
            const fasl = JSON.stringify(path.join(MODULES, `${id}.fasl`));
            const lisp = JSON.stringify(path.join(MODULES, `${id}.lisp`));
            // a fasl older than its file is of an earlier emit
            return `(progn (unless (and (probe-file ${fasl}) (>= (file-write-date ${fasl}) (file-write-date ${lisp}))) (compile-file ${lisp} :output-file ${fasl})) (load ${fasl}))`;
          })
          .join("\n  ")
      : compile
        ? `(load (compile-file ${JSON.stringify(lispPath)} :output-file ${JSON.stringify(FASL)}))`
        : `(load ${JSON.stringify(FASL)})`
  })
(defpackage #:conform (:use #:cl))
(in-package #:conform)
(defvar *adts* (make-hash-table :test 'equal))
(defun str (codes) (map '(simple-array character (*)) #'code-char codes))
;; A character as bend's chr_show prints it: its escapes (newline, tab, return,
;; NUL, backslash, the quote), then u{hex} for a code below 32, 127 or a
;; surrogate; a code past #x10ffff has no Lisp character.
(defun esc (ch q out)
  (let ((c (char-code ch)))
    (cond ((char= ch #\\\\) (write-string "\\\\\\\\" out))
          ((char= ch q) (write-char #\\\\ out) (write-char ch out))
          ((= c 10) (write-string "\\\\n" out))
          ((= c 13) (write-string "\\\\r" out))
          ((= c 9) (write-string "\\\\t" out))
          ((= c 0) (write-string "\\\\0" out))
          ((or (< c 32) (= c 127) (<= #xd800 c #xdfff)) (format out "\\\\u{~(~x~)}" c))
          (t (write-char ch out)))))
;; bend prints an F32 as F32.show.dot(F32.show(x)) does: the runtime's f32-show,
;; with a point before an e, or at the end, when it has none before an n or an i
(defun f32-dot (s)
  (let ((stop (position-if (lambda (c) (find c ".nie")) s)))
    (cond ((null stop) (concatenate 'string s ".0"))
          ((char= (char s stop) #\\e) (concatenate 'string (subseq s 0 stop) ".0" (subseq s stop)))
          (t s))))
;; If both adjacent shortest decimals read back to x, bend's native build prints the even one:
;; an odd one is marked with the even one, which floatSpelling spells as bend does.
(defun print-f32 (x out)
  (let ((s (f32-dot (${P}f32-show x))))
    (write-string
     (or (when (digit-char-p (char s (if (char= (char s 0) #\\-) 1 0)))
           (let* ((neg (char= (char s 0) #\\-))
                  (ep (position #\\e s))
                  (end (or ep (length s)))
                  (dot (position #\\. s :end end))
                  (digits (parse-integer (remove #\\. (subseq s (if neg 1 0) end))))
                  (power (- (if ep (parse-integer s :start (1+ ep)) 0) (- end dot 1)))
                  (step (expt 10 power))
                  (delta (- (rational (abs x)) (* digits step))))
             (when (and (= (* 2 (abs delta)) step) (oddp digits))
               (let ((other (+ digits (signum delta))))
                 (when (= (coerce (* other step) 'single-float) (abs x))
                   (format nil "<f32-tie{~a~de~d}>" (if neg "-" "") other power))))))
         s)
     out)))
(defun show (x d out)
  (ecase (first d)
    (:f32 (${P}ieee-floats (print-f32 x out)))
    (:nat (format out "~dn" x))
    (:u32 (format out "~d" x))
    (:char (write-char #\\' out) (esc (code-char x) #\\' out) (write-char #\\' out))
    (:bool (write-string (if x "True{}" "False{}") out))
    (:string (write-char #\\" out)
     (loop for ch across (${P}bstr->string x) do (esc ch #\\" out))
     (write-char #\\" out))
    (:cmp (write-string (cond ((${P}lt-p x) "LT{}") ((${P}eq-p x) "EQ{}") (t "GT{}")) out))
    (:list (write-char #\\[ out)
     (loop for (y . rest) on x do (show y (second d) out) (when rest (write-string ", " out)))
     (write-char #\\] out))
    ;; bend prints (a, (b, c)) as (a, b, c): a pair in second place loses its parentheses
    (:pair (write-char #\\( out)
     (loop (show (${P}tuple-fst x) (second d) out) (write-string ", " out)
           (if (eq (first (third d)) :pair)
               (setf x (${P}tuple-snd x) d (third d))
               (return (show (${P}tuple-snd x) (third d) out))))
     (write-char #\\) out))
    (:adt (let ((c (find-if (lambda (c) (funcall (first c) x)) (gethash (second d) *adts*))))
            (unless c (error "no constructor of ~a matches ~s" (second d) x))
            (write-string (second c) out) (write-char #\\{ out)
            (loop for (f . rest) on (third c)
                  do (show (funcall (first f) x) (second f) out) (when rest (write-string ", " out)))
            (write-char #\\} out)))))
;; an error's text is printed as a string literal, so splitTop keeps its
;; brackets and commas inside the one case it belongs to
${
  DEBUG
    ? `;; --debug: a case's error, with the backtrace where it was signalled, on the error output
(defun trace-error (e label)
  (let ((*print-length* 8) (*print-level* 4)
        (sb-debug:*debug-print-variable-alist* '((*print-length* . 8) (*print-level* . 4))))
    (format *error-output* "~&${TRACE_START}~a~%~a~%" label (substitute #\\space #\\newline (princ-to-string e)))
    (sb-debug:print-backtrace :stream *error-output* :count 40)
    (format *error-output* "~&${TRACE_END}~%")))
(defmacro one (form d label)
  \`(handler-case (sb-ext:with-timeout ${caseSecs}
                    (let ((traced nil))
                      (handler-bind ((serious-condition
                                       (lambda (e) (unless (or traced (typep e 'sb-ext:timeout)) (setf traced t) (trace-error e ,label)))))
                        (with-output-to-string (o) (show ,form ',d o)))))
     (sb-ext:timeout () "<lisp: timeout>")
     (serious-condition (e) (format nil "<lisp: ~s>" (substitute #\\space #\\newline (princ-to-string e))))))`
    : `(defmacro one (form d)
  \`(handler-case (sb-ext:with-timeout ${caseSecs} (with-output-to-string (o) (show ,form ',d o)))
     (sb-ext:timeout () "<lisp: timeout>")
     (serious-condition (e) (format nil "<lisp: ~s>" (substitute #\\space #\\newline (princ-to-string e))))))`
}
${adtTable}
(write-string "Out{")
${sel
  .map(
    ({ f, js }, i) =>
      `${i ? '(write-string ", ")\n' : ""}(format t "[~{~a~^, ~}]" (list\n${js
        .map((j) => `  (one ${cases.get(f.key)![j].lisp} ${ldesc(f.ret)}${DEBUG ? ` "${traceLabel(f.key, j)}"` : ""})`)
        .join("\n")}))`,
  )
  .join("\n")}
(write-string "}")
(terpri)
`;

const lispFile = path.join(tmp, "conform.lisp");

// ---- run ----
// The runs that have not ended. A tool that is stopped stops them and takes its files with it:
// several run at once, and none of them ends by itself on a case no lane finishes.
const running = new Set<{ kill: () => void }>();
const since = new Map<object, { what: string; t0: number }>();
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    for (const p of running) p.kill();
    // a stopped run still says where its time went: the waits so far, and what it was in
    for (const x of waits) console.log(`WAITED ${x.secs.toFixed(1)} s: ${x.what}`);
    for (const x of since.values()) console.log(`STOPPED after ${((Date.now() - x.t0) / 1000).toFixed(1)} s in: ${x.what}`);
    if (!KEEP) {
      fs.rmSync(tmp, { recursive: true, force: true });
      // the drivers lie next to the core, each named after this run
      const stem = bendName.replace(/\.bend$/, "");
      for (const e of fs.readdirSync(coreDir)) if (e.startsWith(stem)) fs.rmSync(path.join(coreDir, e), { force: true });
    }
    process.exit(sig === "SIGTERM" ? 143 : 130);
  });
}
// Every run that ended at its limit, and every Lisp call that did: time spent that compared
// nothing. Each is reported by name, and their sum in a line of its own (test.sh adds those up):
// a wait is a defect of the cases drawn or of a limit, to be looked at, not a cost of the check.
const waits: { secs: number; what: string }[] = [];
function named(lane: string, sel: Sel): string {
  if (sel.length !== 1) return `${lane}, ${sel.length} functions`;
  const { f, js } = sel[0];
  return js.length === 1 ? `${lane}, ${f.key}(${cases.get(f.key)![js[0]].input})` : `${lane}, ${f.key}, ${js.length} cases`;
}
async function run(cmd: string[], cwd: string, timeout = TIMEOUT, what = ""): Promise<{ out: string; err: string; code: number; ms: number }> {
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, BEND_NO_TELEMETRY: "1" }, timeout });
  running.add(p);
  since.set(p, { what: what || cmd.map((c) => path.basename(c)).join(" "), t0: Date.now() });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  running.delete(p);
  since.delete(p);
  const ms = Math.round(performance.now() - t0);
  if (what && code === 143 && ms >= timeout) waits.push({ secs: ms / 1000, what });
  return { out, err, code, ms };
}

// Split bend's printed value at its top level: "[a, b]" -> ["a", "b"].
function splitTop(s: string): string[] {
  const inner = s.slice(1, -1);
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q) {
      cur += ch;
      if (ch === "\\") cur += inner[++i];
      else if (ch === q) q = null;
      continue;
    }
    if (ch === "\"" || ch === "'") q = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    if (depth === 0 && ch === "," && inner[i + 1] === " ") {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur !== "" || out.length) out.push(cur);
  return out;
}

let fail = false;
const report: string[] = [];
const say = (s: string) => report.push(s);
say(`core ${path.relative(process.cwd(), corePath)}: ${fns.length} public functions, ${tested.length} compared, ${skipped.length} skipped; ${N} cases each, seed ${SEED}`);
{
  const narrowed = tested.filter((f) => countCap(f) !== Infinity && f.params.some((p) => p.counts && p.ty.k === "nat"));
  if (narrowed.length) say(`counts rounds, Nat at most ${COUNT_MAX}: ${narrowed.map((f) => `${f.key}(${f.params.filter((p) => p.counts && p.ty.k === "nat").map((p) => p.name).join(", ")})`).join(", ")}`);
}

// A core with no function compared has checked nothing: a failure, not a pass.
if (tested.length === 0) {
  console.log(report.join("\n"));
  for (const s of skipped) console.log(`  skip ${s.fn}: ${s.why}`);
  console.log(`summary ${path.relative(ROOT, corePath)}: ${fns.length} functions, 0 compared, ${skipped.length} skipped; 0 cases, 0 equal, 0 differ, 0 not run, 0 limit, 0 not a character`);
  console.log("NOTHING COMPARED: no public function of this core has parameters and a result the harness can build and print");
  if (!KEEP) fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}

// One lane run over a selection: the printed values per function per case,
// or null when the lane did not print a whole Out.
// built: false when bend's native build of the driver failed.
// traces: with --debug, the Lisp lane's traced cases by label (see splitTraces).
// rows: when the selection was built in parts and one failed, the rows of the parts that answered.
type Lane = { rows?: ((string | null)[] | null)[]; vals: (string | null)[][] | null; out: string; err: string; code: number; ms: number; built?: boolean; traces?: Map<string, string> };
const driver = { name: bendName, file: bendFile, bin: path.join(tmp, "conform-bin") };
type Driver = typeof driver;

// The limit of a run: one case, one function (asked alone, or the only one), or the whole file.
function referenceTimeout(sel: Sel, functionRetry: boolean): number {
  if (sel.length === 1 && sel[0].js.length === 1) return CASE_TIMEOUT;
  return functionRetry || sel.length === 1 ? FN_TIMEOUT : FILE_TIMEOUT;
}

// bend's native build of the driver, run: the reference.
async function nativeDriver(sel: Sel, functionRetry: boolean, d: Driver): Promise<Lane> {
  fs.writeFileSync(d.file, bendSrc(sel));
  const c = await run([BEND, d.name, "-o", d.bin], coreDir, TIMEOUT, named("bend's native build, building", sel));
  if (c.code !== 0) return { ...c, vals: null, built: false };
  const r = await run([d.bin], coreDir, referenceTimeout(sel, functionRetry), named("bend's native build", sel));
  const ok = r.code === 0 && r.out.startsWith("Out{");
  if (!ok && r.code === 143) r.err += `timed out`;
  return { ...r, ms: c.ms + r.ms, vals: ok ? splitTop(r.out.trim().slice(3)).map(splitTop) : null };
}
// The native ABI limits both the constructor and the lowered entry arguments.
// A field can occupy several words, so even a narrow driver may need splitting.
const NATIVE_FIELDS = 200;
async function nativeRun(sel: Sel, functionRetry = false, d = driver): Promise<Lane> {
  const split = async (s: Sel): Promise<Lane> => {
    const r = await nativeDriver(s, functionRetry, d);
    if (r.built !== false || !/an arity over 247/.test(r.out + r.err)) return r;
    if (s.length > 1) {
      const mid = Math.ceil(s.length / 2);
      return join(await split(s.slice(0, mid)), () => split(s.slice(mid)), false, r.ms);
    }
    const [{ f, js }] = s;
    if (js.length < 2) return r;
    const mid = Math.ceil(js.length / 2);
    return join(await split([{ f, js: js.slice(0, mid) }]), () => split([{ f, js: js.slice(mid) }]), true, r.ms);
  };
  async function join(a: Lane, right: () => Promise<Lane>, sameRow: boolean, overhead = 0): Promise<Lane> {
    if (!a.vals) return { ...a, ms: a.ms + overhead };
    const b = await right();
    const ms = a.ms + b.ms + overhead;
    if (!b.vals) return { ...b, ms };
    const vals = sameRow ? [[...a.vals[0], ...b.vals[0]]] : [...a.vals, ...b.vals];
    return { ...b, vals, ms, out: `Out{${vals.map((v) => `[${v.join(", ")}]`).join(", ")}}\n` };
  }
  const cases = (s: Sel): number => s.reduce((n, x) => n + x.js.length, 0);
  if (d === driver && sel.length > 1 && cases(sel) > NATIVE_CASES) return nativeParts(sel, functionRetry);
  let r = await split(sel.slice(0, NATIVE_FIELDS));
  for (let i = NATIVE_FIELDS; r.vals && i < sel.length; i += NATIVE_FIELDS) {
    r = await join(r, () => split(sel.slice(i, i + NATIVE_FIELDS)), false);
  }
  return r;
}
// bend's native build of a driver takes more than in proportion to the driver's cases
// (645 cases: 10 s; 2400: 110 s). A larger selection is built as several drivers, some at a time,
// each of whole functions; the answer is theirs in the selection's order, and the time is the wall time.
const NATIVE_CASES = 300;
const NATIVE_JOBS = 6;
async function nativeParts(sel: Sel, functionRetry: boolean): Promise<Lane> {
  const parts: Sel[] = [[]];
  let n = 0;
  for (const x of sel) {
    if (n > 0 && n + x.js.length > NATIVE_CASES) {
      parts.push([]);
      n = 0;
    }
    parts[parts.length - 1].push(x);
    n += x.js.length;
  }
  const t0 = Date.now();
  const ds = parts.map(() => {
    const id = caseDriverId++;
    const name = bendName.replace(/\.bend$/, `_${id}.bend`);
    return { name, file: path.join(coreDir, name), bin: path.join(tmp, `conform-bin-${id}`) };
  });
  const out: Lane[] = new Array(parts.length);
  let next = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(NATIVE_JOBS, parts.length) }, async () => {
        while (next < parts.length) {
          const k = next++;
          out[k] = await nativeRun(parts[k], functionRetry, ds[k]);
        }
      }),
    );
  } finally {
    if (!KEEP) for (const x of ds) for (const f of [x.file, x.bin]) fs.rmSync(f, { force: true });
  }
  const ms = Date.now() - t0;
  const bad = out.find((r) => !r.vals);
  // a part that failed takes no other part's answers with it
  if (bad) return { ...bad, ms, rows: out.flatMap((r, k) => r.vals ?? parts[k].map(() => null)) };
  const vals = out.flatMap((r) => r.vals!);
  return { ...out[out.length - 1], vals, ms, out: `Out{${vals.map((v) => `[${v.join(", ")}]`).join(", ")}}\n` };
}
// A tie marker is internal to the Lisp driver; markers inside returned strings
// are ordinary data. A marker holds the even decimal, spelled here as bend's native build does.
const tieOrLiteral = new RegExp(printedLiteral.source + "|<f32-tie\\{([^}]+)\\}>", "gs");
function floatSpelling(value: string): string {
  return value.replace(tieOrLiteral, (match, even) => (even === undefined ? match : String(Number(even)).replace(/^-?\d+(?=e|$)/, "$&.0")));
}
// The Lisp lane and its compiled file.
let compiled = false;
async function lispRun(sel: Sel, caseSecs = CASE_SECS): Promise<Lane> {
  fs.writeFileSync(lispFile, lispSrc(sel, !compiled, caseSecs));
  // The heap is the one bench/hub-sweep.py compiles with: SBCL's default does not hold the compiling of a
  // large core. bend keeps its own deep stack; a non-tail recursion as deep as a
  // generated Nat (merges, 65535 levels) exhausts SBCL's 2 MB default, fatally.
  const r = await run([SBCL, "--dynamic-space-size", process.env.CONFORM_HEAP ?? "8GB", "--control-stack-size", process.env.CONFORM_STACK ?? "512MB", "--script", lispFile], tmp, caseSecs === CASE_SECS ? TIMEOUT : (caseSecs + 5) * 1000, named("sbcl", sel));
  // The fasl is reused only once a run got past loading it.
  if (r.out.startsWith("Out{")) compiled = true;
  const ok = r.code === 0 && r.out.startsWith("Out{");
  const vals = ok ? splitTop(r.out.trim().slice(3)).map((row) => splitTop(row).map((v) => (v.includes("<f32-tie{") ? floatSpelling(v) : v))) : null;
  if (vals) for (const [i, row] of vals.entries()) for (const [j, v] of row.entries()) {
    if (v === "<lisp: timeout>") waits.push({ secs: caseSecs, what: named("the Lisp", [{ f: sel[i].f, js: [sel[i].js[j]] }]) });
  }
  if (!DEBUG) return { ...r, vals };
  const { rest, traces } = splitTraces(r.err);
  return { ...r, err: rest, vals, traces };
}
function firstLine(r: Lane): string {
  const lines = (r.out + r.err).split("\n").map((l) => l.trim()).filter(Boolean);
  // a driver bend does not accept: its expected and observed types say why
  if (rejected(r)) return lines.filter((l) => /^- (expected|observed)/.test(l)).join("; ").slice(0, 300) || "SOME PROOFS FAIL";
  return (lines.find((l) => /error|exhausted|overflow|failed/i.test(l)) ?? lines[0] ?? `exit ${r.code}`).slice(0, 200);
}
// bend checked the generated driver and refused it: a harness fault, not a case bend cannot run
const rejected = (r: Lane): boolean => /SOME PROOFS FAIL/.test(r.out + r.err);

// A batch owns its drivers until all its children exit. Yield in case order
// so the report (and the files left by --keep) do not depend on completion order.
let caseDriverId = 0;
async function* caseRuns<T>(js: number[], runCase: (j: number, d: Driver, earlier: Promise<void>) => Promise<T>) {
  for (let i = 0; i < js.length; i += CASE_JOBS) {
    const batch = js.slice(i, i + CASE_JOBS);
    const scratch = batch.map(() => {
      const id = caseDriverId++;
      const name = bendName.replace(/\.bend$/, `_${id}.bend`);
      return { name, file: path.join(coreDir, name), bin: path.join(tmp, `conform-bin-${id}`) };
    });
    try {
      let earlier = Promise.resolve();
      const runs = batch.map((j, k) => {
        const job = runCase(j, scratch[k], earlier);
        earlier = Promise.all([earlier, job.then(() => {}, () => {})]).then(() => {});
        return job;
      });
      const results = await Promise.allSettled(runs);
      for (const [k, r] of results.entries()) {
        if (r.status === "rejected") throw r.reason;
        const d = scratch[k];
        if (KEEP) {
          if (fs.existsSync(d.file)) fs.renameSync(d.file, driver.file);
          if (fs.existsSync(d.bin)) fs.renameSync(d.bin, driver.bin);
        }
        yield [batch[k], r.value] as const;
      }
    } finally {
      for (const d of scratch) {
        fs.rmSync(d.file, { force: true });
        fs.rmSync(d.bin, { force: true });
      }
    }
  }
}

// Run every case in one run; when that fails, each function alone (a file of one function is
// not run again). A case the lane cannot run stays null, and its function's first error line is
// kept for the report. The cases of a function that fails alone are not run one by one here: the
// comparison asks the reference for each of them (the witness), and a function the Lisp lane
// cannot run is a failure. A native build that fails for the whole file goes on function by
// function; for one function, built is false and the comparison does not ask for its cases.
type LaneErr = { n: number; why: string; rejected: boolean; err: string; built?: boolean; pastBudget?: boolean };
async function lane(runner: (s: Sel, functionRetry?: boolean) => Promise<Lane>, over: FnD[] = tested, budgeted = false) {
  const all: Sel = over.map((f) => ({ f, js: cases.get(f.key)!.map((_, j) => j) }));
  // with --debug, the Lisp lane's traced cases, from every run
  const traces = new Map<string, string>();
  const keep = (r: Lane): Lane => {
    for (const [l, t] of r.traces ?? []) if (!traces.has(l)) traces.set(l, t);
    return r;
  };
  const full = keep(await runner(all));
  const got: (string | null)[][] = over.map((f) => cases.get(f.key)!.map(() => null));
  // err: the error output of the run that failed, without its traced cases
  const errs = new Map<string, LaneErr>();
  if (full.vals) {
    full.vals.forEach((v, i) => v.forEach((s, j) => (got[i][j] = s)));
    return { full, got, errs, traces };
  }
  for (const [i, s] of all.entries()) {
    const row = full.rows?.[i];
    if (row) {
      row.forEach((v, j) => (got[i][j] = v));
      continue;
    }
    if (budgeted && all.length > 1 && spent()) {
      pastBudget++;
      errs.set(s.f.key, { n: s.js.length, why: "the run's budget ended before it", rejected: false, err: "", pastBudget: true });
      continue;
    }
    const one = all.length === 1 ? full : keep(await runner([s], true));
    if (one.vals) {
      one.vals[0].forEach((v, j) => (got[i][j] = v));
      continue;
    }
    errs.set(s.f.key, { n: s.js.length, why: firstLine(one), rejected: rejected(one), err: one.err, built: one.built });
  }
  return { full, got, errs, traces };
}

// --debug: a Lisp lane's failure, shown with its backtrace. For a function: the trace of its
// first traced case, else the error output of its run (an error no case caught: SBCL's own
// backtrace); for the whole file (key null): the error output.
function laneTrace(l: { full: Lane; errs: Map<string, { err: string }>; traces: Map<string, string> }, key: string | null, maps: OriginMap[]): string {
  if (!DEBUG) return "";
  const traced = key === null ? undefined : [...l.traces].find(([label]) => label.startsWith(`${key}#`))?.[1];
  const text = traced ?? (key === null ? l.full.err : (l.errs.get(key)?.err ?? ""));
  const lines = traceLines(text, maps);
  return lines ? `\n  lisp backtrace, frames of emitted code:\n${lines}` : "\n  lisp backtrace: no frame of emitted code";
}
// --debug: the trace of a case whose Lisp answer is an error
function caseTrace(traces: Map<string, string>, key: string, j: number, answer: string | null, maps: OriginMap[]): string {
  if (!DEBUG || !answer?.startsWith("<lisp: ")) return "";
  const t = traces.get(traceLabel(key, j));
  return t === undefined ? "\n  lisp backtrace: none traced" : `\n  lisp backtrace, frames of emitted code:\n${traceLines(t, maps)}`;
}

// ---- failures, shrunk and recorded ----
// A failure is between two lanes: bend's native build and the Lisp.
// a and b: their answers on case j.
// A Lisp lane failure is known per function; its case is found when it is recorded.
type Fl = { f: FnD; kind: Kind; j: number; a?: string | null; b?: string | null };
const failures: Fl[] = [];
const REF_NAME = "bend native build";
function lanesOf(_fl: Fl): [string, (s: Sel) => Promise<Lane>][] {
  return [["reference", nativeRun], ["lisp", lispRun]];
}
// Fails as the record's failure did: the same kind, on the same two lanes. A case the
// reference cannot run fails no comparison with it.
function failsSame(fl: Fl, a: string | null, b: string | null): boolean {
  if (fl.kind === "lisp-fail") return b === null && a !== null;
  return a !== null && b !== null && compareAnswer(a, b) === "diff";
}
// One lane's answers to some cases of f, all in one driver, and each alone when that fails.
async function runCases(runner: (s: Sel) => Promise<Lane>, f: FnD, cs: Case[]): Promise<(string | null)[]> {
  const saved = cases.get(f.key)!;
  cases.set(f.key, cs);
  try {
    const js = cs.map((_, j) => j);
    const all = await runner([{ f, js }]);
    if (all.vals) return js.map((j) => all.vals![0][j] ?? null);
    if (all.built === false || cs.length === 1) return js.map(() => null);
    const out: (string | null)[] = [];
    for (const j of js) {
      const r = await runner([{ f, js: [j] }]);
      out.push(r.vals ? r.vals[0][0] : null);
    }
    return out;
  } finally {
    cases.set(f.key, saved);
  }
}
async function evalCands(fl: Fl, vss: V[][]): Promise<{ a: string | null; b: string | null; fails: boolean }[]> {
  const cs = vss.map((vs) => mkCase(fl.f, vs));
  const [[, A], [, B]] = lanesOf(fl);
  const bs = await runCases(B, fl.f, cs);
  const as = await runCases(A, fl.f, cs);
  return cs.map((_, i) => ({ a: as[i], b: bs[i], fails: failsSame(fl, as[i], bs[i]) }));
}
// The shrinking budget of one failure: rounds, each one run of every candidate one step
// smaller on both lanes, and seconds; past either, the smallest failing input so far is kept.
const SHRINK_ROUNDS = 100;
const SHRINK_SECS = 120;
const REPROS = path.join(ROOT, "test", "repros");
const label = (fl: { kind: Kind }, fn: string) => `${fl.kind} ${fn}`;
// The core and every local module it imports, under the least directory that holds them all.
function localFiles(file: string, acc = new Set<string>()): Set<string> {
  if (acc.has(file)) return acc;
  acc.add(file);
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^import\s+(\.{1,2}\/\S+)/.exec(line.trim());
    if (m) localFiles(path.resolve(path.dirname(file), m[1]), acc);
  }
  return acc;
}
function emitterCommit(): { commit: string | null; dirty: boolean | null } {
  const h = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "HEAD"], { stderr: "pipe" });
  if (h.exitCode !== 0) return { commit: null, dirty: null };
  const s = Bun.spawnSync(["git", "-C", ROOT, "status", "--porcelain"], { stderr: "pipe" });
  return { commit: h.stdout.toString().trim(), dirty: s.stdout.toString().trim() !== "" };
}
const caseRec = (c: Case): CaseRec => ({ values: c.vs.map(toJson), bend: c.input, bendCall: c.bend, lisp: c.lisp });

async function recordFailure(fl: Fl): Promise<void> {
  const f = fl.f;
  const orig = cases.get(f.key)!;
  const [[an, A], [bn, B]] = lanesOf(fl);
  let j = fl.j;
  let first = { a: fl.a ?? null, b: fl.b ?? null };
  if (fl.kind === "lisp-fail") {
    const bs = await runCases(B, f, orig);
    j = bs.findIndex((x) => x === null);
    if (j < 0) {
      say(`NO RECORD for ${label(fl, f.key)}: no case fails alone`);
      return;
    }
    first = { a: (await runCases(A, f, [orig[j]]))[0], b: null };
  }
  const t0 = performance.now();
  let cur = orig[j].vs;
  let out = first;
  let rounds = 0;
  let steps = 0;
  let ranOut = false;
  for (;;) {
    const cands = shrinkArgs(f, cur);
    if (!cands.length) break;
    if (rounds >= SHRINK_ROUNDS || performance.now() - t0 > SHRINK_SECS * 1000) {
      ranOut = true;
      break;
    }
    rounds++;
    const rs = await evalCands(fl, cands);
    const k = rs.findIndex((r) => r.fails);
    if (k < 0) break;
    cur = cands[k];
    out = rs[k];
    steps++;
  }
  const secs = Math.round((performance.now() - t0) / 100) / 10;
  const shrunk = mkCase(f, cur);

  const name = [path.basename(coreFile, ".bend"), f.key, fl.kind].filter(Boolean).join(".").replace(/[^A-Za-z0-9_.-]+/g, "_");
  fs.mkdirSync(REPROS, { recursive: true });
  // a name taken, by an earlier record or a run beside this one, gets the next number
  let dir = path.join(REPROS, name);
  for (let n = 2; ; n++) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      dir = path.join(REPROS, `${name}.${n}`);
    }
  }
  let core = corePath;
  if (!MODULES) {
    const files = [...localFiles(corePath)];
    let base = coreDir;
    while (!files.every((p) => p.startsWith(base + path.sep))) base = path.dirname(base);
    for (const p of files) {
      const to = path.join(dir, "core", path.relative(base, p));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(p, to);
    }
    core = path.join("core", path.relative(base, corePath));
  }
  const rec = {
    core,
    selfContained: !MODULES,
    ...(MODULES
      ? { note: "not self-contained: the core is tested as it is in the emitted package set of modules; core and modules are the original paths, and --repro reads them as they are now" }
      : {}),
    originalCore: corePath,
    modules: MODULES || null,
    function: f.key,
    kind: fl.kind,
    reference: REF_NAME,
    lanes: [an, bn],
    seed: SEED,
    cases: N,
    input: { original: caseRec(orig[j]), shrunk: caseRec(shrunk) },
    output: { original: { [an]: first.a, [bn]: first.b }, shrunk: { [an]: out.a, [bn]: out.b } },
    shrink: { steps, rounds, seconds: secs, budget: { rounds: SHRINK_ROUNDS, seconds: SHRINK_SECS }, budgetRanOut: ranOut },
    emitter: emitterCommit(),
    ...(VARIANT ? { variant: VARIANT } : {}),
    bend: { version: fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim(), path: BEND },
  };
  fs.writeFileSync(path.join(dir, "record.json"), JSON.stringify(rec, null, 2) + "\n");
  say(`RECORD ${label(fl, f.key)}: ${dir}`);
  say(`  shrunk input: ${shrunk.input}\n  ${an}: ${out.a ?? "<did not run>"}\n  ${bn}: ${out.b ?? "<did not run>"}`);
  if (ranOut) say(`  shrink budget ran out after ${rounds} rounds, ${secs} s: the smallest failing input found so far is recorded`);
}

// ---- --repro: a record's shrunk case, on its two lanes ----
if (record) {
  const f = tested[0];
  const fl: Fl = { f, kind: record.kind, j: 0 };
  const done = (code: number) => {
    if (!KEEP) {
      fs.rmSync(bendFile, { force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(code);
  };
  console.log(`repro ${REPRO}: ${label(fl, f.key)}`);
  const [[an], [bn]] = lanesOf(fl);
  const c = cases.get(f.key)![0];
  const [r] = await evalCands(fl, [c.vs]);
  console.log(`  input: ${c.input}\n  ${an}: ${r.a ?? "<did not run>"}\n  ${bn}: ${r.b ?? "<did not run>"}`);
  if (r.b === null) {
    console.log(`STILL FAILS: the ${bn} lane cannot run the case`);
    done(1);
  }
  if (r.a === null) {
    console.log(`NOT RUN by ${REF_NAME}: nothing to compare`);
    done(2);
  }
  const comparison = compareAnswer(r.a!, r.b!);
  if (comparison === "diff") {
    console.log("STILL FAILS: the answers differ");
    done(1);
  }
  console.log(comparison === "equal" ? "NOW AGREES" : "NOT A CHARACTER");
  done(0);
}

// The reference first, then the Lisp. A case the Lisp lane cannot run is a failure.
const B = await lane(nativeRun, tested, true);
// the reference's answers, one row per tested function
const Bgot = B.got;
const Lr = await lane((s) => lispRun(s));
say(`bend's native build and run ${B.full.ms} ms, exit ${B.full.code}; sbcl ${Lr.full.ms} ms, exit ${Lr.full.code}`);
if (!B.full.vals) say(`bend's native build ${B.full.built === false ? "failed to build" : "could not run"} the whole file: ${firstLine(B.full)}`);
if (!Lr.full.vals) {
  say(`LISP LANE FAILED on the whole file: ${firstLine(Lr.full)}${laneTrace(Lr, null, MAPS)}`);
  fail = true;
}
for (const [k, e] of B.errs) {
  const n = cases.get(k)!.length;
  if (e.rejected) {
    say(`HARNESS FAULT: bend rejected the driver for ${k}: ${e.n}/${n} cases (${e.why})`);
    fail = true;
  } else if (e.built === false) say(`NOT BUILT by bend's native build: ${k}: ${e.n}/${n} cases not run (${e.why})`);
  else if (e.pastBudget) say(`NOT RUN by bend's native build: ${k}: ${e.n}/${n} cases (${e.why})`);
  else say(`bend's native build could not run ${k} whole (${e.why}): each of its ${n} cases is asked alone`);
}
for (const [k, e] of Lr.errs) {
  say(`LISP LANE FAILED: ${k}: ${e.n}/${cases.get(k)!.length} cases (${e.why})${laneTrace(Lr, k, MAPS)}`);
  fail = true;
  failures.push({ f: tested.find((f) => f.key === k)!, kind: "lisp-fail", j: -1 });
}

// ---- the comparison, case by case ----
// The reference is bend's native build. A case whose function it could not run whole is asked
// alone (the witness); a function it could not build, or did not run within the budget, is not.
//   the reference a value, the Lisp the same value    equal
//   the reference a value, the Lisp another value     DIFF, fails (except non-scalar characters)
//   the Lisp an error that is no limit                fails, also on a case the reference did not run
//   the Lisp a limit, the reference a value           fails (a timeout after one retry of the case)
//   the Lisp a limit, the reference none              LIMIT: counted and listed
//   the reference none, the Lisp a value              not run
let same = 0;
let diff = 0;
let unrun = 0;
let limit = 0;
let notCharacter = 0;
let byCase = 0; // of the equal cases, those whose reference was a run of the case alone
{
  for (const [i, f] of tested.entries()) {
    const cs = cases.get(f.key)!;
    // the reference's answer of each case, the witnesses' included
    const be = [...Bgot[i]];
    const le = Lr.got[i];
    const err = B.errs.get(f.key);
    // a witness is asked where the function's run failed; not where its build did, nor past the budget
    const ask = !!err && !err.rejected && err.built !== false && !err.pastBudget;
    const bad: number[] = []; // another value, or an error that is no limit
    const lost: [number, string][] = []; // a limit on a call the reference answers
    const met: [number, Limit, string][] = []; // a limit the reference does not answer either
    const blind: number[] = []; // an error on a case the reference did not run
    const nonchars: [number, string][] = [];
    const decisions = caseRuns([...cs.keys()], async (j, driver, earlier) => {
      const l = le[j];
      if (l === null) return null;
      const lines: string[] = [];
      const d = await decideAnswer(be[j], l, async () => {
        // Lisp retries share one driver and fasl, and must run in case order.
        await earlier;
        const r = await lispRun([{ f, js: [j] }], RETRY_SECS);
        lines.push("LISP RETRY " + f.key + ": case " + (j + 1) + " took " + (r.ms / 1000).toFixed(3) + " s");
        for (const [label, trace] of r.traces ?? []) Lr.traces.set(label, trace);
        return r.vals?.[0][0] ?? null;
      }, async () => {
        if (!ask) return { built: err?.built, answer: null, why: err?.why ?? "" };
        if (spent()) {
          unasked++;
          return { answer: null, why: "the run's budget ended before the witness" };
        }
        const w = await nativeRun([{ f, js: [j] }], false, driver);
        if (w.built === false) lines.push(`NOT BUILT by bend's native build: ${f.key}, case ${j + 1}, not run (${firstLine(w)})`);
        return { built: w.built, answer: w.vals?.[0][0] ?? null, why: firstLine(w) };
      });
      return { d, lines };
    });
    for await (const [j, result] of decisions) {
      if (result === null) { unrun++; continue; }
      const { d, lines } = result;
      lines.forEach(say);
      le[j] = d.actual;
      be[j] = d.reference;
      switch (d.kind) {
        case "unbuilt": unrun++; break;
        case "blind": blind.push(j); break;
        case "limit": met.push([j, d.limit!, d.why]); break;
        case "not-run": unrun++; break;
        case "equal": same++; if (d.usedWitness) byCase++; break;
        case "not-character": nonchars.push([j, d.reference!]); break;
        case "lost": lost.push([j, d.reference!]); break;
        case "diff": bad.push(j); break;
      }
    }
    notCharacter += nonchars.length;
    if (nonchars.length) {
      const [j, v] = nonchars[0];
      say("NOT A CHARACTER " + f.key + ": " + nonchars.length + "/" + cs.length + " cases\n  input: " + cs[j].input + "\n  native: " + v + "\n  lisp:  " + le[j]);
    }
    diff += bad.length + lost.length + blind.length;
    limit += met.length;
    if (bad.length) {
      const j = bad[0];
      say(`DIFF ${f.key}: ${bad.length}/${cs.length} cases\n  input: ${cs[j].input}\n  native: ${be[j]}\n  lisp:  ${le[j]}${caseTrace(Lr.traces, f.key, j, le[j], MAPS)}`);
      failures.push({ f, kind: "diff", j, a: be[j], b: le[j] });
    }
    if (lost.length) {
      const [j, v] = lost[0];
      say(`LIMIT WHERE BEND'S NATIVE BUILD ANSWERS ${f.key}: ${lost.length}/${cs.length} cases\n  input: ${cs[j].input}\n  native: ${v}\n  lisp:  ${le[j]}${caseTrace(Lr.traces, f.key, j, le[j], MAPS)}`);
    }
    if (blind.length) {
      const j = blind[0];
      say(`LISP ERROR on a case bend's native build did not run ${f.key}: ${blind.length}/${cs.length} cases\n  input: ${cs[j].input}\n  lisp:  ${le[j]}${caseTrace(Lr.traces, f.key, j, le[j], MAPS)}`);
    }
    if (met.length) {
      const [j, , why] = met[0];
      const kinds = [...new Set(met.map((m) => m[1]))].join(", ");
      say(`LIMIT ${f.key}: ${met.length}/${cs.length} cases (${kinds}); bend's native build gives no value either (${why || "no output"})\n  input: ${cs[j].input}\n  lisp:  ${le[j]}`);
    }
  }
  // the reference's whole output, in the order of the Lisp's
  const whole = `Out{${Bgot.map((g) => `[${g.join(", ")}]`).join(", ")}}`;
  const lim = (limit ? `, ${limit} at a limit` : "") + (notCharacter ? `, ${notCharacter} not a character` : "") + (byCase ? `; ${byCase} of the equal asked case by case` : "");
  if (diff === 0 && unrun === 0 && limit === 0 && notCharacter === 0 && byCase === 0 && whole === Lr.full.out.trim()) say(`equal: ${same} cases, byte for byte`);
  else if (diff === 0) say(`equal: ${same} cases; ${unrun} not run${lim}`);
  else {
    say(`${same} cases equal, ${diff} differ, ${unrun} not run${lim}`);
    fail = true;
  }
}
// every failure found: its first case shrunk and written down
for (const fl of failures) {
  if (NO_RECORD) say(`NOT RECORDED ${label(fl, fl.f.key)}`);
  else await recordFailure(fl);
}

for (const x of waits) say(`WAITED ${x.secs.toFixed(1)} s: ${x.what}`);
if (waits.length) say(`waited ${path.relative(ROOT, corePath)}: ${Math.round(waits.reduce((a, x) => a + x.secs, 0))} s in ${waits.length} runs that ended at their limit`);
if (pastBudget || unasked) say(`BUDGET of ${BUDGET / 1000} s ended: bend's native build was not given ${pastBudget} functions alone nor asked for ${unasked} witnesses; their cases are not run`);
for (const s of skipped) say(`  skip ${s.fn}: ${s.why}`);
// One line test.sh adds up: what was compared and what was not.
{
  const why = new Map<string, number>();
  for (const s of skipped) why.set(s.why, (why.get(s.why) ?? 0) + 1);
  const skips = [...why].map(([w, n]) => `${n} ${w}`).join(", ");
  say(
    `summary ${path.relative(ROOT, corePath)}: ${fns.length} functions, ${tested.length} compared, ${skipped.length} skipped${skips ? ` (${skips})` : ""}; ` +
      `${same + diff + unrun + limit + notCharacter} cases, ${same} equal, ${diff} differ, ${unrun} not run, ${limit} limit, ${notCharacter} not a character`,
  );
}
console.log(report.join("\n"));
if (KEEP) console.log(`kept: ${bendFile}, ${lispFile}`);
else {
  fs.rmSync(bendFile, { force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
