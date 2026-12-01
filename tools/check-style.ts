#!/usr/bin/env bun
// The style check of the TypeScript here (AGENTS.md, "Code style"): bun tools/check-style.ts [--write] [--root <dir> <dir>...]
// It runs the formatter (biome.json: it settles indentation, quotes and where a statement breaks), then checks
// the two things the formatter does not hold: a definition's head is one line, and an import is one line.
// With --write the formatter rewrites the files first. Exit 1 names each line that fails.
// With --root it checks another repository by the same rules: that root's biome.json and node_modules, and the directories named after it.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIRS = ["src", "test", "bench", "tools"];

const FUNCTION_HEAD = /^\s*(export\s+)?(default\s+)?(async\s+)?function[\s*(<]/;
const ARROW_HEAD = /^\s*(export\s+)?const\s+[\w$]+\s*(:[^=]+)?=\s*(async\s*)?(<[^>]*>\s*)?\((?!\()/;
const NAME_ALONE = /^\s*(export\s+)?const\s+[\w$]+\s*(:[^=]+)?=$/;
const ARROW_START = /^\s*(async\s*)?(<[^>]*>\s*)?\(/;
const IMPORT_OPEN = /^\s*(import|export)(\s+type)?\s*\{$/;

/** Where the parenthesis opened at `open` closes on `line`, past string and template text; -1 when it does not. */
export function closeOf(line: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Why line `i` of `lines` breaks the style, or undefined. */
export function fault(lines: string[], i: number): string | undefined {
  const line = lines[i]!;
  if (IMPORT_OPEN.test(line)) return "an import or export list is one line";
  if (NAME_ALONE.test(line) && ARROW_START.test(lines[i + 1] ?? "")) return "a definition's head is one line: its parameters start on the next";
  if (FUNCTION_HEAD.test(line) || ARROW_HEAD.test(line)) {
    const open = line.indexOf("(", line.search(/function\b|=/));
    if (open < 0 || closeOf(line, open) < 0) return "a definition's head is one line: its parameters do not end on it";
  }
  return undefined;
}

if (import.meta.main) {
  const at = process.argv.indexOf("--root");
  const root = at < 0 ? join(import.meta.dir, "..") : resolve(process.argv[at + 1]!);
  const dirs = at < 0 ? DIRS : process.argv.slice(at + 2).filter((a) => !a.startsWith("--"));
  const write = process.argv.includes("--write");
  const biome = Bun.spawnSync([join(root, "node_modules/.bin/biome"), "format", ...(write ? ["--write"] : []), ...dirs], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const formatted = biome.exitCode === 0;
  if (!formatted) process.stderr.write(biome.stdout.toString() + biome.stderr.toString() + "check-style: the formatter would change files: run this check with --write\n");

  const listed = Bun.spawnSync(["git", "ls-files", ...dirs], { cwd: root, stdout: "pipe" }).stdout.toString();
  const files = listed.split("\n").filter((f) => f.endsWith(".ts") && !f.startsWith("test/fixtures/"));

  let faults = 0;
  for (const f of files) {
    const lines = readFileSync(join(root, f), "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const why = fault(lines, i);
      if (why === undefined) continue;
      faults++;
      console.error(`${f}:${i + 1}: ${why}`);
    }
  }
  if (faults > 0) console.error(`check-style: ${faults} line(s) break the style`);
  process.exit(formatted && faults === 0 ? 0 : 1);
}
