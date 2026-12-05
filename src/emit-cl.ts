#!/usr/bin/env bun
// bend-emit-cl: compile a pure Bend 2 core directly from its checked Book
// (HTerm) into a standalone, statically typed Common Lisp file (.lisp).
//
// Pipeline: .bend -> Bend.book_load / Bend.book_valid (vendor/bend/bend2/bend.ts) -> HTerm -> .lisp

import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { C } from "./context.ts";
import { BEND_VERSION_FILE, imageNew, isBaseData, keyModule, namesLoad } from "./codegen/naming.ts";
import { writeImageRuntime, writeOutput } from "./codegen/output-files.ts";
import { die, type Name } from "./emit-support.ts";
import { imageLoad, manifestRead, moduleEntries } from "./frontend/load.ts";
import type { Manifest } from "./frontend/load.ts";
import { file_book } from "./frontend/reach.ts";
import { done_live, fun_runs, intr_of, isIOType, tld_of } from "./frontend/terms.ts";
import { CL_OPTIMIZED } from "./codegen/templates.ts";
import { WORDS } from "./lower/intrinsics.ts";
import { REPORT_PASSES, file_new } from "./report.ts";
import { PIPELINE, preparePipeline } from "./pipeline.ts";
export { clSlotSym, ctorName, isBuiltinCtr, name_id, typeName } from "./codegen/naming.ts";
export { describe } from "./frontend/describe.ts";
export type { AdtD, CtorD, FnD, Ty } from "./frontend/describe.ts";
export { ctr_live, fun_of, tld_of } from "./frontend/terms.ts";
export { RUNTIME_BUILTINS, WORDS } from "./lower/intrinsics.ts";
export { REPORT_PASSES, report, reportLocal, reportRef } from "./report.ts";
export { C };
export type { file_new };
export { CLO_APPLY, DUMMY, FV0, PROBES, die, memo, probe } from "./emit-support.ts";
export type { Dom, Fun, HTerm, Name, Native, Of, Open, Row, Scope, Spine } from "./emit-support.ts";
export type { Origin } from "./codegen/origins.ts";
export { NAMES_FILE, type Names } from "./codegen/naming.ts";
export { resolveSourcePath } from "./frontend/source-path.ts";

// ---- Public Entry Point ----

/** For a caller in the same process: the packages and the interface directory the command line's options name. */
export function configure(o: { names?: string }): void {
  C.RUNTIME_PKG = null;
  C.NAMES = null;
  if (o.names) namesLoad(o.names);
}

export async function emitCl(corePath: string, outDir: string, pkgOverride?: string, opts?: { arena?: boolean; report?: readonly string[]; debug?: boolean; image?: Manifest; fullBase?: boolean }): Promise<{ lispPath: string; exports: string[]; pub: Record<Name, string>; report: string[] }> {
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
  const pruneBase = Boolean(image && !(opts?.fullBase || image.base.full));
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

  // Collect all public non-IO, non-Base definitions; an importOnly module has none, a module with entries those it names
  const importOnly = new Set(image ? image.modules.filter((m) => m.importOnly).map((m) => m.id) : []);
  const named = moduleEntries(image);
  const bare = (k: Name): string => k.slice(k.indexOf(":") + 1);
  const isOut = (k: Name): boolean => {
    const t = tld_of(k);
    if (!done_live(t) || t.b || t.x !== 0) return false;
    if (isIOType(t.T)) return false;
    return true;
  };
  const outs = [...new Set(C.FL.book.order)].filter((k) => {
    if (!isOut(k)) return false;
    if (importOnly.has(keyModule(k))) return false;
    if (named.has(keyModule(k)) && !named.get(keyModule(k))!.has(bare(k))) return false;
    return true;
  });
  // a name in entries is a public def of its module or a data type of it
  for (const [id, names] of named) {
    for (const n of names) {
      const t = C.FL.book.tlds[`${id}:${n}`];
      if (!(t?.$ === "ADT" && !t.b) && !isOut(`${id}:${n}`)) die(`module ${id}: entry ${n} is no public def or data type of it`);
    }
  }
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

  // Also include all constructors of public ADTs declared in the root module; of a module with entries, of the types it names
  for (const k of C.FL.book.order) {
    const t = tld_of(k);
    if (named.has(keyModule(k)) && !named.get(keyModule(k))!.has(bare(k))) continue;
    if (t?.$ === "ADT" && !t.b && (image || !k.includes(":"))) {
      for (const c of t.c) {
        if (!CL_OPTIMIZED[k] && !WORDS[k]) {
          C.FL.usedCtrs.add(c.k);
        }
      }
    }
  }

  // Standalone, the file carries only what the entry module's public functions reach.
  const entries = image ? outs : outs.filter((k) => !k.includes(":"));
  file_book(entries);

  const state = preparePipeline(pruneBase, new Set(entries));
  for (const stage of PIPELINE) {
    if (stage.off !== undefined && process.env[stage.off] === "0") continue;
    stage.run(state);
  }
  const { rawDefTexts, textMods } = state;
  return writeOutput({ corePath, fullPath, outDir, pkgOverride, image, pruneBase, seen, outs, wanted, rawDefTexts, textMods });
}

/** Emit every module of the manifest into its own file under outDir, <id>.lisp, and Base into the file the manifest names. */
export async function emitImage(manifestFile: string, outDir: string, opts?: { report?: readonly string[]; debug?: boolean; arena?: boolean; fullBase?: boolean }): Promise<{ dir: string; files: number; report: string[] }> {
  const image = manifestRead(manifestFile);
  const was = C.RUNTIME_PKG;
  C.RUNTIME_PKG = image.runtime;
  try {
    const res = await emitCl(manifestFile, outDir, undefined, { ...opts, image });
    writeImageRuntime(res.lispPath, image.runtime);
    return { dir: res.lispPath, files: image.modules.length + 2, report: res.report };
  } finally {
    C.RUNTIME_PKG = was;
    C.IMAGE = null;
  }
}

// ---- Command Line ----

function cliHelp(): string {
  return [
    "usage: bend-emit-cl <core.bend> <outdir> [options]",
    "       bend-emit-cl --image <manifest> <outdir> [--full-base] [--report [<passes>]] [--arena] [--debug]",
    "       bend-emit-cl backtrace [--frames] <map.json|dir>... < backtrace.txt",
    "",
    "Compile a pure Bend 2 core into a standalone, typed Common Lisp file.",
    "",
    "Options:",
    "  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)",
    "  --image <manifest>      Emit every module the manifest names in one run, each into <outdir>/<id>.lisp in its own",
    "                          package, with reachable Base, the runtime (runtime.lisp) and NAMES.json",
    "  --full-base             With --image, emit every runnable Base function and data type even if no manifest",
    "                          module reaches it (or set base.full in the manifest)",
    "  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;",
    "                          default: all of pairs, reuse, build, fwd, rebuild, frames, pick, peel, loop, sink, sums):",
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
  let fullBase = false;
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
    } else if (a === "--full-base") {
      fullBase = true;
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
      const res = await emitImage(imageFile, pos[0]!, { debug, arena, fullBase, report: reportPasses ?? [] });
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
  if (fullBase) die("--full-base is only for --image");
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
