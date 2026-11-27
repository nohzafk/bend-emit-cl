import { expect, test } from "bun:test";
import { readLisp } from "../src/codegen/def-text.ts";
import { layoutDef } from "../src/codegen/print-layout.ts";

const def = (body: string) => `(defbend f () * ${body})`;
const parse = (text: string) => [...readLisp(text, false, { source: true })].map(({ form }) => form);
function check(input: string, expected = input) {
  const text = layoutDef(def(input));
  expect(parse(text)).toEqual(parse(def(expected)));
  expect(layoutDef(text)).toBe(text);
}

test("R1 turns only a two-clause, single-expression cond with a t fallback into if", () => {
  check("(cond ((p) (a)) (T (b)))", "(if (p) (a) (b))");
  for (const body of [
    "(cond ((p) a))",
    "(cond ((p) a) ((q) b) (t c))",
    "(cond ((p) a) ((q) b))",
    "(cond ((p) a b) (t c))",
    "(cond ((p) a) (t b c))",
    "(cond ((p)) (t b))",
    "(cond ((p) a) (t))",
  ]) check(body);
});

test("R2 merges consecutive let* bindings in order before R3 can rewrite them", () => {
  check(`(let* ((a (start))) (declare (ignorable a)) (declare (type integer a))
    (let* ((b (next a))) (let* ((c (next b))) (declare (ignorable c)) (touch b) c)))`,
  `(let* ((a (start)) (b (next a)) (c (next b)))
    (declare (ignorable a)) (declare (type integer a)) (declare (ignorable c)) (touch b) c)`);
  check("(let* ((a 1)) (cl:progn (let* ((b a)) b)))", "(let* ((a 1) (b a)) b)");
  for (const head of ["let", "cl:let", "cl:let*"]) {
    check(`(${head} ((a 1) (b 2)) (let* ((c a) (d c)) (use b d)))`);
    check(`(let* ((a 1) (b a)) (${head} ((c a) (d b)) (use c d)))`);
  }
  check("(let* ((a 1) (b a)) (touch a) (let* ((c a) (d c)) (use b d)))");
});

test("R3 changes only a single-binding let* to let, preserving declarations and body", () => {
  check("(let* ((x (v))) (declare (type fixnum x)) (touch x) x)",
    "(let ((x (v))) (declare (type fixnum x)) (touch x) x)");
  check("(let* (x) x)", "(let (x) x)");
  check("(let* () (v))");
  check("(let* ((a (v)) (b a)) b)");
  check("(cl:let* ((x (v))) x)");
});

test("R4 removes either progn spelling only for a single form, but keeps values", () => {
  check("(cl:progn (progn (values (cl:progn (f)))))", "(values (f))");
  check("(progn x)", "x");
  for (const head of ["progn", "cl:progn"]) {
    check(`(${head})`);
    check(`(${head} (a) (b))`);
  }
});

test("visits code in call, branch, binding, lambda, loop, and resume positions", () => {
  check(`(let ((x (progn (init))))
    (consume (lambda (y) (if (progn y) (progn y) (progn x)))
      (tail-loop (x) (cl:progn (again x)))
      (collect-loop (x) (progn (done x)))
      (buffer-loop (x) (cl:progn (done x)))
      (frame-loop (x) * (cl:progn (yield x)) (resume (x) (progn (done x)))))
    (cond ((progn (p)) (progn a)) ((q) (cl:progn b)) (t c))
    (flet ((run () (cl:progn (run-body)))) (progn (run))))`,
  `(let ((x (init)))
    (consume (lambda (y) (if y y x))
      (tail-loop (x) (again x)) (collect-loop (x) (done x)) (buffer-loop (x) (done x))
      (frame-loop (x) * (yield x) (resume (x) (done x))))
    (cond ((p) a) ((q) b) (t c))
    (flet ((run () (run-body))) (run)))`);
});

test("does not rewrite quoted forms, strings, variable names or syntax lists", () => {
  check(`(list '(cond (a b) (t c)) (quote (let* ((x a)) x)) (cl:quote (cl:progn x))
    "(progn x)" #(progn x) \`(progn ,x)
    (let ((progn x) (cond y) (let* z)) (declare (progn x)) progn cond let*)
    (let* (progn x) x)
    (lambda (progn x) x)
    (multiple-value-bind (progn x) (f) x)
    (destructuring-bind (progn x) (f) x)
    (tail-loop (progn x) (again x))
    (frame-loop (progn x) (progn x) (save (progn x)) (resume (progn x) x))
    (case x ((progn y) z)) (the (progn x) x) (array-get-as (progn x) a i))`);
  const input = "(defbend (f :inline) ((progn (progn x))) (progn x) progn)";
  expect(parse(layoutDef(input))).toEqual(parse(input));
});
