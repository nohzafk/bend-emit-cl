import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
import { bendLib, resolveSourcePath } from "./source-path.ts";

// ---- An image: several modules in one book ----
// A manifest names the modules of an image. Each is loaded under its id: the keys of its
// definitions are <id>:<name>, whatever directory its source is in, so a module's keys are the
// same in every image that holds it. Base's keys have no module, as in a book of one program.

/**
 * One module of an image: its id, the Lisp package it is emitted into, its Bend source.
 * importOnly: the module has no public entries, and its file holds only the defs that the
 * entries of the other modules reach; set it for a module that no host code calls.
 * entries: the names (in the module, as `compile` or `W64`) of the defs and data types that host code uses. Its
 * public entries are the defs named, its file holds only what they and the other modules' entries reach, and its data
 * types only those that code, a signature or a named type reaches; set it for a library of which host code calls a few
 * functions. Without it, every public def of the module is an entry and every data type of it is emitted.
 */
export interface ManifestModule {
  id: string;
  package: string;
  source: string;
  importOnly?: boolean;
  entries?: string[];
}
/** The modules of an image, each after the modules it imports, and the packages of the runtime and of Base. */
export interface Manifest {
  runtime: string;
  base: { package: string; file: string; full?: boolean };
  modules: ManifestModule[];
}

const fail = (msg: string): never => {
  throw new Error(`manifest: ${msg}`);
};

const ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const PACKAGE = /^[a-z0-9_][a-z0-9_.-]*$/;
const BASE_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\.lisp$/;

/** The manifest in a JSON file, checked: module sources are resolved to absolute paths. */
export function manifestRead(file: string): Manifest {
  let m: Manifest;
  try {
    m = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return fail(`${file}: ${(e as Error).message}`);
  }
  const str = (x: unknown): x is string => typeof x === "string" && x !== "";
  if (!m || typeof m !== "object") fail(`${file}: not an object`);
  if (!str(m.runtime) || !PACKAGE.test(m.runtime)) fail(`runtime is the runtime's package, a string`);
  if (!m.base || !str(m.base.package) || !PACKAGE.test(m.base.package) || !str(m.base.file)) fail(`base is { package, file }`);
  if (m.base.full !== undefined && typeof m.base.full !== "boolean") fail(`base.full is a boolean`);
  if (!Array.isArray(m.modules) || m.modules.length === 0) fail(`modules is a list of { id, package, source }, not empty`);
  if (!BASE_FILE.test(m.base.file)) fail(`base.file ${m.base.file}: a file name under the output directory that ends in .lisp`);
  const dir = path.dirname(path.resolve(file));
  // The files of an image, as a file system that ignores case sees them: the runtime's, Base's, each module's.
  const files = new Map<string, string>([
    ["runtime.lisp", "the runtime"],
    [m.base.file.toLowerCase(), "Base"],
  ]);
  if (files.size < 2) fail(`base.file ${m.base.file} is the runtime's file`);
  const ids = new Set<string>();
  const pkgs = new Set<string>([m.runtime, m.base.package]);
  const modules = m.modules.map((x, i) => {
    if (!x || !str(x.id) || !str(x.package) || !str(x.source)) fail(`module ${i + 1} is { id, package, source }`);
    if (!ID.test(x.id)) fail(`module id ${x.id}: names of letters, digits, _ . and -, joined by /`);
    if (!PACKAGE.test(x.package)) fail(`module ${x.id}: package ${x.package} is not a lowercase package name`);
    if ((x as { importOnly?: unknown }).importOnly !== undefined && typeof x.importOnly !== "boolean") fail(`module ${x.id}: importOnly is a boolean`);
    const entries = (x as { entries?: unknown }).entries;
    if (entries !== undefined && (!Array.isArray(entries) || !entries.every(str))) fail(`module ${x.id}: entries is a list of names`);
    if (entries !== undefined && x.importOnly) fail(`module ${x.id}: importOnly and entries do not go together (importOnly is entries [] with every data type kept)`);
    if (ids.has(x.id)) fail(`two modules have the id ${x.id}`);
    if (pkgs.has(x.package)) fail(`two modules have the package ${x.package}`);
    const out = `${x.id}.lisp`.toLowerCase();
    if (files.has(out)) fail(`module ${x.id} is written to ${x.id}.lisp, which is the file of ${files.get(out)}`);
    files.set(out, `module ${x.id}`);
    ids.add(x.id);
    pkgs.add(x.package);
    return { id: x.id, package: x.package, source: resolveSourcePath(dir, x.source), ...(x.importOnly ? { importOnly: true } : {}), ...(entries !== undefined ? { entries: [...(entries as string[])] } : {}) };
  });
  // A file of the image is no directory of another: each .lisp has a map beside it.
  const written = new Map<string, string>();
  for (const [f, whose] of files) written.set(f, whose).set(f.replace(/\.lisp$/, ".map.json"), whose);
  for (const [f, whose] of files) {
    for (let cut = f.indexOf("/"); cut >= 0; cut = f.indexOf("/", cut + 1)) {
      const over = written.get(f.slice(0, cut));
      if (over) fail(`the file of ${whose} is under ${f.slice(0, cut)}, which is a file of ${over}`);
    }
  }
  return {
    runtime: m.runtime,
    base: { package: m.base.package, file: m.base.file, ...(m.base.full !== undefined ? { full: m.base.full } : {}) },
    modules,
  };
}

/** The modules of the image that name their entries, each with the names. */
export function moduleEntries(m: Manifest | null): Map<string, ReadonlySet<string>> {
  return new Map((m?.modules ?? []).flatMap((x): [string, ReadonlySet<string>][] => (x.entries ? [[x.id, new Set(x.entries)]] : [])));
}

/**
 * Load every module of the manifest into the book, a module after the modules it imports.
 * `seen` gets each source's real path with the module's id, and Base's with "".
 * An import names a file; the file must be a module of the manifest.
 */
export async function imageLoad(book: Bend.Book, m: Manifest, seen: Map<string, string | null>): Promise<void> {
  const BEND_LIB = bendLib();
  const byReal = new Map<string, ManifestModule>();
  const place = new Map(m.modules.map((x, i) => [x.id, i]));
  for (const x of m.modules) {
    if (!fs.existsSync(x.source)) fail(`module ${x.id}: no such file: ${x.source}`);
    const real = fs.realpathSync(x.source);
    const had = byReal.get(real);
    if (had) fail(`modules ${had.id} and ${x.id} are one file: ${real}`);
    byReal.set(real, x);
  }
  const load = async (real: string, mod: ManifestModule, from: string[]): Promise<void> => {
    if (seen.has(real)) {
      if (seen.get(real) === null) fail(`an import cycle: ${[...from, mod.id].join(" -> ")}`);
      return;
    }
    seen.set(real, null);
    const dir = real.slice(0, real.lastIndexOf("/") + 1);
    const lines = fs.readFileSync(real, "utf8").split("\n");
    const al: Record<string, string> = Object.create(null);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (line === "" || line.startsWith("#")) continue;
      if (!/^import(\s|$)/.test(line)) break;
      const at = `${mod.source}:${i + 1}`;
      const im = /^import\s+(\S+)(?:\s+as\s+([A-Za-z_]\w*))?\s*(?:#.*)?$/.exec(line);
      if (im === null || (im[2] === undefined && im[1] !== "Base")) fail(`${at}: an import is 'import Base' or 'import <path> as <Name>': ${line}`);
      lines[i] = "";
      const [, what, alias] = im!;
      if (alias === undefined) {
        await Bend.book_load(book, Bend.BASE_BEND, "", seen);
        continue;
      }
      if (!what!.endsWith(".bend")) fail(`${at}: an import names a .bend file: ${what}`);
      if (alias in al) fail(`${at}: ${alias} names an earlier import`);
      const named = /^([^/]*@[^/]*)\//.exec(what!);
      let file: string;
      if (named) {
        const name = path.join(BEND_LIB, "names", named[1]!);
        if (!fs.existsSync(name)) fail(`${at}: ${named[1]} is not in ${BEND_LIB} (bend fetches a package when it checks a file that imports it)`);
        file = path.join(BEND_LIB, fs.readFileSync(name, "utf8").trim(), what!.slice(named[1]!.length + 1));
      } else if (/^0x[0-9a-f]+\//.test(what!)) {
        file = path.join(BEND_LIB, what!);
      } else {
        file = path.resolve(dir, what!);
      }
      if (!fs.existsSync(file)) fail(`${at}: no such file: ${file}`);
      const to = byReal.get(fs.realpathSync(file));
      if (!to) return fail(`${at}: ${mod.id} imports ${file}, which is not a module of the manifest`);
      // the files are loaded into Lisp in the manifest's order, and a file refers to the packages of its imports
      if (place.get(to.id)! > place.get(mod.id)!) fail(`${at}: ${mod.id} imports ${to.id}, which the manifest lists after it: a module comes after the modules it imports`);
      al[alias] = to.id;
      await load(fs.realpathSync(file), to, [...from, mod.id]);
    }
    Bend.parse_book(book, dir, lines.join("\n"), mod.id, al);
    seen.set(real, mod.id);
  };
  for (const [real, mod] of byReal) await load(real, mod, []);
}
