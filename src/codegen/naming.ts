import * as fs from "node:fs";
import * as path from "node:path";
import { C } from "../context.ts";
import { die, memo } from "../emit-support.ts";
import type { Name, Scope } from "../emit-cl.ts";
import { ctr_live, tld_of } from "../frontend/terms.ts";
import { bendLib, resolveSourcePath } from "../frontend/source-path.ts";
import { CL_LOCKED_SYMBOLS } from "./locked-symbols.ts";
import { CL_OPTIMIZED } from "./templates.ts";
import { RUNTIME_BUILTINS, WORDS } from "../lower/intrinsics.ts";
import { CL_FWD_RUNTIME, FWD_RUNTIME_SYMBOLS } from "./forward-string-runtime.ts";
import { CL_RUNTIME } from "../runtime/runtime.ts";
// ---- Naming Helpers (Case-Insensitive Safe for Common Lisp) ----

export function name_clean(k: string): string {
  return k.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
}

export function name_local(sc: Scope, k: Name): string {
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

export function clCtorSym(tag: string): string {
  return tag.replace(/[_.]/g, "-").toLowerCase();
}

export const BEND_VERSION_FILE = new URL("../../BEND_VERSION", import.meta.url);

// ---- The names of an image ----
// --image writes NAMES.json beside the files: for Base and for each module its package, its source, and the symbols
// of its public functions, constructors and data types. The conformance harness reads it to call a module
// as it is in the image and to build the values it takes.
export interface Names {
  runtime: { package: string; file: string }; // loaded first
  // Base, then the modules in load order; a file is under the image's directory. A module's source
  // is relative to the image directory or starts with "bend-lib:"; Base's is "Base".
  modules: { id: string; file: string; package: string; source: string; pubs: Record<string, string>; ctors: Record<string, string>; types: Record<string, string> }[];
}
export const NAMES_FILE = "NAMES.json";
/** Read the names of the image in dir: ctorName and typeName then answer for a module described alone as they do in the image. */
export function namesLoad(dir: string): Names {
  const names = JSON.parse(fs.readFileSync(path.join(dir, NAMES_FILE), "utf8")) as Names;
  C.NAMES = new Map(names.modules.map((m) => [m.source === "Base" ? "Base" : resolveSourcePath(dir, m.source), m]));
  return names;
}

// The file of a module key: a hub module ("0x<hash>/<path>") is in BEND_LIB, a local one
// is relative to the root file's directory.
function moduleFile(mod: string): string {
  return /^0x[0-9a-f]+\//.test(mod) ? path.join(bendLib(), mod + ".bend") : path.resolve(C.ROOT_DIR, mod + ".bend");
}

// The image's names of the module that has k: an imported module, Base, or the module described itself.
// Null where the image's names were not read, or the module described has no such name there.
function namesOf(k: Name, kind: "ctor" | "type"): Names["modules"][number] | null {
  if (!C.NAMES) return null;
  const i = k.indexOf(":");
  if (i < 0 && !isBaseData(k, kind)) {
    // the module's own: the image named it beside Base's and the other modules', so a symbol made
    // for the module alone can differ (a constructor Bend_some, where Base's Some is bend-some)
    const own = C.NAMES.get(C.ROOT_FILE);
    const table = kind === "ctor" ? own?.ctors : own?.types;
    return own && table![js_tag(k)] !== undefined ? own : null;
  }
  const source = i >= 0 ? moduleFile(k.slice(0, i)) : "Base";
  const names = C.NAMES.get(source);
  if (!names) die(`${source} is imported and is no module of the image whose names were read`);
  return names;
}

/** True for a data type of Base, or a constructor of one, that is a structure of its own: not one the runtime has or a native value. */
export function isBaseData(k: Name, kind: "ctor" | "type"): boolean {
  const adt = kind === "ctor" ? C.FL.book.ctrs[k]?.f : k;
  if (adt === undefined) return false;
  const t = C.FL.book.tlds[adt];
  return Boolean(t?.$ === "ADT" && t.b && !CL_OPTIMIZED[adt] && !WORDS[adt] && !["Sigma", "String", "Word.Nil", "Word.Con", "IO.OP", "Cmp"].includes(adt));
}

export const POLICY = "(declaim (optimize (speed 3) (safety 1) (debug 0)))";
export const POLICY_DEBUG = "(declaim (optimize (speed 1) (safety 3) (debug 2)))";
// a variable only a runtime written with --debug defines, which a debug core asks for
export const DEBUG_MARK = "*debug-runtime*";
const policy = (): string => (C.DEBUG ? POLICY_DEBUG : POLICY);
// the declare of a body too big for the file's policy
export const hugeDecl = (): string => (C.DEBUG ? "(declare (optimize (speed 1) (safety 3) (debug 2) (compilation-speed 2)))\n  " : "(declare (optimize (speed 1) (safety 1) (debug 0) (compilation-speed 2)))\n  ");
const RUNTIME_FREEZE = "#+sbcl (declaim (sb-ext:freeze-type tuple lt eq-cmp gt wnil wcon bthunk bstr-slice bstr-cat))";
// CL_RUNTIME with the policy of this run
export const clRuntime = (): string => CL_RUNTIME.replace(POLICY, policy()).replace("(deftype bend-string-val () '(or bend-str bstr-slice bstr-cat))", `(deftype bend-string-val () '(or bend-str bstr-slice bstr-cat))\n${RUNTIME_FREEZE}`);

// The runtime as a file of its own. It exports every name it defines (a
// function, a macro, a variable, a type), found by asking the image and not
// kept as a list here, but for the marker of an unforced thunk, which no host
// is to hold as a value, and locks the package: a core that would define one of
// those names again fails to compile and cannot change the runtime of another.
export function runtimeFile(pkg: string): string {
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
    "               (not (eq s '+unforced+))",
    "               (or (fboundp s) (boundp s) (find-class s nil)",
    "                   ;; a DEFTYPE name; VALID-TYPE-SPECIFIER-P would have the compilation unit",
    "                   ;; report every other symbol as an undefined type",
    "                   (sb-int:info :type :kind s)))",
    "      (export s *package*)))",
    "  (sb-ext:lock-package *package*))",
    "",
  ].join("\n");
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
// A unit with more reachable definitions than this inlines no function referenced
// fewer than twice (its single-call lookup-table nodes); SINGLE_CALL holds those.
export const HUGE_UNIT_DEFS = 3000;
// A product kind: a pair, or a single-constructor Data record. type: its
// Lisp type; make: its maker; acc: its readers, in the order the maker takes the
// components; leaf: per component, the piece a leaf's name gets (v$f, v$hi);
// code: per component, the piece a twin's name gets (f, s; r0, r1, ...).
export type ProdKind = { type: string; make: string; acc: string[]; leaf: string[]; code: string[] };
// Per emitted function: the kind and the Lisp types of the components of each
// parameter and of the result that is a product (null where it is none), for the
// twins of product unboxing, which take or return those components apart. A
// component that is itself a product has its own components in sub.
export type PairPart = { t: string; sub: PairParts };
export type PairParts = { k: ProdKind; parts: PairPart[] } | null;
const BUILTIN_CTRS = new Set(["Tuple", "LT", "EQ", "GT", "WNil", "WCon"]);
// biome-ignore format: a table of names, several to a line
export const CL_RUNTIME_SYMBOLS = new Set([
  "defbend",
  "tail-loop", "collect-loop", "buffer-loop", "frame-loop",
  "bend-nat", "bend-u32", "bend-cmp", "bend-word", "bend-str", "bend-string-val",
  "tuple", "make-tuple", "tuple-p", "tuple-fst", "tuple-snd",
  "lt", "make-lt", "lt-p", "+lt+",
  "eq-cmp", "make-eq", "eq-cmp-p", "eq-p", "+eq+",
  "gt", "make-gt", "gt-p", "+gt+", "cmp-new",
  "wnil", "make-wnil", "wnil-p", "+wnil+",
  "wcon", "make-wcon", "wcon-p", "wcon-head", "wcon-tail",
  "word-to-u32", "u32-to-word",
  "nat-chk", "nat-in", "nat-divmod",
  "bthunk", "make-bthunk", "+unforced+", "bthunk-p", "bthunk-fn", "bthunk-val", "bforce-run", "bthunk-failed",
  "bforce", "bpass", "beager",
  "f32-round", "f32-div", "f32-bits", "f32-from-bits", "f32-read-raw", "f32-show",
  "f32-eq", "f32-ne", "f32-lt", "f32-le", "f32-gt", "f32-ge", "f32-nan-p", "ieee-floats",
  "f32-nan", "f32-sqrt", "f32-log", "f32-asin", "f32-acos", "f32-pow", "f32-mod",
  "bstr-slice", "make-bstr-slice", "bstr-slice-p", "bstr-slice-str", "bstr-slice-pos", "bstr-slice-len",
  "bstr-cat", "make-bstr-cat", "bstr-cat-p", "bstr-cat-left", "bstr-cat-right", "bstr-cat-len", "bstr-cat-flat",
  "bstr-flatten", "bstr-norm", "+ascii-strings+", "+bstr-link-min+",
  "bchar", "str-in", "bstr-empty-p", "bstr-head", "bstr-tail", "bstr-slice-tail", "bstr->string", "bstr-span",
  "bstr-store", "bstr-length", "bstr-con", "bstr-append", "bstr-eq", "bstr-contains", "bsb-con", "bsb-done",
  "array-new", "array-new-too-big", "array-new-check", "array-new-as", "array-leaf-as", "array-node",
  "array-set", "array-set-sv", "array-set-as", "array-ref", "array-ref-as",
  "array-get", "array-get-sv", "array-get-as", "array-get-values", "array-get-values-sv", "array-get-values-as",
  "array-get-unchecked", "array-get-unchecked-sv", "array-get-unchecked-as",
  "array-get-unchecked-values", "array-get-unchecked-values-sv", "array-get-unchecked-values-as",
  "array-swap", "array-swap-sv", "array-swap-as", "array-swap-values", "array-swap-values-sv", "array-swap-values-as",
  "*use-arena*", "*arena-size*", "*arena-growth*", "*arena-extensions*",
  "arena-idle-p", "arena-obj-p", "arena-out-string", "arena-out", "arena-call", "arena-reclaim",
]);
export function isBuiltinCtr(k: Name): boolean {
  const ctr = C.FL.book.ctrs[k];
  return !!ctr && RUNTIME_BUILTINS.has(ctr.f) && BUILTIN_CTRS.has(js_tag(k));
}
export type Symtab = { ctor: Map<Name, string>; type: Map<Name, string> };
export function symtab() {
  if (C.SYMTAB && C.SYMTAB.fl === C.FL) return C.SYMTAB;
  const stemOf = (k: Name) => {
    const i = k.indexOf(":");
    if (i < 0) return null;
    const parts = k
      .slice(0, i)
      .split("/")
      .filter((p) => p && p !== "." && p !== "..");
    const last = parts.at(-1) === "core" ? parts.at(-2) : parts.at(-1);
    return clCtorSym(last ?? "mod");
  };
  const keys = Object.keys(C.FL.book.ctrs).filter((k) => !isBuiltinCtr(k));
  C.SYMTAB = { fl: C.FL, ...symtabOf(keys, stemOf) };
  return C.SYMTAB;
}
// The symbols of these constructors and of their data types: a key without a module first, as the root module's are.
function symtabOf(keys: Name[], stemOf: (k: Name) => string | null): Symtab {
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
  keys.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  for (const k of keys) {
    const ctr = C.FL.book.ctrs[k];
    const slots = ctr_live(ctr).map(([, f]) => clSlotSym(f));
    const nullary = slots.length === 0;
    const okCtr = (s: string) => free(s) && free(`make-${s}`) && free(`${s}-p`) && (!nullary || free(`+${s}+`)) && slots.every((sl) => free(`${s}-${sl}`));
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
  return { ctor, type };
}

// ---- An image: every module of it in one emission (docs/whole-image-notes.md) ----
// Nothing is another unit's while the image is analysed: every pass sees every body. A name
// gets its package where it is written, and only from another module than the one being written.
export interface Image {
  mods: Map<string, { id: string; pkg: string; defs: number }>; // by id, in load order; "" is Base
  pkgs: Map<string, string>; // package -> module id
  at: string | null; // the module being written; null while the image is analysed
  owner: Map<Name, string>; // a def or a twin: its module
  short: Map<Name, string>; // a def or a twin: its name in its module
  canon: Map<string, Map<string, string>>; // module -> a name in it -> the def's flat name (name_id)
  taken: Map<string, Set<string>>;
  tabs: Map<string, Symtab>;
}
export function imageNew(basePkg: string, mods: readonly { id: string; package: string }[]): Image {
  const all = [{ id: "", pkg: basePkg, defs: 0 }, ...mods.map((m) => ({ id: m.id, pkg: m.package, defs: 0 }))];
  return {
    mods: new Map(all.map((m) => [m.id, m])),
    pkgs: new Map(all.map((m) => [m.pkg, m.id])),
    at: null,
    owner: new Map(),
    short: new Map(),
    canon: new Map(all.map((m) => [m.id, new Map()])),
    taken: new Map(all.map((m) => [m.id, new Set()])),
    tabs: new Map(),
  };
}
/** A symbol as it is in its package: without the package a name of another module of an image is written with. */
export const symBare = (s: string): string => (s.includes("::") ? s.slice(s.indexOf("::") + 2) : s);
/** The module of a key of the book: the part before the colon; Base's keys have none. */
export const keyModule = (k: Name): string => (k.includes(":") ? k.slice(0, k.indexOf(":")) : "");
function imageSet(k: Name, mod: string, short: string, flat: string): void {
  const im = C.IMAGE!;
  im.owner.set(k, mod);
  im.short.set(k, short);
  im.taken.get(mod)!.add(short);
  im.canon.get(mod)!.set(short, flat);
}
/** Give the def k, of the module mod, its name there: $ and the key's name, a number after it when the module has that name. */
export function imageDef(k: Name, mod: string): void {
  const taken = C.IMAGE!.taken.get(mod)!;
  const base = "$" + name_clean(k.slice(k.indexOf(":") + 1));
  let s = base;
  for (let n = 1; taken.has(s); n++) s = base + "_" + n;
  imageSet(k, mod, s, name_id("$", k));
  C.IMAGE!.mods.get(mod)!.defs++;
}
/** Give a twin its module and its name there: its def's, with the suffix its flat name has after its def's. */
export function imageTwin(id: Name, of: Name, flat: string): void {
  const im = C.IMAGE;
  if (!im) return;
  const mod = im.owner.get(of);
  const short = im.short.get(of);
  if (mod === undefined || short === undefined) die(`bend-emit-cl: ${of}, of which ${id} is a twin, has no module in the image`);
  imageSet(id, mod!, short + flat.slice(name_id("$", of).length), flat);
}
/** The symbol written for a call of the def k: in an image its name in its module, with the package from another module. */
export function fnSym(k: Name): string {
  const im = C.IMAGE;
  if (!im) return name_id("$", k);
  const mod = im.owner.get(k);
  const s = im.short.get(k);
  if (mod === undefined || s === undefined) return die(`bend-emit-cl: ${k} has no module in the image`);
  return mod === im.at ? s : `${im.mods.get(mod)!.pkg}::${s}`;
}
/** The flat name of the def a written symbol names, read in the module being written; the symbol itself when it names none. */
export function imageFlat(sym: string): string {
  const im = C.IMAGE!;
  const i = sym.indexOf("::");
  const mod = i < 0 ? im.at : im.pkgs.get(sym.slice(0, i));
  return (mod == null ? undefined : im.canon.get(mod)?.get(i < 0 ? sym : sym.slice(i + 2))) ?? sym;
}
// A module's table: its own constructors, after those of Base the runtime has, as when the module is emitted alone.
function imageTab(mod: string): Symtab {
  const im = C.IMAGE!;
  let t = im.tabs.get(mod);
  if (!t) {
    const keys = Object.keys(C.FL.book.ctrs).filter((k) => !isBuiltinCtr(k) && (k.includes(":") ? keyModule(k) === mod : mod === "" || !isBaseData(k, "ctor")));
    t = symtabOf(keys, () => null);
    im.tabs.set(mod, t);
  }
  return t;
}
function imageData(k: Name, kind: "ctor" | "type", fmt: (s: string) => string): string {
  const im = C.IMAGE!;
  // one of Base's that the runtime has: its symbol is the same in every package
  const mod = k.includes(":") ? keyModule(k) : isBaseData(k, kind) ? "" : null;
  const s = fmt(imageTab(mod ?? im.at ?? "")[kind].get(k) ?? clCtorSym(js_tag(k)));
  return mod === null || mod === im.at ? s : `${im.mods.get(mod)!.pkg}::${s}`;
}

export function typeName(k: Name): string {
  if (C.IMAGE) return imageData(k, "type", (s) => s);
  const it = namesOf(k, "type");
  if (it) {
    const s = it.types[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the data type ${js_tag(k)}`);
    return `${it.package}::${s}`;
  }
  const s = symtab().type.get(k) ?? clCtorSym(js_tag(k));
  return s;
}

export function ctorName(k: Name, fmt: (s: string) => string = (s) => s): string {
  if (C.IMAGE) return imageData(k, "ctor", fmt);
  const it = namesOf(k, "ctor");
  if (it) {
    const s = it.ctors[js_tag(k)];
    if (!s) die(`${it.package} (${it.source}) does not emit the constructor ${js_tag(k)}`);
    return `${it.package}::${fmt(s)}`;
  }
  const s = fmt(symtab().ctor.get(k) ?? clCtorSym(js_tag(k)));
  return s;
}

export function clSlotSym(field: string): string {
  const s = field.replace(/[_.]/g, "-").toLowerCase();
  // Avoid predicate collision (`<ctor>-p`) and CL constants/specials (`t`, `nil`, `pi`, ...). A field that is such
  // a name with -slot after it takes one more -slot, so that it and the field of that name get two slots.
  const base = s.replace(/(?:-slot)+$/, "");
  return base === "p" || CL_LOCKED_SYMBOLS.has(base) ? `${s}-slot` : s;
}

export function clPublicSym(name: string): string {
  return name.replace(/[_.]/g, "-").toLowerCase();
}

export function clExactSym(name: string): string {
  return name.replace(/\./g, "-").toLowerCase();
}

/** A struct slot is declared with its Lisp type when its default value is of that type: the scalars, the strings, a list, or t. */
export function slotDeclared(ty: string): boolean {
  return ty === "bend-nat" || ty === "bend-u32" || ty === "single-float" || ty === "string" || ty === "bend-str" || ty === "bend-string-val" || ty === "list" || ty === "boolean" || ty === "t";
}

/** A native field read whose result SBCL knows nothing of: the cell or the vector holds anything. */
export const READS_ANY = /^\((?:car|cdr|aref|svref|array-ref|tuple-fst|tuple-snd) /;
