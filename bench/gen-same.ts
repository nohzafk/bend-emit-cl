// bun bench/gen-same.ts <dir-a> <dir-b>
// Says whether two generated trees hold the same Lisp. A .lisp file is compared as the list of
// s-expressions it reads as, so blanks, line breaks and comments do not count; every other
// file is compared byte for byte. Prints one line for each file that differs or is in one tree
// only, then a line with the counts. Exit 0: the same; 1: not; 2: a path is missing.
import * as fs from "node:fs";
import * as path from "node:path";
import { sx_parse } from "../src/codegen/lisp-forms.ts";
import type { Sx } from "../src/codegen/lisp-forms.ts";

/** The files under `dir`, as paths from it, in order. */
export function filesOf(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
}

/** Where two trees first differ, as a path of indexes with the two forms cut short; null when they do not. */
export function firstDiff(a: Sx, b: Sx, at: number[] = []): string | null {
  if (typeof a === "string" || typeof b === "string") {
    return a === b ? null : `at ${at.join(".")}: ${show(a)} | ${show(b)}`;
  }
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length || i >= b.length) return `at ${[...at, i].join(".")}: ${show(a[i])} | ${show(b[i])}`;
    const d = firstDiff(a[i]!, b[i]!, [...at, i]);
    if (d) return d;
  }
  return null;
}
const flat = (x: Sx): string => (typeof x === "string" ? x : `(${x.map(flat).join(" ")})`);
const show = (x: Sx | undefined): string => (x === undefined ? "<nothing>" : flat(x).slice(0, 80));

/** null when the two texts of the file `name` are the same, else what differs. */
export function sameFile(name: string, a: Buffer, b: Buffer): string | null {
  if (a.equals(b)) return null;
  if (!name.endsWith(".lisp")) return "the bytes differ";
  return firstDiff(sx_parse(a.toString("utf8")), sx_parse(b.toString("utf8")));
}

/** One line for each file that differs or is in one tree only. */
export function compare(dirA: string, dirB: string): { files: number; lines: string[] } {
  const a = filesOf(dirA);
  const b = new Set(filesOf(dirB));
  const lines: string[] = [];
  for (const f of a) {
    if (!b.delete(f)) lines.push(`${f}: only in ${dirA}`);
    else {
      const d = sameFile(f, fs.readFileSync(path.join(dirA, f)), fs.readFileSync(path.join(dirB, f)));
      if (d) lines.push(`${f}: ${d}`);
    }
  }
  for (const f of [...b].sort()) lines.push(`${f}: only in ${dirB}`);
  return { files: a.length, lines };
}

if (import.meta.main) {
  const dirs = process.argv.slice(2);
  if (dirs.length !== 2) {
    console.error("usage: bun bench/gen-same.ts <dir-a> <dir-b>");
    process.exit(2);
  }
  for (const d of dirs) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
      console.error(`missing path: ${d}`);
      process.exit(2);
    }
  }
  const { files, lines } = compare(dirs[0]!, dirs[1]!);
  for (const l of lines) console.log(l);
  console.log(lines.length === 0 ? `same: ${files} files` : `differs: ${lines.length} of ${files} files`);
  process.exit(lines.length === 0 ? 0 : 1);
}
