import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
import { C } from "../context.ts";
import { die, type Name } from "../emit-support.ts";
import { defsIn } from "./def-text.ts";
import { tld_of } from "../frontend/terms.ts";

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
export function originResolver(seen: Map<string, string | null>, pubs: Map<string, Name>): (name: string) => Origin {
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
export function originLines(texts: string[], origin: (name: string) => Origin, out: Map<string, Origin>): string[] {
  return texts.map((text) => {
    let result = "";
    let from = 0;
    for (const { name, formStart } of defsIn(text)) {
      const o = origin(name);
      const sym = name.toUpperCase();
      if (out.has(sym)) die(`two defuns of ${name}`);
      out.set(sym, o);
      result += text.slice(from, formStart) + `;; bend: ${o.def} ${o.file}:${o.line}${o.variant ? ", " + o.variant : ""}\n`;
      from = formStart;
    }
    return result + text.slice(from);
  });
}

export function writeOriginMap(lispPath: string, pkg: string, fns: Map<string, Origin>): void {
  const map = { package: pkg, functions: Object.fromEntries(fns) };
  fs.writeFileSync(lispPath.replace(/\.lisp$/, ".map.json"), JSON.stringify(map, null, 1) + "\n");
}
