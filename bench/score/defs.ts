// bun bench/score/defs.ts <gen-dir> [--defuns | --check <file>]
// What each def of a generated directory (ORDER and <id>.lisp) ended as, counted in its Lisp.
// A def is a defun whose name starts with $; its variants are the defuns named <def>$<suffix>
// (the twins the passes make), and they count as that def.
//   loop      1 when the defun is a loop (a loop macro or a cl:prog with :loop), else 0
//   self      calls of the def or a variant of it that run where they stand: one frame each
//   lazyself  such calls under a lambda: they run when the closure or the thunk does
//   span      bstr-span: a string taken as its characters, an index and an end
//   tail      bstr-tail: a slice made to step a string by one character
//   slice     bstr-slice-tail: a cursor made a slice again
//   strnode   bstr-con, bstr-append: a rope node
//   cons      cons, list, cl:push
//   make      make-<record>: a record, a tuple, a slice made by hand
//   thunk     make-bthunk
//   lambda    a lambda that is not a thunk's
//   bforce    reads of a parameter that may hold a thunk
// Prints a table, tab-separated:
//   (no flag)   module  def  variants  <a column per count>   a count as lo..hi over the variants
//   --defuns    module  defun  <a column per count>
//   --check     nothing when every line of <file> holds; else the lines that do not, and exit 1.
//               A line: module <tab> def <tab> conditions, each <count><op><number> with op one
//               of = <= >=, separated by spaces; a condition holds when every variant meets it,
//               some:<condition> when one of them does, loop:<condition> when every variant
//               that is a loop does, and cur:<condition> when every variant that walks a string
//               by a cursor (a $cur in its name) does and there is one, and curloop:<condition>
//               when every such variant that is a loop does and there is one. Empty lines and lines
//               that start with # are skipped.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { frameLoopForm } from "../../src/codegen/frame-loop-form.ts";
import { sx_parse, type Sx } from "../../src/codegen/lisp-forms.ts";

import { defForm, type Form } from "../../src/codegen/def-text.ts";

export const COUNTS = ["loop", "self", "lazyself", "span", "tail", "slice", "strnode", "cons", "make", "thunk", "lambda", "bforce"] as const;
export type Count = (typeof COUNTS)[number];
export type Counts = Record<Count, number>;
export interface Defun {
  module: string;
  defun: string;
  def: string;
  counts: Counts;
}

const HEADS: Record<string, Count> = {
  "bstr-span": "span",
  "bstr-tail": "tail",
  "bstr-slice-tail": "slice",
  "bstr-con": "strnode",
  "bstr-append": "strnode",
  cons: "cons",
  collect: "cons",
  list: "cons",
  "cl:push": "cons",
  "make-bthunk": "thunk",
  bforce: "bforce",
};
const isLambda = (x: Form): boolean => Array.isArray(x) && (x[0] === "lambda" || x[0] === "cl:lambda");

/** The def a defun belongs to: its name up to the second $. */
export function defOf(defun: string): string {
  const at = defun.indexOf("$", 1);
  return at < 0 ? defun : defun.slice(0, at);
}

/** The counts of one defun form. */
export function countDefun(form: Sx[]): Counts {
  const c = Object.fromEntries(COUNTS.map((k) => [k, 0])) as Counts;
  const parsed = defForm(form);
  if (!parsed) throw new Error("expected a function definition");
  const def = defOf(parsed.name);
  const walk = (x: Form, underLambda: boolean, thunkBody: boolean) => {
    if (!Array.isArray(x)) return;
    const head = x[0];
    if (head === "frame-loop") {
      walk(frameLoopForm(x as Sx[]), underLambda, false);
      return;
    }
    if (typeof head === "string") {
      if (head === "tail-loop" || head === "collect-loop" || head === "buffer-loop" || (head === "cl:prog" && x.includes(":loop"))) c.loop = 1;
      if (head === def || head.startsWith(def + "$")) c[underLambda ? "lazyself" : "self"]++;
      const k = HEADS[head];
      if (k) c[k]++;
      else if (head.startsWith("make-")) c.make++;
      if (isLambda(x)) {
        if (!thunkBody) c.lambda++;
        for (const y of x.slice(2)) walk(y, true, false);
        return;
      }
    }
    for (const y of x) walk(y, underLambda, head === "make-bthunk" && isLambda(y));
  };
  for (const x of parsed.body) walk(x, false, false);
  return c;
}

/** The defuns of a module's text whose names start with $, in order. */
export function defunsOf(module: string, text: string): Defun[] {
  const out: Defun[] = [];
  for (const form of sx_parse(text)) {
    const def = defForm(form);
    if (!def?.name.startsWith("$") || !Array.isArray(form)) continue;
    out.push({ module, defun: def.name, def: defOf(def.name), counts: countDefun(form) });
  }
  return out;
}

/** Every such defun under `genDir`, the modules in ORDER. */
export function readGen(genDir: string): Defun[] {
  const out: Defun[] = [];
  for (const id of readFileSync(join(genDir, "ORDER"), "utf8").split(/\r?\n/)) {
    if (id !== "") out.push(...defunsOf(id, readFileSync(join(genDir, id + ".lisp"), "utf8")));
  }
  return out;
}

/** The defuns by module and def, in the order they came. */
export function byDef(defuns: Defun[]): Map<string, Defun[]> {
  const by = new Map<string, Defun[]>();
  for (const d of defuns) {
    const k = `${d.module}\t${d.def}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push(d);
  }
  return by;
}

const range = (ds: Defun[], k: Count): string => {
  const lo = Math.min(...ds.map((d) => d.counts[k]));
  const hi = Math.max(...ds.map((d) => d.counts[k]));
  return lo === hi ? String(lo) : `${lo}..${hi}`;
};

/** The lines of `text` that do not hold of `defuns`, each with why. */
export function check(defuns: Defun[], text: string): string[] {
  const by = byDef(defuns);
  const bad: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "" || line.startsWith("#")) return;
    const [module, def, conds] = line.split("\t");
    const at = `line ${i + 1}: ${module} ${def}`;
    if (!module || !def || !conds) return void bad.push(`line ${i + 1}: not module, def, conditions: ${line}`);
    const ds = by.get(`${module}\t${def}`);
    if (!ds) return void bad.push(`${at}: no such def`);
    for (const cond of conds.split(" ").filter((x) => x !== "")) {
      const m = /^(some:|loop:|cur:|curloop:)?([a-z]+)(<=|>=|=)(\d+)$/.exec(cond);
      if (!m || !(COUNTS as readonly string[]).includes(m[2]!)) {
        bad.push(`${at}: not a condition: ${cond}`);
        continue;
      }
      const [k, op, n] = [m[2] as Count, m[3]!, Number(m[4])];
      const of = m[1] === "loop:" ? ds.filter((d) => d.counts.loop > 0) : m[1] === "cur:" ? ds.filter((d) => d.defun.includes("$cur")) : m[1] === "curloop:" ? ds.filter((d) => d.defun.includes("$cur") && d.counts.loop > 0) : ds;
      if ((m[1] === "cur:" || m[1] === "curloop:") && of.length === 0) {
        bad.push(`${at}: ${cond} fails: no variant ${m[1] === "cur:" ? "walks by a cursor" : "that walks by a cursor is a loop"}`);
        continue;
      }
      const fails = of.filter((d) => !(op === "=" ? d.counts[k] === n : op === "<=" ? d.counts[k] <= n : d.counts[k] >= n));
      if (m[1] === "some:" ? fails.length === of.length : fails.length > 0) bad.push(`${at}: ${cond} fails: ${fails.map((d) => `${d.defun} has ${k}=${d.counts[k]}`).join(", ")}`);
    }
  });
  return bad;
}

if (import.meta.main) {
  const [genDir, flag, file, ...extra] = process.argv.slice(2);
  const ok = genDir && extra.length === 0 && (flag === undefined || (flag === "--defuns" && file === undefined) || (flag === "--check" && file !== undefined));
  if (!ok) {
    console.error("usage: bun bench/score/defs.ts <gen-dir> [--defuns | --check <file>]");
    process.exit(2);
  }
  let defuns: Defun[] = [];
  let conds = "";
  try {
    statSync(genDir!);
    defuns = readGen(genDir!);
    if (flag === "--check") conds = readFileSync(file!, "utf8");
  } catch (e) {
    console.error(`missing path: ${(e as NodeJS.ErrnoException).path ?? genDir}`);
    process.exit(2);
  }
  if (flag === "--check") {
    const bad = check(defuns, conds);
    if (bad.length) {
      console.error(bad.join("\n"));
      process.exit(1);
    }
  } else if (flag === "--defuns") {
    console.log([["module", "defun", ...COUNTS], ...defuns.map((d) => [d.module, d.defun, ...COUNTS.map((k) => d.counts[k])])].map((r) => r.join("\t")).join("\n"));
  } else {
    const rows = [...byDef(defuns)].map(([k, ds]) => [k, ds.length, ...COUNTS.map((c) => range(ds, c))]);
    console.log([["module", "def", "variants", ...COUNTS], ...rows].map((r) => r.join("\t")).join("\n"));
  }
}
