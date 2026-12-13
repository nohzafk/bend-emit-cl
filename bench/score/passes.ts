// bun bench/score/passes.ts <report-dir> [--by-module | --reasons]
// Counts what the optional passes did over a whole generated tree. <report-dir> holds one
// <id>.report for each module, the lines the emitter prints with --report:
//   <pass> <Bend def> [<Lisp name>]: applied[, <detail>]
//   <pass> <Bend def> [<Lisp name>]: declined: <condition>
// (a host's generator that runs the emitter with --report <dir> writes such a directory.)
// Prints a table, tab-separated:
//   (no flag)     pass  applied  declined            one row per pass, and a TOTAL
//   --by-module   module  pass  applied  declined    one row per module and pass that has lines
//   --reasons     pass  count  reason                the declined lines of each pass by condition,
//                                                    the names a condition holds replaced by _
// A line that is not a report line ends the run: exit 1.
import * as fs from "node:fs";
import * as path from "node:path";

export interface Line {
  module: string;
  pass: string;
  applied: boolean;
  reason: string; // of a declined line, its names replaced; "" of an applied one
}

/** A declined line's condition with the names of defs, parameters and Lisp forms replaced by _. */
export function reasonOf(condition: string): string {
  return condition
    .replace(/\bparameter (?!of )[^\s:,]+/g, "parameter _")
    .replace(/ may call \S+ and pass one/g, " may call _ and pass one")
    .replace(/ in the Lisp form \S+/g, " in the Lisp form _")
    .replace(/ passed to \S+/g, " passed to _");
}

/** The report line `text` of `module`, or null when it is not one. */
export function parseLine(module: string, text: string): Line | null {
  const m = /^([a-z]+) .*?\]: (?:(applied)(?:, .*)?|declined: (.*))$/.exec(text);
  if (!m) return null;
  return { module, pass: m[1]!, applied: m[2] !== undefined, reason: m[3] === undefined ? "" : reasonOf(m[3]) };
}

/** Every report line under `dir`, the modules in order of their files. */
export function readReports(dir: string): Line[] {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".report")) files.push(p);
    }
  };
  walk(dir);
  const lines: Line[] = [];
  for (const file of files.sort()) {
    const module = path
      .relative(dir, file)
      .replace(/\.report$/, "")
      .split(path.sep)
      .join("/");
    fs.readFileSync(file, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (text === "") return;
        const line = parseLine(module, text);
        if (!line) throw new Error(`${file}:${i + 1}: not a report line: ${text}`);
        lines.push(line);
      });
  }
  return lines;
}

const count = (lines: Line[], key: (l: Line) => string | null): Map<string, number> => {
  const by = new Map<string, number>();
  for (const l of lines) {
    const k = key(l);
    if (k !== null) by.set(k, (by.get(k) ?? 0) + 1);
  }
  return by;
};
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** pass, applied, declined: one row per pass in the lines, by name, and a TOTAL. */
export function byPass(lines: Line[]): string[][] {
  const applied = count(lines, (l) => (l.applied ? l.pass : null));
  const declined = count(lines, (l) => (l.applied ? null : l.pass));
  const passes = [...new Set(lines.map((l) => l.pass))].sort(order);
  const rows = passes.map((p) => [p, String(applied.get(p) ?? 0), String(declined.get(p) ?? 0)]);
  const yes = lines.filter((l) => l.applied).length;
  return [...rows, ["TOTAL", String(yes), String(lines.length - yes)]];
}

/** module, pass, applied, declined: one row per module and pass that has lines. */
export function byModule(lines: Line[]): string[][] {
  const key = (l: Line) => `${l.module}\t${l.pass}`;
  const applied = count(lines, (l) => (l.applied ? key(l) : null));
  const declined = count(lines, (l) => (l.applied ? null : key(l)));
  return [...new Set(lines.map(key))].sort(order).map((k) => [...k.split("\t"), String(applied.get(k) ?? 0), String(declined.get(k) ?? 0)]);
}

/** pass, count, reason: the declined lines; passes by name, a pass's reasons by count, then by text. */
export function byReason(lines: Line[]): string[][] {
  return [...count(lines, (l) => (l.applied ? null : `${l.pass}\t${l.reason}`))]
    .map(([k, n]) => ({ pass: k.slice(0, k.indexOf("\t")), reason: k.slice(k.indexOf("\t") + 1), n }))
    .sort((a, b) => order(a.pass, b.pass) || b.n - a.n || order(a.reason, b.reason))
    .map((r) => [r.pass, String(r.n), r.reason]);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags = args.filter((a) => a.startsWith("--"));
  const pos = args.filter((a) => !a.startsWith("--"));
  const flag = flags[0];
  if (pos.length !== 1 || flags.length > 1 || (flag !== undefined && flag !== "--by-module" && flag !== "--reasons")) {
    console.error("usage: bun bench/score/passes.ts <report-dir> [--by-module | --reasons]");
    process.exit(2);
  }
  const dir = pos[0]!;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`missing path: ${dir}`);
    process.exit(2);
  }
  let lines: Line[] = [];
  try {
    lines = readReports(dir);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const [head, rows] = flag === "--by-module" ? [["module", "pass", "applied", "declined"], byModule(lines)] : flag === "--reasons" ? [["pass", "count", "reason"], byReason(lines)] : [["pass", "applied", "declined"], byPass(lines)];
  console.log([head, ...rows].map((r) => r.join("\t")).join("\n"));
}
