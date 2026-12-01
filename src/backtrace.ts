// Backtrace translation: an SBCL backtrace or error message, with each emitted function's
// name followed by the Bend def it comes from, as the <stem>.map.json beside each emitted
// .lisp gives it (see Origins in emit-cl.ts). The map is the only source: nothing about
// Bend is in the running image.
//
//   bun src/backtrace.ts [--frames] <map.json or directory>... < text
//
// prints the text with every emitted name SBCL printed followed by [bend: <def>
// <file>:<line>[, <variant>]], where file is a module id, not a path. A directory stands
// for every *.map.json in it. With --frames
// it prints the error's lines before the backtrace and only the frames of emitted code.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Origin } from "./emit-cl.ts";

export type OriginMap = { package: string; functions: Record<string, Origin> };

export function readMap(file: string): OriginMap {
  return JSON.parse(fs.readFileSync(file, "utf8")) as OriginMap;
}

// The maps a path names: the file, or every *.map.json of the directory.
export function readMaps(p: string): OriginMap[] {
  if (!fs.statSync(p).isDirectory()) return [readMap(p)];
  return fs
    .readdirSync(p)
    .filter((f) => f.endsWith(".map.json"))
    .sort()
    .map((f) => readMap(path.join(p, f)));
}

export function originText(o: Origin): string {
  return `[bend: ${o.def} ${o.file}:${o.line}${o.variant ? ", " + o.variant : ""}]`;
}

// A symbol as SBCL prints it: an optional package and one or two colons, then the name,
// each up to a character that ends a token. Upper case: SBCL prints the map's keys so.
const SYMBOL = /(?<![^\s(),'`#"])(?:([^\s(),'`";:|<>{}]+)(::?))?([^\s(),'`";:|<>{}]+)/g;

// For each package of the maps (upper-cased, as SBCL prints it), its functions' origins.
function byPackage(maps: OriginMap[]): Map<string, Map<string, Origin>> {
  const out = new Map<string, Map<string, Origin>>();
  for (const m of maps) {
    const pkg = m.package.toUpperCase();
    const fns = out.get(pkg) ?? new Map<string, Origin>();
    for (const [sym, o] of Object.entries(m.functions)) fns.set(sym, o);
    out.set(pkg, fns);
  }
  return out;
}

// text with each emitted function's name followed by its origin. A name is found
// package-qualified (BEND.ARENA::$FILL, BEND.ARENA:FILL), as SBCL prints a symbol of a
// package other than the current one; an unqualified name only when it starts with $ (the
// emitted name of a def, as printed with the core's package current) and one map has it.
export function translate(text: string, maps: OriginMap[]): string {
  const pkgs = byPackage(maps);
  const bare = new Map<string, Origin | null>();
  for (const fns of pkgs.values()) for (const [sym, o] of fns) if (sym.startsWith("$")) bare.set(sym, bare.has(sym) ? null : o);
  return text.replace(SYMBOL, (m, pkg: string | undefined, _colons: string | undefined, name: string) => {
    const o = pkg !== undefined ? pkgs.get(pkg)?.get(name) : bare.get(name);
    return o ? `${m} ${originText(o)}` : m;
  });
}

// A frame line of an SBCL backtrace: "<n>: (...)".
const FRAME = /^\s*\d+: /;

// Whether a line names a symbol of one of the maps' packages, or an emitted name unqualified.
function emitted(line: string, maps: OriginMap[]): boolean {
  const pkgs = byPackage(maps);
  for (const m of line.matchAll(SYMBOL)) {
    const [, pkg, , name] = m;
    if (pkg !== undefined ? pkgs.has(pkg) : name.startsWith("$") && [...pkgs.values()].some((f) => f.has(name))) return true;
  }
  return false;
}

// A frame's function, as SBCL prints it after "<n>: (": a name, or a form such as
// (LAMBDA (X) :IN BEND.CORE::$F) or (FLET G :IN BEND.CORE::$F); the arguments follow it.
function frameHead(line: string): string {
  const s = line.replace(FRAME, "").slice(1);
  if (!s.startsWith("(")) return s.split(/[\s)]/, 1)[0];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return s.slice(0, i + 1);
  }
  return s;
}

// text translated and shortened: its lines that are not frames (the error and its
// message), and the frames of emitted code: frames whose function is one of the maps'
// packages', the runtime's among them when its package has a map. A frame of another
// function (the driver, SBCL's own) is left out, whatever its arguments hold.
export function emittedFrames(text: string, maps: OriginMap[]): string {
  return text
    .split("\n")
    .filter((l) => (FRAME.test(l) ? emitted(frameHead(l), maps) : !/^Backtrace for: /.test(l)))
    .map((l) => translate(l, maps))
    .join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const frames = args.includes("--frames");
  const paths = args.filter((a) => a !== "--frames");
  if (paths.length === 0 || paths.some((a) => a.startsWith("-"))) {
    console.error("usage: bun src/backtrace.ts [--frames] <map.json or directory>... < text");
    process.exit(2);
  }
  const maps = paths.flatMap(readMaps);
  const text = await new Response(Bun.stdin.stream()).text();
  process.stdout.write(frames ? emittedFrames(text, maps) : translate(text, maps));
}
