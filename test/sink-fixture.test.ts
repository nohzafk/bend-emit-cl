import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "sink.bend");
const CLI = path.join(ROOT, "src", "emit-cl.ts");

function defun(lisp: string, name: string): string {
  const start = lisp.indexOf("\n(defun " + name + " ");
  if (start < 0) throw new Error("missing defun " + name);
  const end = lisp.indexOf("\n(", start + 1);
  return lisp.slice(start, end < 0 ? lisp.length : end);
}

function sbclArgs() {
  const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
  expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
  return [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
}

describe("sink fixture", () => {
  let tmp = "";
  let lispPath: string;
  let lisp: string;

  beforeAll(async () => {
    const variants = path.join(ROOT, ".variants");
    fs.mkdirSync(variants, { recursive: true });
    tmp = fs.mkdtempSync(path.join(variants, "sink-test-"));
    ({ lispPath } = await emitCl(FIXTURE, tmp));
    lisp = fs.readFileSync(lispPath, "utf8");
  });
  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("the search ends in a jump without a thunk", () => {
    const body = defun(lisp, "$find");
    expect(body).toContain("(cl:go :loop)");
    expect(body).not.toContain("make-bthunk");
  });

  test("a function the helper calls is called where it is written: its body is there, and the search is a loop", () => {
    const body = defun(lisp, "$held");
    expect(body).toContain("(cl:go :loop)");
    expect(body).not.toContain("(lambda ");
    expect(body).not.toContain("funcall");
    expect(body).not.toContain("$held_else");
  });

  test("the helper call passes one Nat value for the twice-read argument", () => {
    const body = defun(lisp, "$twice");
    expect(body).toContain("($twice_pick _yes_0 ($fail_if_pow2 _k_0))");
    expect(lisp).toContain("(declaim (ftype (function (boolean bend-nat) (values bend-nat &optional)) $twice_pick))");
    expect(body + defun(lisp, "$twice_pick")).not.toMatch(/\((?:make-bthunk|bforce|bpass|beager)\b/);
  });

  test("the helper call stays when it reads the argument inside a function value", () => {
    expect(defun(lisp, "$captured_pick")).toMatch(/\(lambda\s+\([^)]*\)[^\n]*_value_\d+/);
    expect(defun(lisp, "$captured")).toContain("($captured_pick ");
  });

  test("always-read arguments are bound in argument order before the match; the other stays in its arm", () => {
    const body = defun(lisp, "$ordered");
    const match = body.indexOf("(cond");
    expect(match).toBeGreaterThan(0);
    const ahead = body.slice(0, match);
    expect(ahead).toMatch(/\(let\*\s+\(\(_a_\d+ \(logand #xffffffff \(\+ _x_\d+ 1\)\)\)\s+\(_b_\d+ \(logand #xffffffff \(\* _y_\d+ 2\)\)\)\)/);
    const late = /\(- _z_\d+ 3\)/;
    expect(ahead).not.toMatch(late);
    const arms = body.slice(match);
    const other = arms.indexOf("(t\n");
    expect(other).toBeGreaterThan(0);
    expect(arms.slice(0, other)).toMatch(late);
    expect(arms.slice(other)).not.toMatch(late);
  });

  test("a self call in an always-read argument resumes from a frame", () => {
    const body = defun(lisp, "$collect");
    expect(body).not.toContain("($collect_join ");
    expect(body).not.toContain("($collect ");
    expect(body).toMatch(/\(cl:push [^ )]+ \$k\)/);
    expect(body).toContain("(cl:pop $k)");
  });

  test("the tree walk saves the left branch and jumps to it from unwind", () => {
    const body = defun(lisp, "$tree_walk");
    expect(body).not.toContain("make-bthunk");
    expect(body).not.toContain("($tree_walk ");
    expect(body).not.toContain("($right_then_left ");
    expect(body).toMatch(/\(cl:push [^ )]+ \$k\)/);
    const unwind = body.indexOf("\n    :unwind");
    expect(unwind).toBeGreaterThan(0);
    expect(body.slice(unwind)).toMatch(/\(cl:pop \$k\)[^]*\(cl:go :loop\)/);
  });

  function runLisp(file: string, asserts: readonly string[]) {
    const r = Bun.spawnSync([...sbclArgs(), "--load", file, "--eval", `(progn ${asserts.join("\n")})`], {
      timeout: 30_000,
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  }

  function emitVariant(name: string, env: Record<string, string>) {
    const out = path.join(tmp, name);
    const r = Bun.spawnSync(["bun", CLI, FIXTURE, out], {
      env: { ...process.env, BEND_NO_TELEMETRY: "1", ...env },
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return path.join(out, "sink.lisp");
  }

  test("an and of two calls of the def: the first leaves a frame whose rest goes round for the second or ends", () => {
    const body = defun(lisp, "$tree_small");
    expect(body).not.toContain("($tree_small ");
    expect(body).not.toContain("make-bthunk");
    const unwind = body.slice(body.indexOf("\n    :unwind"));
    expect(unwind).toMatch(/\(the boolean \$r\)\s+\(cl:progn \(cl:psetq \$0 _right_0 /);
    expect(unwind).toContain("(cl:go :loop)");
    expect(unwind).toContain("(cl:progn (cl:setq $r nil) (cl:go :unwind))");
  });

  function assertNatCap(form: string): string {
    return `(assert (equal "bend: a Nat past the largest immediate 2^48-1"
      (handler-case (progn ${form} "no signal") (error (e) (princ-to-string e)))))`;
  }

  const treeAsserts = [
    "(assert (bend.sink:tree-small-of t 2 3))",
    "(assert (not (bend.sink:tree-small-of t 2 7)))",
    // Bool.and skips the second leaf when the first is not small.
    "(assert (not (bend.sink:tree-small-of t 7 60)))",
    "(assert (bend.sink:tree-small-of nil 2 3))",
    "(assert (= (bend.sink:tree-of t t 2) 8))",
    "(assert (= (bend.sink:tree-of t nil 2) 4))",
    "(assert (= (bend.sink:tree-of nil nil 0) 0))",
  ];

  test("the sunk tree helpers skip leaf powers their arms do not read", () => {
    runLisp(lispPath, [
      ...treeAsserts,
      "(assert (bend.sink:tree-small-of nil 60 60))",
      "(assert (= (bend.sink:tree-of t t 60) 8))",
    ]);
  }, 30_000);

  test("without sink, tree helpers receive computed arguments", () => {
    runLisp(emitVariant("disabled", { BEND_EMIT_SINK: "0" }), [
      ...treeAsserts,
      assertNatCap("(bend.sink:tree-small-of nil 60 60)"),
      assertNatCap("(bend.sink:tree-of t t 60)"),
    ]);
  }, 30_000);

  test("both million-deep tree walks return on the default control stack", () => {
    runLisp(lispPath, [
      "(assert (= (bend.sink:tree-deep-right 1000000) 16))",
      "(assert (= (bend.sink:tree-deep-left 1000000) 32))",
    ]);
  }, 30_000);

  test("the record is elided and its fields are read as Nat parameters", () => {
    const body = defun(lisp, "$made");
    expect(body).not.toContain("make-view");
    expect(body).not.toContain("$made_apart");
    expect(lisp).toContain("(declaim (ftype (function (boolean boolean bend-nat bend-nat) (values bend-nat &optional)) $made))");
    expect(body).toMatch(/\(_yes_0\s+\(nat-chk \(\+ _near_0 _far_0\)\)\)\s+\(t\s+\(nat-chk \(\+ _near_0 1\)\)\)/);
    expect(body).not.toMatch(/\((?:make-bthunk|bforce|bpass|beager)\b/);
  });

  test("a loop with frames ends a path in a jump under the test of a string read in place", () => {
    const name = lisp.match(/\(defun (\$steps\$cur\d+) /)?.[1];
    expect(name).toBeDefined();
    const body = defun(lisp, name!);
    expect(body).toContain("(cl:go :unwind)");
    expect(body).toMatch(/\(if\s+\(>= \(the fixnum _s_i_0\) \(the fixnum _s_e_0\)\)[^]*?\(cl:go :loop\)/);
    expect(body).not.toContain("funcall");
  });

  test("the sink report lists exactly the applied rewrites", () => {
    const r = Bun.spawnSync(["bun", CLI, FIXTURE, path.join(tmp, "report"), "--report", "sink"], {
      env: { ...process.env, BEND_NO_TELEMETRY: "1" },
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString().split("\n").filter((line) => line && !line.startsWith("wrote "))).toEqual([
      "sink find [$find]: applied, in place of a call: the body of find.pick; a call of itself now ends a path, so it is a loop",
      "sink held [$held]: applied, in place of a call: the body of held.else; a call of itself now ends a path, so it is a loop",
      "sink check [$check]: applied, in place of a call: the body of fail_if",
      "sink ordered [$ordered]: applied, in place of a call: the body of ordered.pick",
      "sink collect [$collect]: applied, in place of a call: the body of collect.join",
      "sink made.apart [$made_apart]: applied, in place of a call: the body of made.pick",
      "sink made [$made]: applied, in place of a call: the body of made.apart, made.pick",
      "sink steps [$steps]: applied, in place of a call: the body of steps.then, steps.or; a call of itself now ends a path, so it is a loop",
      "sink any_zero [$any_zero]: applied, in place of a call: the body of any_zero.or; a call of itself now ends a path, so it is a loop",
      "sink none_zero [$none_zero]: applied, in place of a call: the body of none_zero.and; a call of itself now ends a path, so it is a loop",
      "sink tree.walk [$tree_walk]: applied, in place of a call: the body of right.then.left; a call of itself now ends a path, so it is a loop",
      "sink tree.small [$tree_small]: applied, in place of a call: the body of tree.small.leaf; a call of itself now ends a path, so it is a loop",
    ]);
  });

  test("SBCL compiles the fixture and returns the expected values on both paths", () => {
    const args = sbclArgs();
    const fasl = path.join(tmp, "sink.fasl");
    const compiled = Bun.spawnSync([
      ...args, "--eval", '(multiple-value-bind (fasl warnings failure) (compile-file ' +
        JSON.stringify(lispPath) + ' :output-file ' + JSON.stringify(fasl) + ')' +
        ' (declare (ignore fasl)) (when (or warnings failure) (sb-ext:exit :code 1)))',
    ], { timeout: 30_000 });
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
    expect(compiled.stderr.toString()).not.toMatch(/\b(?:STYLE-)?WARNING\b/);

    const script = [
      "(assert (not (bend.sink:bend-find 99 nil t)))",
      "(assert (not (bend.sink:bend-find 99 '(0 99) nil)))",
      "(let ((misses (make-list 999999 :initial-element 0)))",
      "  (assert (bend.sink:held 99 (cons 99 misses)))",
      "  (assert (not (bend.sink:held 98 misses)))",
      "  (assert (bend.sink:bend-find 99 (cons 99 misses) t))",
      "  (assert (bend.sink:bend-find 99 (nconc misses (list 99)) t)))",
      "(assert (= (bend.sink:check nil 60 7) 7))",
      assertNatCap("(bend.sink:check t 60 7)"),
      "(assert (= (bend.sink:check t 3 7) 8))",
      "(assert (= (bend.sink:twice nil 3) 7))",
      assertNatCap("(bend.sink:twice nil 60)"),
      "(assert (= (bend.sink:twice t 3) 16))",
      "(assert (= (bend.sink:captured nil 4 8) 8))",
      "(assert (= (bend.sink:captured t 4 8) 13))",
      "(assert (= (bend.sink:ordered nil 4 5 12) 15))",
      "(assert (= (bend.sink:ordered t 4 5 12) 24))",
      "(assert (= (bend.sink:collect 3 nil 4) 7))",
      "(assert (= (bend.sink:collect 3 t 4) 22))",
      "(assert (= (bend.sink:collect 1000000 nil 4) 7))",
      "(assert (= (bend.sink:made-of t t 3) 16))",
      "(assert (= (bend.sink:made-of t nil 3) 9))",
      "(assert (= (bend.sink:made-of nil t 3) 0))",
      assertNatCap("(bend.sink:made-of nil t 60)"),
      assertNatCap("(bend.sink:made-of t nil 60)"),
      "(assert (bend.sink:steps-of 20))",
      "(assert (bend.sink:any-zero '(3 0 4)))",
      "(assert (not (bend.sink:any-zero '(3 4))))",
      "(assert (not (bend.sink:any-zero nil)))",
      "(assert (bend.sink:none-zero '(3 4)))",
      "(assert (not (bend.sink:none-zero '(3 0 4))))",
      "(assert (bend.sink:none-zero nil))",
      "(assert (bend.sink:none-zero (make-list 999999 :initial-element 1)))",
      '(write-line "SINK_OK")',
    ].join("\n");
    // Compile-file installs macros; load in a fresh image to avoid redefining them.
    const r = Bun.spawnSync([...args, "--load", fasl, "--eval", `(progn ${script})`], { timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain("SINK_OK");
  }, 30_000);
});
