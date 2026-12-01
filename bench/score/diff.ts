// bun bench/score/diff.ts <a> <b> [--time <fraction>]
// What changed between two scoreboards. <a> and <b> are two directories (their tables of the
// same name are compared, and their meta.txt), or two tables. A table is a .tsv file with a
// header; a file named *.raw.tsv is not one. The columns module, pass, workload, reason, def
// and defun name a row; every other column holds a value.
// Prints one line, tab-separated, for each value that differs:
//   table  row  column  a  b  b-a  b/a
// "-" stands for what is not there: the value of a row or a column one side lacks, and the
// difference and the ratio of two values that are not both numbers. Two numbers differ when
// they are not equal, except:
//   a column "... ms" or "compile_s" is a time: it differs beyond --time (0.05), a fraction of
//     a, and by more than 0.05 of its unit, under which a run does not repeat
//   a column "... MB" is a heap: it differs beyond 0.001 of a
//   a column "... x" is the ratio of two other columns: not compared
// After a table's lines: "<table>: <n> of <m> rows differ". A line of meta.txt ("name: value")
// is a row of the table meta.txt. Exit 0; 2 for a call it cannot read.
import * as fs from "node:fs";
import * as path from "node:path";

const KEYS = new Set(["module", "pass", "workload", "reason", "def", "defun"]);
const NUMBER = /^-?\d+(\.\d+)?$/;

export interface Table {
  head: string[]; // the value columns
  rows: Map<string, Map<string, string>>; // row name -> column -> value
}

/** The table in `text`: a header, then one row a line. */
export function readTable(text: string): Table {
  const lines = text.split("\n").filter((l) => l !== "");
  const all = (lines[0] ?? "").split("\t");
  const rows = new Map<string, Map<string, string>>();
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const name = all.flatMap((h, i) => (KEYS.has(h) ? [cells[i] ?? ""] : [])).join(" | ");
    rows.set(name, new Map(all.flatMap((h, i) => (KEYS.has(h) ? [] : [[h, cells[i] ?? "-"] as [string, string]]))));
  }
  return { head: all.filter((h) => !KEYS.has(h)), rows };
}

/** meta.txt as a table of one column: each "name: value" line a row. */
export function readMeta(text: string): Table {
  const rows = new Map<string, Map<string, string>>();
  for (const line of text.split("\n")) {
    const at = line.indexOf(": ");
    if (at > 0) rows.set(line.slice(0, at), new Map([["value", line.slice(at + 2)]]));
  }
  return { head: ["value"], rows };
}

/** How far a number of `column` may move and count as the same: a fraction of a, and an amount; null: not compared. */
export function tolerance(column: string, time: number): { within: number; floor: number } | null {
  if (column.endsWith(" x")) return null;
  if (column.endsWith(" ms") || column === "compile_s") return { within: time, floor: 0.05 };
  if (column.endsWith(" MB")) return { within: 0.001, floor: 0 };
  return { within: 0, floor: 0 };
}

export function differs(a: string, b: string, within: number, floor = 0): boolean {
  if (a === b) return false;
  if (!NUMBER.test(a) || !NUMBER.test(b)) return true;
  const moved = Math.abs(Number(b) - Number(a));
  return moved > within * Math.abs(Number(a)) && moved > floor;
}

const shown = (n: number): string => String(Number(n.toFixed(3)));

/** The lines for table `name`, and how many of its rows differ, of how many. */
export function diffTables(name: string, a: Table, b: Table, time: number): { lines: string[][]; differ: number; rows: number } {
  const lines: string[][] = [];
  const columns = [...a.head, ...b.head.filter((h) => !a.head.includes(h))];
  const names = [...a.rows.keys(), ...[...b.rows.keys()].filter((k) => !a.rows.has(k))];
  let differ = 0;
  for (const row of names) {
    const before = lines.length;
    const ra = a.rows.get(row);
    const rb = b.rows.get(row);
    if (!ra || !rb) lines.push([name, row, "-", ra ? "here" : "-", rb ? "here" : "-", "-", "-"]);
    else
      for (const column of columns) {
        const may = tolerance(column, time);
        const x = ra.get(column) ?? "-";
        const y = rb.get(column) ?? "-";
        if (may === null || !differs(x, y, may.within, may.floor)) continue;
        const both = NUMBER.test(x) && NUMBER.test(y);
        lines.push([name, row, column, x, y, both ? shown(Number(y) - Number(x)) : "-", both && Number(x) !== 0 ? (Number(y) / Number(x)).toFixed(2) : "-"]);
      }
    if (lines.length > before) differ++;
  }
  return { lines, differ, rows: names.length };
}

const tablesOf = (dir: string): string[] =>
  fs
    .readdirSync(dir)
    .filter((f) => f === "meta.txt" || (f.endsWith(".tsv") && !f.endsWith(".raw.tsv")))
    .sort((x, y) => (x === "meta.txt" ? -1 : y === "meta.txt" ? 1 : x < y ? -1 : x > y ? 1 : 0));

/** Every line for the scoreboards `a` and `b`: two directories or two tables. */
export function diffPaths(a: string, b: string, time: number): string[] {
  const out: string[] = [];
  const read = (file: string): Table => (path.basename(file) === "meta.txt" ? readMeta : readTable)(fs.readFileSync(file, "utf8"));
  const one = (name: string, fa: string, fb: string) => {
    const d = diffTables(name, read(fa), read(fb), time);
    for (const l of d.lines) out.push(l.join("\t"));
    out.push(`${name}: ${d.differ} of ${d.rows} rows differ`);
  };
  if (!fs.statSync(a).isDirectory()) {
    one(path.basename(a), a, b);
    return out;
  }
  const ta = tablesOf(a);
  const tb = tablesOf(b);
  for (const name of [...ta, ...tb.filter((f) => !ta.includes(f))]) {
    if (ta.includes(name) && tb.includes(name)) one(name, path.join(a, name), path.join(b, name));
    else out.push(`${name}: only in ${ta.includes(name) ? a : b}`);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const pos: string[] = [];
  let time = 0.05;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--time") time = Number(args[++i]);
    else pos.push(args[i]!);
  }
  const [a, b] = pos;
  const kind = (p: string): string => (fs.existsSync(p) ? (fs.statSync(p).isDirectory() ? "dir" : "file") : "none");
  if (!a || !b || pos.length !== 2 || !(time >= 0)) {
    console.error("usage: bun bench/score/diff.ts <a> <b> [--time <fraction>]");
    process.exit(2);
  }
  for (const p of [a, b])
    if (kind(p) === "none") {
      console.error(`missing path: ${p}`);
      process.exit(2);
    }
  if (kind(a) !== kind(b)) {
    console.error("give two directories or two tables");
    process.exit(2);
  }
  console.log(diffPaths(a, b, time).join("\n"));
}
