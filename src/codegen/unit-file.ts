import * as fs from "node:fs";
import * as path from "node:path";
import { C } from "../context.ts";
import type { Name } from "../emit-support.ts";
import { fun_of } from "../frontend/terms.ts";
import { clTypeOf } from "../lower/emit.ts";
import { entryForms } from "./entries.ts";
import { CL_FWD_RUNTIME, FWD_RUNTIME_SYMBOLS } from "./forward-string-runtime.ts";
import { CL_LOCKED_SYMBOLS } from "./locked-symbols.ts";
import { CL_RUNTIME_SYMBOLS, DEBUG_MARK, POLICY, POLICY_DEBUG, clRuntime, imageFlat } from "./naming.ts";
import { originLines, originResolver, writeOriginMap, type Origin } from "./origins.ts";
import { typeForms } from "./types.ts";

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

// One file: a package, its data types, its defs and its public entries. An image has one for each module (at: the
// module, adts: its own data types); a program has one (at: null).
export function writeUnit(u: { at: string | null; rootOuts: Name[]; defTexts: string[]; pkgName: string; lispPath: string; header: string; adts: Name[] }, seen: Map<string, string | null>) {
  if (C.IMAGE) C.IMAGE.at = u.at;

  // Also ensure any ADT referenced in public wrapper signatures is emitted.
  // (Base has no public functions: a core calls Base's by their own symbols)
  const rootOuts = u.rootOuts;
  for (const k of rootOuts) {
    const { live, ret } = fun_of(k);
    live.forEach(([, , A]) => clTypeOf(A, true));
    clTypeOf(ret, true);
  }

  const exportSyms = new Set<string>();
  const shadowSyms = new Set<string>();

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

  const { structLines, deftypeLines, emittedTags, usedAdts } = typeForms(u.at, u.adts, rootOuts, registerSym, registerFun);
  const { pubLines, pubName, pubDef } = entryForms(rootOuts, funSyms, registerFun);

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
