import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {} from "../bench/score-names.ts";

const cli = join(import.meta.dir, "../bench/score-names.ts");
const a = "z-first";
const b = "kit/second";
const source = `
(defpackage #:EXAMPLE (:use #:CL #:Z #:A) (:export #:ZED #:Public) (:shadow #:MAP))
(in-package #:EXAMPLE)
(defstruct (POINT (:constructor build-point (x &optional y)))
  (x 0 :read-only t) y)
(defstruct PAIR left (right nil))
(defun PUBLIC (thing
               &optional (n 3)) thing)
(defun (setf PUBLIC) (value object) value)
(defun $internal () nil)
(defgeneric call-it (x y))
(defmethod call-it :around ((x point) y) y)
(defmacro MAC (x) x)
(define-compiler-macro cm (x) x)
(defparameter X 0)
(defvar Y 0)
(defconstant Z 0)
(sb-ext:defglobal G 0)
(define-load-time-global H 0)
(deftype wide (n) '(unsigned-byte   32))
(declaim (inline public) (ftype (function (point) fixnum) PUBLIC (setf PUBLIC) $internal))
(mystery '(1 2))
`;
let tmp: string;
let gen: string;

function fixture(path: string, files: Record<string, string>, order = [a, b]): string {
  const dir = join(tmp, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ORDER"), order.join("\n") + "\n");
  for (const [id, text] of Object.entries(files)) {
    const path = join(dir, `${id}.lisp`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

function image(path: string, text = source, order = [a, b]): string {
  return fixture(path, { [a]: text, [b]: "(defun extra () nil)" }, order);
}

function score(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const row = (kind: string, name: string, detail = "", id = a) => `${id}\t${kind}\t${name}\t${detail}`;
const output = (...lines: string[]) => lines.join("\n") + "\n";

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "bend-emit-cl-names-"));
  gen = image("gen");
});
afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test.each([
  ["order", a, "1"],
  ["package", "example", "cl z a"],
  ["export", "public", ""],
  ["shadow", "map", ""],
  ["struct", "point", "build-point (x &optional y) x y"],
  ["struct", "pair", "make-pair left right"],
  ["fun", "public", "(thing &optional (n 3))"],
  ["fun", "(setf public)", "(value object)"],
  ["fun", "call-it", "(x y)"],
  ["fun", "call-it", "((x point) y)"],
  ["macro", "mac", "(x)"],
  ["macro", "cm", "(x)"],
  ["var", "x", "defparameter"],
  ["var", "y", "defvar"],
  ["var", "z", "defconstant"],
  ["var", "g", "sb-ext:defglobal"],
  ["var", "h", "define-load-time-global"],
  ["type", "wide", "(n) '(unsigned-byte 32)"],
  ["ftype", "public", "(function (point) fixnum)"],
  ["ftype", "(setf public)", "(function (point) fixnum)"],
  ["other", "mystery", "'(1 2)"],
])("lists a %s row for %s with exact detail", (kind, name, detail) => {
  const result = score(gen);
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.out.split("\n")).toContain(row(kind, name, detail));
});

test("omits internal functions and their ftypes", () => {
  const out = score(gen).out;
  expect(out).not.toContain("$internal");
});

test("omits in-package and declarations other than ftype", () => {
  const dir = fixture("ignored", { [a]: "(in-package #:example) (declaim (inline x))" }, [a]);
  expect(score(dir)).toEqual({ code: 0, out: output(row("order", a, "1")), err: "" });
});

test.each([
  ["eval-when", "(:load-toplevel)"], ["progn", ""], ["macrolet", "((not-a-body () nil))"],
  ["let", "((not-a-body nil))"], ["locally", ""],
])("reads the body of %s as top-level forms", (operator, args) => {
  const dir = fixture(operator, { [a]: `(${operator} ${args} (defun Nested (x) x))` }, [a]);
  expect(score(dir)).toEqual({ code: 0, out: output(row("fun", "nested", "(x)"), row("order", a, "1")), err: "" });
});

test.each([
  ["string", '"(defun fake ())"'],
  ["line comment", "; (defun fake ())"],
  ["nested block comment", "#| #| nested |# (defun fake ()) |#"],
])("does not find a form in a %s", (kind, text) => {
  const dir = fixture(kind, { [a]: text }, [a]);
  expect(score(dir)).toEqual({ code: 0, out: output(row("order", a, "1")), err: "" });
});

test("reads conditionals, characters, quoted symbols and quote syntax", () => {
  const text = String.raw`#+SBCL (defun |Odd;Name| (&optional (x #\)) (y #\;) (s "(text)")) 'x)
#-sbcl (defun absent ())
#+another (defun unknown ())
#-second (defvar negative 1)`;
  const dir = fixture("syntax", { [a]: text }, [a]);
  expect(score(dir)).toEqual({ code: 0, err: "", out: output(
    row("fun", "|odd;name|", String.raw`(&optional (x #\)) (y #\;) (s "(text)"))`),
    row("order", a, "1"),
    row("other", "#+another", "(defun unknown ())"),
    row("other", "#+second", "(defvar negative 1)"),
  ) });
});

test("sorts by kind, name and detail in each module, preserving module order", () => {
  const dir = fixture("sort", { [a]: "(defun z ()) (defmethod x ((y z))) (defgeneric x (y))", [b]: "" });
  expect(score(dir)).toEqual({ code: 0, err: "", out: output(
    row("fun", "x", "((y z))"), row("fun", "x", "(y)"), row("fun", "z", "()"),
    row("order", a, "1"), row("order", b, "2", b),
  ) });
});

test("compares equal directories without writing a diff", () => {
  expect(score(gen, "--against", image("equal"))).toEqual({ code: 0, out: "", err: "" });
});

test("reports only the changed parameter list", () => {
  const changed = image("parameters", source.replace("(n 3)", "(n 4)"));
  expect(score(gen, "--against", changed)).toEqual({ code: 1, err: "", out: output(
    "- " + row("fun", "public", "(thing &optional (n 3))"),
    "+ " + row("fun", "public", "(thing &optional (n 4))"),
  ) });
});

test("reports only the removed export", () => {
  const changed = image("export", source.replace(" #:ZED", ""));
  expect(score(gen, "--against", changed)).toEqual({ code: 1, err: "", out: output("- " + row("export", "zed")) });
});

test("reports only the renamed struct slot", () => {
  const changed = image("slot", source.replace("(right nil)", "(other nil)"));
  expect(score(gen, "--against", changed)).toEqual({ code: 1, err: "", out: output(
    "- " + row("struct", "pair", "make-pair left right"),
    "+ " + row("struct", "pair", "make-pair left other"),
  ) });
});

test("reports swapped ORDER positions in the first directory's order", () => {
  const changed = image("swapped", source, [b, a]);
  expect(score(gen, "--against", changed)).toEqual({ code: 1, err: "", out: output(
    "- " + row("order", a, "1"), "+ " + row("order", a, "2"),
    "- " + row("order", b, "2", b), "+ " + row("order", b, "1", b),
  ) });
});

test("groups extra modules after the first directory's modules", () => {
  const dir = fixture("extra", { [b]: "(defun extra () nil)", third: "" }, ["third", b]);
  const base = fixture("fewer", { [b]: "(defun extra () nil)" }, [b]);
  expect(score(base, "--against", dir)).toEqual({ code: 1, err: "", out: output(
    "- " + row("order", b, "1", b), "+ " + row("order", b, "2", b),
    "+ " + row("order", "third", "1", "third"),
  ) });
});

test.each([
  ["directory", "no-dir", ""], ["ORDER", "no-order", "ORDER"], ["module", "no-module", "z-first.lisp"],
])("exits 2 on a missing %s", (kind, path, missing) => {
  const dir = join(tmp, path);
  if (kind === "ORDER") mkdirSync(dir);
  if (kind === "module") fixture(path, {}, [a]);
  expect(score(dir)).toEqual({ code: 2, out: "", err: `Missing path: ${join(dir, missing)}\n` });
});

test.each([[], ["dir", "--against"], ["a", "--other", "b"], ["a", "--against", "b", "extra"]])(
  "exits 2 with usage for bad arguments %j", (...args) => {
    expect(score(...args)).toEqual({ code: 2, out: "", err: "Usage: bun bench/score-names.ts <gen-dir> [--against <gen-dir>]\n" });
  },
);

test("lists equivalent public defun and defbend names and ftypes", () => {
  const old = fixture("old-def", { [a]: `
(declaim (ftype (function (list) (values list &optional)) elevate))
(defun elevate (x) x)
(declaim (ftype (function (t) *) call-it))
(defun call-it (f) (funcall f))
(declaim (ftype (function (t) (values a b &optional)) split))
(defun split (x) (values x x))` }, [a]);
  const bend = fixture("new-def", { [a]: `
(bend.rt:defbend (elevate :inline :kept) ((x list)) list x)
(defbend call-it ((f t)) * (funcall f))
(defbend split ((x t)) (values a b) (values x x))` }, [a]);
  expect(score(old)).toEqual({ code: 0, err: "", out: output(
    row("ftype", "call-it", "(function (t) *)"),
    row("ftype", "elevate", "(function (list) (values list &optional))"),
    row("ftype", "split", "(function (t) (values a b &optional))"),
    row("fun", "call-it", "(f)"), row("fun", "elevate", "(x)"), row("fun", "split", "(x)"), row("order", a, "1"),
  ) });
  expect(score(bend)).toEqual(score(old));
});
