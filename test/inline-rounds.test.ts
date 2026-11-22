import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { C } from "../src/context.ts";
import { emitCl } from "../src/emit-cl.ts";
import { inlineCallsIn, lateInlineCallsIn } from "../src/lower/arena.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "rounds.bend");

test("the scans for calls of inline defs read past a string and a character, and find the calls after them", () => {
  const prev = { fns: C.INLINE_FNS, all: C.INLINE_ALL, image: C.IMAGE };
  C.IMAGE = null;
  C.INLINE_ALL = new Set(["$a", "$b", "$c", "$d"]);
  C.INLINE_FNS = new Set(["$a", "$b"]);
  const body = '(list #\\" ($a 1) "($b 2) \\" ($c 3)" #\\( ($d 4) ($b 5))';
  try {
    expect(inlineCallsIn(body)).toEqual(["$a", "$b"]);
    expect(lateInlineCallsIn(body)).toEqual(["$d"]);
    expect(inlineCallsIn('(f "($a 1)" #\\( "($b 2)")')).toEqual([]);
  } finally {
    C.INLINE_FNS = prev.fns;
    C.INLINE_ALL = prev.all;
    C.IMAGE = prev.image;
  }
});

describe("rounds fixture", () => {
  let tmp = "";
  let lispPath: string;
  let lisp: string;

  beforeAll(async () => {
    const variants = path.join(ROOT, ".variants");
    fs.mkdirSync(variants, { recursive: true });
    tmp = fs.mkdtempSync(path.join(variants, "rounds-test-"));
    ({ lispPath } = await emitCl(FIXTURE, tmp));
    lisp = fs.readFileSync(lispPath, "utf8");
  });
  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function defun(name: string): { start: number; end: number; text: string } {
    const start = lisp.indexOf("\n(defun " + name + " ");
    if (start < 0) throw new Error("missing defun " + name);
    const next = lisp.indexOf("\n(", start + 1);
    const end = next < 0 ? lisp.length : next;
    return { start, end, text: lisp.slice(start, end) };
  }

  test("the every-round helper has a saved expansion and the loop names it", () => {
    const helper = defun("$every_step");
    expect(lisp.slice(0, helper.start)).toContain("\n(declaim (inline $every_step))\n");
    expect(lisp.slice(helper.end)).toStartWith("\n(declaim (notinline $every_step))\n");
    expect(defun("$every_go").text).toContain("(declare (inline $every_step))");
  });

  test("the conditional helper has no saved expansion and the loop names none", () => {
    expect(defun("$sometimes_go").text).not.toContain("(declare (inline");
    expect(lisp).not.toContain("(declaim (inline $sometimes_step))");
    expect(lisp).not.toContain("(declaim (notinline $sometimes_step))");
  });

  test("a string that spells a later call gets no notinline declaration", () => {
    const literal = defun("$literal");
    const later = defun("$later");
    expect(literal.text).toContain('"($later 1)"');
    expect(literal.text).not.toContain("(declare (notinline $later))");
    expect(lisp.slice(literal.end, later.start)).toContain("(declaim (inline $later))");
  });

  test("SBCL compiles without warnings and agrees with Bend on the rounds and array gather", () => {
    const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
    const args = [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
    const fasl = path.join(tmp, "rounds.fasl");
    const compiled = Bun.spawnSync([
      ...args, "--eval", '(multiple-value-bind (fasl warnings failure) (compile-file ' +
        JSON.stringify(lispPath) + ' :output-file ' + JSON.stringify(fasl) + ')' +
        ' (declare (ignore fasl)) (when (or warnings failure) (sb-ext:exit :code 1)))',
    ], { timeout: 30_000 });
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
    expect(compiled.stderr.toString()).not.toMatch(/\b(?:STYLE-)?WARNING\b/);

    // Compile-file installs macros; load in a fresh image to avoid redefining them.
    const r = Bun.spawnSync([
      ...args, "--load", fasl, "--eval", '(format t "~&RESULT ~D ~D ~D ~D ~D~%"' +
        ' (bend.rounds:every-step 8) (bend.rounds:sometimes-step 8)' +
        ' (bend.rounds:every-go 3 8) (bend.rounds:sometimes-go 3 0 8) (bend.rounds:gathered 8))',
    ], { timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stderr.toString()).not.toMatch(/\b(?:STYLE-)?WARNING\b/);
    // Bend calling every.step(8), sometimes.step(8), every.go(3n, 8), sometimes.go(3n, 0, 8), gathered(8).
    expect(r.stdout.toString().trim().split("\n").at(-1)).toBe("RESULT 61820205 61865468 31098253 2648217091 17");
  }, 30_000);
});
