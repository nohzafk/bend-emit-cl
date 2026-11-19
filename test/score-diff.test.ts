import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { diffPaths, diffTables, differs, readMeta, readTable, tolerance } from "../bench/score-diff";

const board = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "score-diff-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};
const tsv = (...rows: string[][]): string => rows.map((r) => r.join("\t")).join("\n") + "\n";

test("the columns module, pass, workload and reason name a row; the others hold its values", () => {
  const t = readTable(tsv(["module", "pass", "applied", "declined"], ["turn/loop", "pairs", "3", "1"], ["base", "eager", "0", "9"]));
  expect(t.head).toEqual(["applied", "declined"]);
  expect([...t.rows.keys()]).toEqual(["turn/loop | pairs", "base | eager"]);
  expect(t.rows.get("base | eager")!.get("declined")).toBe("9");
  expect([...readTable(tsv(["pass", "count", "reason"], ["pairs", "7", "no room"])).rows.keys()]).toEqual(["pairs | no room"]);
});

test("a line of meta.txt is a row", () => {
  const t = readMeta("emitter: abc1234 (changed since)\nsbcl: 2.6.10\n");
  expect(t.rows.get("emitter")!.get("value")).toBe("abc1234 (changed since)");
  expect(t.rows.get("sbcl")!.get("value")).toBe("2.6.10");
});

test("a time may move by --time and by 0.05 of its unit, a heap by a thousandth, a count not at all; a ratio is not compared", () => {
  expect(tolerance("file ms", 0.05)).toEqual({ within: 0.05, floor: 0.05 });
  expect(tolerance("compile_s", 0.1)).toEqual({ within: 0.1, floor: 0.05 });
  expect(tolerance("whole MB", 0.05)).toEqual({ within: 0.001, floor: 0 });
  expect(tolerance("speed3 x", 0.05)).toBeNull();
  expect(tolerance("bforce", 0.05)).toEqual({ within: 0, floor: 0 });
  expect(differs("0.02", "0.03", 0.05, 0.05)).toBe(false);
  expect(differs("0.20", "0.30", 0.05, 0.05)).toBe(true);
  expect(differs("100.0", "100.2", 0.05, 0.05)).toBe(false);
  expect(differs("100.0", "104.9", 0.05)).toBe(false);
  expect(differs("100.0", "105.1", 0.05)).toBe(true);
  expect(differs("100.0", "94.9", 0.05)).toBe(true);
  expect(differs("12", "13", 0)).toBe(true);
  expect(differs("1.0", "1", 0)).toBe(false);
  expect(differs("0", "0.01", 0.05)).toBe(true);
  expect(differs("N", "N", 0)).toBe(false);
  expect(differs("N", "3:4,", 0)).toBe(true);
  expect(differs("-", "4", 0.05)).toBe(true);
});

test("each value that differs is a line; a row or a column of one side is said so", () => {
  const a = readTable(tsv(["workload", "file ms", "file x", "file MB", "result"], ["short", "100.00", "1.00", "50.000", "N"], ["gone", "1.00", "1.00", "1.000", "T"], ["same", "5.00", "1.00", "2.000", "T"]));
  const b = readTable(tsv(["workload", "file ms", "file x", "file MB", "result", "whole ms"], ["short", "50.00", "0.50", "50.010", "F", "9.00"], ["same", "5.10", "1.02", "2.000", "T", "-"], ["new", "2.00", "1.00", "1.000", "T", "1.00"]));
  const d = diffTables("bench.tsv", a, b, 0.05);
  expect(d.lines).toEqual([
    ["bench.tsv", "short", "file ms", "100.00", "50.00", "-50", "0.50"],
    ["bench.tsv", "short", "result", "N", "F", "-", "-"],
    ["bench.tsv", "short", "whole ms", "-", "9.00", "-", "-"],
    ["bench.tsv", "gone", "-", "here", "-", "-", "-"],
    ["bench.tsv", "new", "-", "-", "here", "-", "-"],
  ]);
  expect(d.differ).toBe(3);
  expect(d.rows).toBe(4);
});

test("two directories: the tables of the same name, meta.txt first, raw tables left out", () => {
  const a = board({
    "meta.txt": "emitter: aaa\nsbcl: 2.6.10\n",
    "static.tsv": tsv(["module", "bytes", "bforce"], ["base", "10", "4"], ["TOTAL", "10", "4"]),
    "notes.raw.tsv": tsv(["module", "where", "note"], ["base", "f", "x"]),
    "old.tsv": tsv(["module", "n"], ["base", "1"]),
  });
  const b = board({
    "meta.txt": "emitter: bbb\nsbcl: 2.6.10\n",
    "static.tsv": tsv(["module", "bytes", "bforce"], ["base", "10", "1"], ["TOTAL", "10", "1"]),
    "notes.raw.tsv": tsv(["module", "where", "note"], ["base", "g", "y"]),
  });
  expect(diffPaths(a, b, 0.05)).toEqual([
    "meta.txt\temitter\tvalue\taaa\tbbb\t-\t-",
    "meta.txt: 1 of 2 rows differ",
    `old.tsv: only in ${a}`,
    "static.tsv\tbase\tbforce\t4\t1\t-3\t0.25",
    "static.tsv\tTOTAL\tbforce\t4\t1\t-3\t0.25",
    "static.tsv: 2 of 2 rows differ",
  ]);
  expect(diffPaths(path.join(a, "static.tsv"), path.join(a, "static.tsv"), 0.05)).toEqual(["static.tsv: 0 of 2 rows differ"]);
});

test("a call it cannot read exits 2", () => {
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "bench", "score-diff.ts"), ...args]);
  const a = board({ "static.tsv": tsv(["module", "bytes"], ["base", "10"]) });
  expect(run(a).exitCode).toBe(2);
  expect(run(a, path.join(a, "none")).exitCode).toBe(2);
  expect(run(a, path.join(a, "static.tsv")).exitCode).toBe(2);
  const ok = run(a, a);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString()).toBe("static.tsv: 0 of 1 rows differ\n");
});
