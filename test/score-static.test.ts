import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../bench/score-static.ts");
let dir: string;
let gen: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bend-emit-cl-score-"));
  gen = join(dir, "gen");
  mkdirSync(join(gen, "kit"), { recursive: true });
  writeFileSync(join(gen, "ORDER"), "z-first\n\nkit/second\n");
  writeFileSync(join(gen, "z-first.lisp"), [
    ";; bend: one /checkout/vendor/bend/bend2/base.bend:57",
    "(defun $one ()",
    "  (bforce (bforce (make-bthunk (bend.base::$go)))))",
    "; caf\u00e9",
    "",
  ].join("\n"));
  writeFileSync(join(gen, "kit/second.lisp"), [
    "(defun $two () (ecase $pc (0 (kit.extra-2:$go))))",
    "(defun $end () (make-bthunk (make-bthunk nil)))",
    "  (defun $indented () (bforce) (make-bthunk))",
    "",
  ].join("\n"));
  mkdirSync(join(dir, "no-order"));
  mkdirSync(join(dir, "no-module"));
  writeFileSync(join(dir, "no-module", "ORDER"), "present\nmissing\n");
  writeFileSync(join(dir, "no-module", "present.lisp"), "(defun $present ())\n");
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function score(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const header = "module\tbytes\tdefuns\tbforce\tthunks\tpc\txcalls\txcalls_base";

test("scores every module in ORDER and sums each column", () => {
  expect(score(gen)).toEqual({ code: 0, err: "", out: [
    header,
    "z-first\t75\t1\t2\t1\t0\t1\t1",
    "kit/second\t144\t2\t0\t2\t1\t1\t0",
    "TOTAL\t219\t3\t2\t3\t1\t2\t1",
    "",
  ].join("\n") });
});

test("origin options do not count toward the size of the code", () => {
  const scored = join(dir, "origins");
  mkdirSync(scored);
  writeFileSync(join(scored, "ORDER"), "one\n");
  const file = join(scored, "one.lisp");
  writeFileSync(file, '(defbend (f :inline) () list nil)\n');
  const plain = score(scored);
  expect(plain.code).toBe(0);
  writeFileSync(file, '(defbend (f :inline :entry (:from "f" "one:2") (:twin $parent "record parameters split")) () list nil)\n');
  expect(score(scored)).toEqual(plain);
});

test("counts calls and dispatches when their arguments start on another line", () => {
  const wrapped = join(dir, "wrapped");
  mkdirSync(wrapped);
  writeFileSync(join(wrapped, "ORDER"), "wrap\n");
  writeFileSync(join(wrapped, "wrap.lisp"), `(defun f ()
  (bforce
    (make-bthunk
      (cl:ecase
        $pc
        (0 (bend.base::$go))))))
`);
  const result = score(wrapped);
  expect(result.code).toBe(0);
  expect(result.out.split("\n")[1]?.split("\t").slice(2)).toEqual(["1", "1", "1", "1", "1", "1"]);
});

test("--base-package changes which calls count as base calls", () => {
  expect(score(gen, "--base-package", "kit.extra-2")).toEqual({ code: 0, err: "", out: [
    header,
    "z-first\t75\t1\t2\t1\t0\t1\t0",
    "kit/second\t144\t2\t0\t2\t1\t1\t1",
    "TOTAL\t219\t3\t2\t3\t1\t2\t1",
    "",
  ].join("\n") });
});

test.each([
  ["no-dir", ""],
  ["no-order", "ORDER"],
  ["no-module", "missing.lisp"],
])("reports a missing path in %s without writing any rows", (input, missing) => {
  const genDir = join(dir, input);
  expect(score(genDir)).toEqual({ code: 2, out: "", err: "Missing path: " + join(genDir, missing) + "\n" });
});

test("scores a defun and its defbend with the same counts and their actual byte sizes", () => {
  const legacy = "(defun $step (x) (bforce x))";
  const bend = "(bend.rt:defbend $step ((x t)) * (bforce x))";
  const make = (name: string, text: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    writeFileSync(join(path, "ORDER"), "step\n");
    writeFileSync(join(path, "step.lisp"), text);
    return path;
  };
  const old = score(make("old-def", legacy.padEnd(bend.length)));
  expect(old).toEqual({ code: 0, err: "", out: [header,
    `step\t${bend.length}\t1\t1\t0\t0\t0\t0`, `TOTAL\t${bend.length}\t1\t1\t0\t0\t0\t0`, ""].join("\n") });
  expect(score(make("new-def", bend))).toEqual(old);
  expect(score(make("unpadded-def", legacy)).out).toBe(old.out.replaceAll(`\t${bend.length}\t`, `\t${legacy.length}\t`));
});
