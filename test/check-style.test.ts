import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { closeOf, fault } from "../tools/check-style.ts";

const why = (...lines: string[]) => fault(lines, 0);

test("a head whose parameters end on its line passes", () => {
  expect(why("export function f(a: string, b: number): string {")).toBeUndefined();
  expect(why("const f = (a: string): string => a;")).toBeUndefined();
  expect(why("  const g = async <T>(a: T): Promise<T> => {")).toBeUndefined();
  expect(why('const f = (a = ")") => a;')).toBeUndefined();
});

test("a head whose parameters go on to the next line fails", () => {
  expect(why("export function f(")).toContain("do not end on it");
  expect(why("const f = (a: string,")).toContain("do not end on it");
  expect(why("const f =", "  (a: A) =>")).toContain("start on the next");
});

test("what is not a definition's head is not judged as one", () => {
  expect(why("const BEND = (() => {")).toBeUndefined();
  expect(why("    function: f.key,")).toBeUndefined();
  expect(why("const long =", '  "a value on its own line";')).toBeUndefined();
  expect(why("const x = f(a,")).toBeUndefined();
});

test("an import or export list on several lines fails", () => {
  expect(why("import {")).toContain("one line");
  expect(why("export type {")).toContain("one line");
  expect(why('import { a, b } from "./x.ts";')).toBeUndefined();
});

test("closeOf passes over parentheses in strings", () => {
  expect(closeOf('f(a, ")", `(`)', 1)).toBe(13);
  expect(closeOf("f(a, (b)", 1)).toBe(-1);
});

test("check-style ignores nested biome.json files under .worktrees", () => {
  const root = join(import.meta.dir, "..");
  const worktrees = join(root, ".worktrees");
  const hadWorktrees = existsSync(worktrees);
  const nested = join(worktrees, "_style_test_tmp");
  mkdirSync(nested, { recursive: true });
  try {
    writeFileSync(join(nested, "biome.json"), "{}\n");
    const r = Bun.spawnSync([process.execPath, join(root, "tools/check-style.ts")], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  } finally {
    rmSync(hadWorktrees ? nested : worktrees, { recursive: true, force: true });
  }
});
