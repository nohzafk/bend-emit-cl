import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compare, sameFile } from "../bench/gen-same.ts";

const buf = (s: string) => Buffer.from(s);

test("a .lisp file is the same when only blanks, line breaks and comments differ", () => {
  expect(sameFile("a.lisp", buf("(defun f (x)\n  ;; note\n  (g x \"a  b\"))\n"), buf("(defun f (x) (g x \"a  b\"))"))).toBeNull();
});

test("a .lisp file differs when a form does, and the line says where", () => {
  expect(sameFile("a.lisp", buf("(defun f (x) (g x))"), buf("(defun f (x) (h x))"))).toBe("at 0.3.0: g | h");
  expect(sameFile("a.lisp", buf("(a) (b)"), buf("(a)"))).toBe("at 1: (b) | <nothing>");
  expect(sameFile("a.lisp", buf('(f "a b")'), buf('(f "a  b")'))).not.toBeNull();
});

test("any other file is compared byte for byte", () => {
  expect(sameFile("a.map.json", buf("{ }"), buf("{}"))).toBe("the bytes differ");
});

test("two trees: a file in one only and a file that differs each get a line", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gen-same-"));
  const put = (d: string, f: string, s: string) => {
    fs.mkdirSync(path.dirname(path.join(root, d, f)), { recursive: true });
    fs.writeFileSync(path.join(root, d, f), s);
  };
  put("a", "x.lisp", "(f 1)");
  put("b", "x.lisp", "(f\n 1)");
  put("a", "k/y.lisp", "(f 1)");
  put("b", "k/y.lisp", "(f 2)");
  put("a", "only-a.lisp", "");
  put("b", "only-b.lisp", "");
  const { files, lines } = compare(path.join(root, "a"), path.join(root, "b"));
  expect(files).toBe(3);
  expect(lines).toEqual([
    "k/y.lisp: at 0.1: 1 | 2",
    `only-a.lisp: only in ${path.join(root, "a")}`,
    `only-b.lisp: only in ${path.join(root, "b")}`,
  ]);
  fs.rmSync(root, { recursive: true });
});

test("compares defbend forms without rewriting them as defuns", () => {
  const bend = buf("(bend.rt:defbend (f :inline) ((x t)) * x)");
  expect(sameFile("a.lisp", bend, buf(";; bend: f f.bend:1\n(bend.rt:defbend (f :inline)\n  ((x t)) * x)"))).toBeNull();
  expect(sameFile("a.lisp", bend, buf("(defun f (x) x)"))).not.toBeNull();
});
