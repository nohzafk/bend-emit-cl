import { expect, test } from "bun:test";
import { defForm, defsIn, printForm, readLisp } from "../src/codegen/def-text.ts";

test("reads names, arguments, bodies and exact spans of legacy defs", () => {
  const text = ["(declaim (ftype (function (bend-nat list) (values list &optional)) $without))",
    "(declaim (inline $without))", ";; bend: without core.bend:163", '(defun $without (x ys) (list #\\) ")" ys))',
    "(declaim (notinline $without))", "", ";; another def", "(defun f () 42)", ""].join("\n");
  const [without, f] = defsIn(text);
  expect(without).toMatchObject({ kind: "defun", name: "$without", params: ["x", "ys"], inline: true, kept: true, bodyIndex: 3 });
  expect(printForm(without?.ftype)).toBe("(function (bend-nat list) (values list &optional))");
  expect(text.slice(without!.start, without!.end)).toBe(text.split("\n").slice(0, 5).join("\n"));
  expect(text.slice(without!.formStart, without!.bodyStart)).toBe("(defun $without (x ys) ");
  expect(text.slice(without!.bodyStart, without!.formEnd - 1)).toBe('(list #\\) ")" ys)');
  expect(f).toMatchObject({ kind: "defun", name: "f", params: [], inline: false, kept: false });
  expect(f?.ftype).toBeUndefined();
  expect(text.slice(f!.start, f!.end)).toBe("(defun f () 42)");
});

test("reads a package-qualified defbend with options and multiple values", () => {
  const form = "(BEND.RT::DEFBEND ($f :inline :kept) ((x t) (ys list)) (values a b) (work x ys))";
  const text = ";; bend: f core.bend:3\n" + form + "\n";
  const [f] = defsIn(text);
  expect(f).toMatchObject({ kind: "defbend", name: "$f", params: ["x", "ys"], inline: true, kept: true, bodyIndex: 4 });
  expect(text.slice(f!.start, f!.end)).toBe(form);
  expect(text.slice(f!.bodyStart, f!.formEnd - 1)).toBe("(work x ys)");
  expect(printForm(f?.ftype)).toBe("(function (t list) (values a b &optional))");
});

test("accepts parsed forms and preserves the undeclared result", () => {
  const parsed = [...readLisp("(defbend $g ((x t)) * (funcall x))")][0]!.form;
  expect(defForm(parsed)).toMatchObject({ kind: "defbend", name: "$g", inline: false, body: [["funcall", "x"]] });
  expect(printForm(defForm(parsed)?.ftype)).toBe("(function (t) *)");
  expect(printForm(defsIn("(defbend f () list nil)")[0]?.ftype)).toBe("(function () (values list &optional))");
});
