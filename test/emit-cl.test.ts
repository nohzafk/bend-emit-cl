import { readLisp } from "../src/codegen/def-text.ts";
import { defBody, defFtype, defFtypePart, defText, defs, flatBody, hasDef, printForm, requireDef } from "./def-text.ts";
import "./setup-env.ts";
import { afterAll, beforeAll, describe as testSuite, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as describeBend, emitCl } from "../src/emit-cl.ts";
import { CUR_TWINS } from "../src/pass/cursor.ts";

function lists(form: Form): Form[][] {
  return Array.isArray(form) ? [form, ...form.flatMap(lists)] : [];
}

const cursorSlices = /\((?:bstr-tail|bstr-slice-tail|make-bstr-slice) /;
const argumentThunks = /\((?:make-bthunk|bforce|bpass|beager)\b/;
const natCapSignal = (call: string): string => `(assert (search "bend: a Nat past the largest immediate 2^48-1" (handler-case (progn ${call} "no signal") (error (e) (princ-to-string e)))) () "expected Nat cap from ~a" ${JSON.stringify(call)})`;
const cursorTwins = (text: string) =>
  defs(text).flatMap(({ name }) => {
    const twin = /^(\S+?)(\$cur[\d_]+(?:\$suf\d+)?)$/.exec(name);
    return twin ? [twin] : [];
  });
import type { Form } from "../src/codegen/def-text.ts";
import { sx_parse, sx_unreadable } from "../src/codegen/lisp-forms.ts";
import { C } from "../src/context.ts";
import { findBend } from "../tools/bend-binary.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, "test/fixtures");
const CLI = path.join(ROOT, "src/cli.js");

function resolveSbcl(): string {
  if (process.env.SBCL && fs.existsSync(process.env.SBCL)) return process.env.SBCL;
  const fromPath = Bun.which("sbcl");
  if (fromPath) return fromPath;
  if (fs.existsSync("/nix/store")) {
    for (const ent of fs.readdirSync("/nix/store")) {
      if (ent.includes("-sbcl-")) {
        const cand = `/nix/store/${ent}/bin/sbcl`;
        if (fs.existsSync(cand)) return cand;
      }
    }
  }
  throw new Error("sbcl not found (set SBCL or install SBCL on PATH)");
}

const SBCL = resolveSbcl();

async function runCmd(cmd: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts?.cwd ?? ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, BEND_NO_TELEMETRY: "1", ...(opts?.env ?? {}) },
    timeout: opts?.timeoutMs ?? 60_000,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

let tmpDir = "";
let distDir = "";
let bendLibFallback = "";
const emitted: Record<string, { lispPath: string; exports: string[]; pub: Record<string, string>; faslPath: string }> = {};

const FIXTURE_NAMES = [
  "basic",
  "lazy",
  "boundary",
  "strings",
  "cursor",
  "cursor_cap",
  "cursor_suffix",
  "cursor_spans",
  "cursor_refused",
  "cursor_capture",
  "cursor_default",
  "symbols",
  "higher_order",
  "module_user",
  "pairs",
  "pair_slots",
  "nested_pairs",
  "loops",
  "arena",
  "pick",
  "eager",
  "reuse",
  "build",
  "fwd",
  "frames",
  "cells",
  "cells_dep",
  "rebuild",
  "f32",
  "pipe",
  "records",
  "lits",
  "tails",
] as const;
// Fixtures emitted with --arena.
const ARENA_FIXTURES: ReadonlySet<string> = new Set(["arena"]);
// Keep eager.bend's helper calls intact so the test can inspect their argument expressions.
const NO_SINK_FIXTURES: ReadonlySet<string> = new Set(["eager"]);

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-test-"));
  distDir = path.join(tmpDir, "dist");
  bendLibFallback = path.join(tmpDir, "bend_lib");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(bendLibFallback, { recursive: true });

  if (!process.env.BEND_LIB) {
    try {
      fs.realpathSync(path.join(os.homedir(), ".bend/lib"));
    } catch {
      process.env.BEND_LIB = bendLibFallback;
    }
  }

  for (const name of FIXTURE_NAMES) {
    const corePath = path.join(FIXTURES, `${name}.bend`);
    if (NO_SINK_FIXTURES.has(name)) process.env.BEND_EMIT_SINK = "0";
    const res = await emitCl(corePath, distDir, undefined, ARENA_FIXTURES.has(name) ? { arena: true } : undefined);
    delete process.env.BEND_EMIT_SINK;
    const faslPath = res.lispPath.replace(/\.lisp$/, ".fasl");
    emitted[name] = { ...res, faslPath };
  }
  // Emitting every fixture takes longer than Bun's 5 s hook default on a slower machine.
}, 60_000);

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function sbclEvalForms(forms: string[], loads: string[] = []): Promise<{ out: string; err: string; code: number }> {
  const args = [SBCL, "--control-stack-size", "512MB", "--dynamic-space-size", "2048", "--noinform", "--non-interactive", ...loads.flatMap((p) => ["--load", p]), ...forms.flatMap((f) => ["--eval", f]), "--quit"];
  return runCmd(args);
}

async function sbclEval(expr: string, loads: string[] = []): Promise<{ out: string; err: string; code: number }> {
  return sbclEvalForms([expr], loads);
}

testSuite("bend-emit-cl compilation and runtime semantics", () => {
  test("every fixture on disk is accounted for in test.sh", () => {
    const onDisk = fs
      .readdirSync(FIXTURES)
      .filter((f) => f.endsWith(".bend") && !f.startsWith("_conform"))
      .map((f) => f.slice(0, -5))
      .sort();
    const sh = fs.readFileSync(path.join(ROOT, "test.sh"), "utf8");
    const list = (name: string) => (sh.match(new RegExp(`^${name}="([^"]*)"`, "m"))?.[1] ?? "").split(/\s+/).filter(Boolean);
    const conform = list("FIXTURES");
    const excluded = list("NON_CONFORM_FIXTURES");
    expect(conform.filter((f) => excluded.includes(f))).toEqual([]);
    expect([...conform, ...excluded].sort()).toEqual(onDisk);
  });

  test("every fixture compiles cleanly under SBCL with zero warnings and zero style-warnings", async () => {
    const allNames = fs
      .readdirSync(FIXTURES)
      .filter((f) => f.endsWith(".bend") && !f.startsWith("_conform"))
      .map((f) => f.slice(0, -5))
      .sort();
    const targets: { name: string; lispPath: string; faslPath: string }[] = [];
    for (const name of allNames) {
      if (emitted[name]) {
        targets.push({ name, lispPath: emitted[name].lispPath, faslPath: emitted[name].faslPath });
      } else {
        const res = await emitCl(path.join(FIXTURES, `${name}.bend`), distDir, undefined, ARENA_FIXTURES.has(name) ? { arena: true } : undefined);
        targets.push({ name, lispPath: res.lispPath, faslPath: res.lispPath.replace(/\.lisp$/, ".fasl") });
      }
    }
    const entries = targets.map(({ name, lispPath, faslPath }) => `(${JSON.stringify(name)} ${JSON.stringify(lispPath)} ${JSON.stringify(faslPath)})`).join(" ");
    const expr = [
      "(let ((failed nil))",
      `  (dolist (entry '(${entries}))`,
      "    (destructuring-bind (name lisp fasl) entry",
      "      (handler-case",
      "        (let ((w-count 0) (notes nil))",
      "          (handler-bind ((sb-ext:compiler-note #'muffle-warning)",
      "                         (warning (lambda (c) (incf w-count) (push (princ-to-string c) notes) (muffle-warning c))))",
      "            (multiple-value-bind (o w f) (compile-file lisp :output-file fasl :verbose nil :print nil)",
      "              (declare (ignore o))",
      "              (if (and (= w-count 0) (null w) (null f))",
      '                (format t "OK ~A~%" name)',
      '                (progn (push name failed) (format t "FAIL ~A WARNINGS=~D W=~A F=~A~%~{  ~A~%~}" name w-count w f (nreverse notes)))))))',
      '        (error (e) (push name failed) (format *error-output* "FATAL ~A: ~A~%" name e)))))',
      "  (when failed (sb-ext:exit :code 2)))",
    ].join("\n");
    const r = await sbclEval(expr);
    expect(r.code, `SBCL compile failed:\n${r.out}\n${r.err}`).toBe(0);
    for (const { name } of targets) expect(r.out).toContain(`OK ${name}\n`);
  }, 120_000);

  test("closures made in different rounds retain their own parameter values", async () => {
    const { lispPath, faslPath } = emitted.higher_order;
    const body = defBody(fs.readFileSync(lispPath, "utf8"), "$capture_rounds");
    expect(body).toContain("(collect-loop ($0 $1)");
    expect(body).toContain("(collect (lambda ");
    const r = await sbclEval("(assert (equal (mapcar (lambda (f) (funcall f 10)) (bend.higher_order::$capture_rounds 4 20)) (list 30 31 32 33)))", [faslPath]);
    expect(r.code, r.err).toBe(0);
  });

  test("a plain loop calls Bend defs named again and done through their internal names", async () => {
    const source = path.join(tmpDir, "loop-names.bend");
    fs.writeFileSync(
      source,
      `import Base

def again(n: Nat) -> Nat:
  match n:
    case 0n: 0n
    case 1n+p: (1n + again(p) : Nat)

def done(n: Nat) -> Nat:
  match n:
    case 0n: 1n
    case 1n+p: (2n + done(p) : Nat)

def walk(n: Nat, a: Nat) -> Nat:
  match n:
    case 0n: done(a)
    case 1n+p: walk(p, again((a + 1n : Nat)))
`,
    );
    const { lispPath } = await emitCl(source, distDir);
    const lisp = fs.readFileSync(lispPath, "utf8");
    expect(requireDef(lisp, "again").options).toContain(":entry");
    expect(requireDef(lisp, "done").options).toContain(":entry");
    const walk = defBody(lisp, "$walk");
    expect(walk).toContain("(tail-loop (_n_0 _a_0)");
    expect(walk).toContain("($again ");
    expect(walk).toContain("(done ($done ");
    const r = await sbclEval("(assert (= (bend.loop-names:walk 3 0) 7))", [lispPath]);
    expect(r.code, r.err + r.out).toBe(0);
  });

  test("basic types: U32 div-by-zero, short-circuit Bool, List, Cmp, Pair, F32.read", async () => {
    const fasl = emitted.basic.faslPath;
    const script = [
      "(assert (= (bend.basic:apply-op bend.basic:+addop+ 7 5) 12))",
      "(assert (= (bend.basic:apply-op bend.basic:+subop+ 7 5) 2))",
      "(assert (= (bend.basic:apply-op bend.basic:+divop+ 20 0) 0))",
      "(assert (not (bend.basic:safe-and nil 0)))",
      "(assert (bend.basic:safe-and t 0))",
      "(assert (not (bend.basic:safe-and t 5)))",
      "(assert (bend.basic:safe-or t 1))",
      "(assert (bend.basic:safe-or nil 11))",
      "(assert (not (bend.basic:safe-or nil 5)))",
      "(assert (= (bend.basic:sum-list '(1 2 3 4 5)) 15))",
      "(assert (= (bend.basic:sum-list nil) 0))",
      "(assert (bend.basic::lt-p (bend.basic:cmp-nat 3 9)))",
      "(assert (bend.basic::eq-p (bend.basic:cmp-nat 7 7)))",
      "(assert (bend.basic::gt-p (bend.basic:cmp-nat 11 2)))",
      "(let ((swapped (bend.basic:pair-swap 10 42)))",
      "  (assert (= (bend.basic::tuple-fst swapped) 42))",
      "  (assert (= (bend.basic::tuple-snd swapped) 10)))",
      '(let ((ok (bend.basic:parse-f32 "3.5"))',
      '      (bad (bend.basic:parse-f32 "not-a-float")))',
      "  (assert (bend.basic:bend-some-p ok))",
      "  (assert (= (bend.basic:bend-some-value ok) 3.5f0))",
      "  (assert (bend.basic:none-p bad)))",
      '(write-line "BASIC_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("BASIC_OK");
  });

  test("F32 comparisons with a NaN give bend's answers and do not signal", async () => {
    // The shared setup emits f32, then more fixtures, in this process.
    const first = fs.readFileSync(emitted.f32.lispPath, "utf8");
    const second = await emitCl(path.join(FIXTURES, "f32.bend"), distDir);
    expect(fs.readFileSync(second.lispPath, "utf8")).toBe(first);
    // bend's native build answers eq ne lt le gt ge = F T F F F F whenever
    // either side is a NaN, quiet or signalling, and F32.to_u32 of a NaN is 0
    const nanRow = "'(nil t nil nil nil nil)";
    const script = [
      "(let ((q (bend.f32:from-bits 2143289344))",
      "      (s (bend.f32:from-bits 2139095041))",
      "      (inf (bend.f32:from-bits 2139095040))",
      "      (ninf (bend.f32:from-bits 4286578688)))",
      "  (assert (sb-ext:float-nan-p q))",
      "  (assert (sb-ext:float-nan-p s))",
      "  (dolist (ab (list (list q 1.0f0) (list 1.0f0 q) (list q q) (list q inf) (list ninf q) (list q 0.0f0)",
      "                    (list s 1.0f0) (list 1.0f0 s) (list s s) (list q s)))",
      `    (assert (equal (bend.f32:cmps (first ab) (second ab)) ${nanRow}) () "cmps ~a" ab))`,
      `  (assert (equal (bend.f32:cmps-read "nan" 0.0f0) ${nanRow}))`,
      `  (assert (equal (bend.f32:cmps-read "-nan" inf) ${nanRow}))`,
      "  (assert (equal (bend.f32:cmps 1.0f0 2.0f0) '(nil t t t nil nil)))",
      "  (assert (equal (bend.f32:cmps 2.0f0 2.0f0) '(t nil nil t nil t)))",
      "  (assert (equal (bend.f32:cmps inf ninf) '(nil t nil nil t t)))",
      "  (assert (= (bend.f32:count-below (list 1.0f0 q 0.5f0 s 3.0f0 ninf) 2.0f0) 3))",
      "  (assert (= (bend.f32:to-u32 q) 0))",
      "  (assert (= (bend.f32:to-u32 s) 0))",
      "  (assert (= (bend.f32:to-u32 2.5f0) 2)))",
      '(write-line "F32_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.f32.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("F32_OK");
  });

  test("F32 operations give native bend's answers on edge inputs and do not signal", async () => {
    // F32_UN, F32_BIN, F32_TO_U32 (below): the bits native bend 2.0.40 gives (bend <file> -o <bin>,
    // aarch64-darwin). "nan" marks a NaN whose sign or payload comes from the C library
    // (asin of a number below -1 is 0xffc00000 there, acos of a NaN flips its sign) or from bend's C
    // compiler (-0 + x and 1 * x of a signalling NaN x give x itself when it folds them): only NaN is checked.
    // On any other platform its libm and FPU pick other NaN signs (sin of inf is 0xffc00000 on
    // x86-64 Linux), so there every expected NaN is checked only as a NaN.
    const exact = process.platform === "darwin" && process.arch === "arm64";
    const lst = (xs: (number | "nan")[]) => `(${xs.map((x) => (x === "nan" ? ":nan" : String(x))).join(" ")})`;
    const script = [
      "(labels ((fb (u) (bend.f32:from-bits u))",
      `       (nanp (e) (or (eq e :nan) (and ${exact ? "nil" : "t"} (= (ldb (byte 8 23) e) 255) (/= (ldb (byte 23 0) e) 0))))`,
      "       (same (e g) (if (nanp e) (sb-ext:float-nan-p (bend.f32:from-bits g)) (= e g))))",
      `  (dolist (c '(${F32_UN.map(([a, e]) => `(${a} ${lst(e)})`).join(" ")}))`,
      "    (let ((got (bend.f32:un-ops (fb (first c)))))",
      '      (assert (every #\'same (second c) got) () "un-ops ~a: ~a, bend ~a" (first c) got (second c))))',
      `  (dolist (c '(${F32_BIN.map(([a, b, e]) => `(${a} ${b} ${lst(e)})`).join(" ")}))`,
      "    (let ((got (bend.f32:bin-ops (fb (first c)) (fb (second c)))))",
      '      (assert (every #\'same (third c) got) () "bin-ops ~a ~a: ~a, bend ~a" (first c) (second c) got (third c))))',
      `  (dolist (c '(${F32_TO_U32.map(([a, e]) => `(${a} ${e})`).join(" ")}))`,
      '    (assert (= (bend.f32:to-u32 (fb (first c))) (second c)) () "to-u32 ~a" (first c)))',
      "  (assert (equal (mapcar (lambda (u) (bend.f32:show (fb u))) '(0 2147483648 2139095040 4286578688 2143289344 2139095041 2139095039))",
      '                 \'("0" "-0" "inf" "-inf" "nan" "nan" "3.4028235e+38"))))',
      '(write-line "F32_OPS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.f32.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("F32_OPS_OK");
  });

  test("the emitted F32 runtime has no implicit non-SBCL fallback", () => {
    const src = fs.readFileSync(emitted.f32.lispPath, "utf8");
    expect(src).not.toMatch(/#-sbcl/i);
  });

  test("a public function runs under ieee-floats only when it can reach F32 work", () => {
    const src = fs.readFileSync(emitted.f32.lispPath, "utf8");
    expect(defText(src, "un-ops")).toContain("(ieee-floats");
    expect(defText(src, "count-below")).toContain("(ieee-floats");
    expect(defText(src, "no-float")).not.toContain("ieee-floats");
    // from_bits makes an F32 of a U32's bits and does no F32 operation
    expect(defText(src, "from-bits")).not.toContain("ieee-floats");
    // a core without F32 work has no wrapper; basic's one F32 function, F32.read, has one
    for (const name of ["loops", "strings", "arena"] as const) {
      const pubs = fs.readFileSync(emitted[name].lispPath, "utf8").split("\n; ---- Public Exports ----")[1];
      expect(pubs, name).not.toContain("ieee-floats");
    }
    const basic = fs.readFileSync(emitted.basic.lispPath, "utf8");
    expect(defText(basic, "parse-f32")).toContain("(ieee-floats");
    expect(basic.split("\n; ---- Public Exports ----")[1].split("(ieee-floats").length).toBe(2);
  });

  test("sunk choices compute in their selected arm and recursive rounds pass values in constant stack", async () => {
    const fasl = emitted.lazy.faslPath;
    const script = [
      "(assert (= (bend.lazy:lazy-choice t 200) 201))",
      natCapSignal("(bend.lazy:lazy-choice nil 200)"),
      "(assert (= (bend.lazy:lazy-choice nil 5) 32))",
      "(assert (= (bend.lazy:tail-acc t 50000 100) 0))",
      "(assert (= (bend.lazy:tail-acc nil 50000 100) 50100))",
      "(assert (= (bend.lazy:self-read 1 0) 0))",
      "(assert (= (bend.lazy:self-read 3 5) 0))",
      "(assert (eq (bend.lazy:drop-x t 3 t) t))",
      "(assert (eq (bend.lazy:drop-x t 9 t) nil))",
      "(assert (= (bend.lazy:grade-use 7 9) 16))",
      "(assert (= (bend.lazy:rec-read 4 3) 0))",
      "(assert (= (bend.lazy:self-pass t t 4) 5))",
      "(assert (= (bend.lazy:late-half 7 t) 7))",
      "(assert (= (bend.lazy:late-half 7 nil) 0))",
      "(assert (= (bend.lazy:round-q 3) 5))",
      "(assert (= (bend.lazy:zero-first 0) 0))",
      "(assert (= (bend.lazy:zero-first 70) 4550))",
      "(assert (= (bend.lazy:round-s 3) 0))",
      // two accumulators, each made from the other
      "(assert (= (bend.lazy:round-x 1000000) 1000001))",
      "(assert (= (bend.lazy:round-y 1000000) 1000001))",
      "(assert (= (bend.lazy:round-w 1000000) 666668))",
      // The round passes its accumulator to a helper that reads it.
      "(assert (= (bend.lazy:round-z 1000000) 1000001))",
      // a million rounds, each computing the count from the last, on the stack SBCL starts with
      "(assert (= (bend.lazy:round-j 1000000) 1000002))",
      "(assert (= (bend.lazy:round_of_fields 1000000) 500000500000))",
      "(assert (= (bend.lazy:tail-acc nil 1000000 100) 1000100))",
      '(write-line "LAZY_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("LAZY_OK");
    const lazy = fs.readFileSync(emitted.lazy.lispPath, "utf8");
    const loop = (name: string): string => defText(lazy, name);
    expect(defText(lazy, "$lazy_choice")).toMatch(/\(if\s+_flag_0\s+\(nat-chk \(\+ _n_0 1\)\)\s+\(\$pow2 _n_0\)\)/);
    expect(loop("$late_k_go")).toContain("(tail-loop (_n_0 _k_0 _acc_0)");
    expect(loop("$late_k_go")).toContain("(again _p_0 0 (nat-chk (+ _acc_0 _k_0)))");
    expect(loop("$round_v_go")).toContain("(tail-loop (_n_0 _f_0 _a_0 _d_0)");
    expect(loop("$round_v_go")).toContain("(again _p_0 _f_0 (logand #xffffffff (+ _a_0 1)) (logand #xffffffff (+ _a_0 2)))");
    // The public wrapper passes the pair's fields separately to the twin.
    expect(defText(lazy, "$round_of_fields")).toContain("($round_of_fields_go$s1 _n_0 1 1 0)");
    for (const f of ["$self_read_go", "$late_k_go", "$round_v_go", "$round_j_go", "$round_y_go", "$round_w_go", "$round_z_go", "$round_of_fields_go", "$round_of_fields_go$s1", "$drop_x_keep"]) {
      expect(defText(lazy, f), f).not.toMatch(argumentThunks);
    }
    // Half of an Array is copied in the arm that reads it, after the test of c.
    const choose = defText(lazy, "$late_half_choose");
    expect(choose.indexOf("subseq")).toBeGreaterThan(choose.indexOf("(not _c_0)"));
  });

  test("boundary: values are computed where written, but not where control does not reach", async () => {
    const lisp = fs.readFileSync(emitted.boundary.lispPath, "utf8");
    expect(defText(lisp, "$in_arg")).toContain("($in_arg_choose nil ($pow2 _k_0))");
    expect(defText(lisp, "$past_lambda")).toContain("($past_lambda_choose 0 (lambda ");
    const computed = ["in-let", "in-field", "in-apply", "in-arg", "in-round", "in-round-of-two", "in-round-of-sunk", "in-round-of-fields", "in-round-of-other", "in-piece", "in-operand"];
    const notReached = ["past-arm", "past-pick", "past-and", "past-or", "past-lambda"];
    const script = [
      ...computed.flatMap((f) => [`(assert (= (bend.boundary:${f} 3) 7))`, natCapSignal(`(bend.boundary:${f} 60)`)]),
      ...notReached.flatMap((f) => [3, 60].map((k) => `(assert (= (bend.boundary:${f} ${k}) 7))`)),
      // of two computations past a limit, the one written first is met
      ...["in-order-let", "in-order-bind"].flatMap((f) => [`(assert (= (bend.boundary:${f} 3 0) 1))`, natCapSignal(`(bend.boundary:${f} 60 40)`)]),
      // the Bool that decides is a parameter: the side or operand is skipped one way and computed the other
      ...[
        ["past-pick-of", "nil", "t"],
        ["past-and-of", "nil", "t"],
        ["past-or-of", "t", "nil"],
      ].flatMap(([f, skip, take]) => [`(assert (= (bend.boundary:${f} ${skip} 60) 7))`, `(assert (= (bend.boundary:${f} ${take} 3) 7))`, natCapSignal(`(bend.boundary:${f} ${take} 60)`)]),
      '(write-line "BOUNDARY_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.boundary.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("BOUNDARY_OK");
  });

  test("cursor: walkers thread cursors through reader and suffix twins, slicing only at string uses", async () => {
    const lispSrc = fs.readFileSync(emitted.cursor.lispPath, "utf8");
    const defun = (name: string): string => flatBody(lispSrc, name);
    // A reader gets the advanced cursor and passes it on to its own walker.
    const runs = defun("$runs_go$cur0");
    expect(defun("$runs_go")).toMatch(/\(bstr-span \S+\) \(\$runs_go\$cur0 /);
    expect(runs).toMatch(/\((\S+) \(the fixnum \(1\+ \(the fixnum \S+\)\)\)\)\s+\(\S+ \(\$lead\$cur0 \S+ \1 \S+ /);
    expect(runs).not.toMatch(cursorSlices);
    expect(defun("$lead$cur0")).toContain("($lead_go$cur0 ");
    // Suffix twins return an index, passed to the next call and then to the next round.
    const words = defun("$words_go$cur1");
    expect(defun("$words_go")).toMatch(/\(bstr-span \S+\) \(\$words_go\$cur1 /);
    expect(words).toMatch(/\((\S+) \(\$skip_n\$cur1\$suf1 \S+ (\S+) \S+ ([^\s()]+)\)\)\s+\((\S+) \(\$skip_eq\$cur0\$suf0 \2 \1 \3 /);
    const suffix = words.match(/\((\S+) \(\$skip_eq\$cur0\$suf0 /)![1];
    expect(words).toContain("(tail-loop (_fuel_0 _s_b_0 _s_i_0 _s_e_0 _c_0 _k_0 _n_0)");
    expect(words).toMatch(new RegExp("\\(again \\S+ \\S+ " + suffix + " "));
    expect(words).not.toMatch(cursorSlices);
    expect(defFtype(lispSrc, "$skip_n$cur1$suf1")).toBe("(function (bend-nat bend-str fixnum fixnum) (values fixnum &optional))");
    // An empty suffix returns the end index, and these cursor-only callees never slice.
    expect(defun("$skip_n$cur1$suf1")).toMatch(/\(>= \(the fixnum \S+\) \(the fixnum (\S+)\)\) \(done \1\)/);
    for (const f of ["$head_is$cur0", "$lead$cur0", "$lead_go$cur0", "$skip_n$cur1$suf1", "$skip_eq$cur0$suf0", "$skip_eq_go$cur2$suf2"]) {
      expect(defun(f), f).not.toMatch(cursorSlices);
    }
    expect(lispSrc).not.toContain("$found_at$cur");
    // Store, collect, and return strings where required.
    expect(defun("$find_go$cur0")).toMatch(/\(\$found_at \S+ \(let \(\(cur-i .*\(make-bstr-slice /);
    expect(defun("$tails_go$cur1")).toMatch(/\(cons \(bstr-store \(let \(\(cur-i .*\(make-bstr-slice /);
    expect(defun("$after_go")).toMatch(/\(let \(\(cur-i \(\$after_go\$cur1\$suf1 .*\(make-bstr-slice /);
    // choose's body is at its call: the slice is made in the arm that reads it, and no thunk holds the cursor
    const flip = requireDef(lispSrc, "$flip_go$cur1")
      .body.flatMap(lists)
      .find((x) => x[0] === "if" && x[1] === "_b_0");
    expect(flip?.[2]).toBeDefined();
    expect(lists(flip![2]!).some((x) => x[0] === "make-bstr-slice")).toBe(true);
    expect(flip?.[3]).toBe('"="');
    expect(defun("$flip_go$cur1")).not.toContain("make-bthunk");
    expect(defun("$flip_go$cur1")).not.toContain("$choose");

    const fasl = emitted.cursor.faslPath;
    const P = "bend.cursor";
    const str = (e: string): string => `(${P}::bstr->string ${e})`;
    // a slice of a longer string, so that every index starts past 0; the public functions
    // take a Lisp string, the defs behind them any Bend string
    const sl = (pad: string, s: string): string => `(${P}::make-bstr-slice "${pad}${s}${pad}" ${pad.length} ${pad.length + s.length})`;
    const script = [
      `(assert (= (${P}:runs "aab aaa" 97) 3))`,
      `(assert (= (${P}:runs "xaxaax" 97) 2))`,
      `(assert (= (${P}::$runs ${sl("aa", "xaxaax")} 97) 2))`,
      `(assert (= (${P}:words "a  b" 32 0) 2))`,
      `(assert (= (${P}:words "ab  cd" 32 1) 2))`,
      `(assert (= (${P}::$words ${sl("  ", "ab  cd")} 32 1) 2))`,
      `(assert (= (${P}:words "  " 32 0) 0))`,
      `(assert (= (${P}:words "abcdef" 32 9) 1))`,
      `(let ((f (${P}::$find ${sl("ll", "hello")} 108)))`,
      `  (assert (${P}:found-p f))`,
      `  (assert (string= ${str(`(${P}:found-rest-slot f)`)} "lo")))`,
      `(assert (${P}:missed-p (${P}:bend-find "hello" 122)))`,
      `(assert (equal (mapcar (function ${P}::bstr->string) (${P}::$tails ${sl(",,", "a,b,,c")} 44)) '(",c" "b,,c")))`,
      `(assert (string= ${str(`(${P}::$after ${sl("ab", "xyab")} 97)`)} "b"))`,
      `(assert (string= ${str(`(${P}:after "xyz" 97)`)} ""))`,
      `(assert (string= ${str(`(${P}::$flip ${sl(",x", ",xy")} 44 0)`)} "yxxy"))`,
      `(assert (string= ${str(`(${P}:flip "a,,b" 44 1)`)} "="))`,
      `(assert (string= ${str(`(${P}:flip "ab" 44 5)`)} "-"))`,
      // neither loop makes a slice per char: one per step would be about 2.4 MB here
      "(let ((s (make-string 50000 :initial-element #\\x))",
      "      (before (sb-ext:get-bytes-consed)))",
      `  (assert (= (${P}:runs s 97) 0))`,
      `  (assert (= (${P}:words s 32 0) 50000))`,
      "  (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '    (assert (< consed 1000000) () "runs and words consed ~:D bytes" consed)))',
      '(write-line "CURSOR_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("CURSOR_OK");
  });

  test("cursor_cap: only eight twins are made for a def; the ninth caller uses the string path", () => {
    const lispSrc = fs.readFileSync(emitted.cursor_cap.lispPath, "utf8");
    const variants = new Map<string, number>();
    for (const [, def] of cursorTwins(lispSrc)) variants.set(def, (variants.get(def) ?? 0) + 1);
    for (const [def, n] of variants) expect(n, def).toBeLessThanOrEqual(CUR_TWINS);
    expect(variants.get("$to0")).toBe(CUR_TWINS);
    for (let i = 0; i < CUR_TWINS; i++) {
      const name = "$out0_" + i;
      expect(defText(lispSrc, name), name).toContain("(bstr-span ");
      const worker = defText(lispSrc, name + "$cur1");
      expect(worker, name).toMatch(/\(\$to0\$cur[\d_]+\$suf0 /);
      expect(worker, name).not.toMatch(cursorSlices);
    }
    const fallback = defText(lispSrc, "$out0_8");
    expect(variants.has("$out0_8")).toBe(false);
    expect(fallback).not.toContain("(bstr-span ");
    expect(fallback).toMatch(/\((\S+) \(bstr-tail \S+\)\)\s+\(\S+ \(\$wr18 \1\)\)/);
  });

  test("cursor_refused: a capped callee takes a slice; the walker spans its returned string", async () => {
    const lispSrc = fs.readFileSync(emitted.cursor_refused.lispPath, "utf8");
    const made = new Set(cursorTwins(lispSrc).map(([name]) => name));
    for (const [, callee] of lispSrc.matchAll(/\((\$[^\s()]+\$cur[\d_]+(?:\$suf\d+)?) /g)) {
      expect(made.has(callee), callee).toBe(true);
    }
    expect(made.has("$to0$cur0_4$suf0")).toBe(false);
    // top hands the cursor to middle. middle needs a string only at the refused call;
    // the next round takes all three values from the span, not a string as its index.
    expect(flatBody(lispSrc, "$top")).toMatch(/\(bstr-span \S+\) \(\$top\$cur1 /);
    const top = flatBody(lispSrc, "$top$cur1");
    expect(top).toContain("($middle$cur1 1 ");
    expect(top).not.toMatch(cursorSlices);
    const middle = flatBody(lispSrc, "$middle$cur1");
    expect(middle).toContain("(tail-loop (_n_0 _s_b_0 _s_i_0 _s_e_0)");
    expect(middle).toMatch(/\((\S+) \(\$to0 \(let \(\(cur-i .*\(make-bstr-slice .+ \(multiple-value-bind \((\S+) (\S+) ([^\s()]+)\) \(bstr-span \1\) \(again \S+ \2 \3 \4\)/);
    const P = "bend.cursor_refused";
    const sl = (pad: string, s: string): string => `(${P}::make-bstr-slice "${pad}${s}${pad}" ${pad.length} ${pad.length + s.length})`;
    const r = await sbclEval(`(progn (assert (= (${P}:top 1 "abcd" 0) 1)) (assert (= (${P}:top 3 "abcdefgh" 0) 12)) (assert (= (${P}::$top 3 ${sl("zz", "abcdefgh")} 5) 17)) (assert (= (${P}:top 9 "abcdef" 0) 6)) (write-line "REFUSED_OK"))`, [emitted.cursor_refused.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("REFUSED_OK");
  });

  test("cursor_capture: a closure holds the slice made where it is made, so an empty suffix does not retain its base", async () => {
    const lispSrc = fs.readFileSync(emitted.cursor_capture.lispPath, "utf8");
    expect(flatBody(lispSrc, "$walk")).toMatch(/\(bstr-span \S+\) \(\$walk\$cur1 /);
    const walk = flatBody(lispSrc, "$walk$cur1");
    // Each closure captures a slice bound outside its lambda.
    expect(walk.match(/make-bstr-slice/g)).toHaveLength(2);
    const lambdas = requireDef(lispSrc, "$walk$cur1")
      .body.flatMap(lists)
      .filter((f) => f[0] === "lambda" || f[0] === "cl:lambda");
    expect(lambdas.length).toBeGreaterThan(0);
    for (const lambda of lambdas) expect(printForm(lambda)).not.toContain("make-bstr-slice");
    const P = "bend.cursor_capture";
    // With the closure live, a full GC must still be able to collect the base of an empty suffix.
    const probe = (call: string): string => `
      (multiple-value-bind (closure weak)
          (funcall (compile nil '(lambda ()
            (let* ((base (make-string 1000000 :initial-element #\\x))
                   (last (${P}::make-bstr-slice base 999999 1000000)))
              (values ${call} (sb-ext:make-weak-pointer base))))))
        (sb-sys:scrub-control-stack) ; what the call left on the stack is not what the closure holds
        (sb-ext:gc :full t)
        (assert (equal (${P}::bstr->string (funcall closure 0)) ""))
        (assert (null (sb-ext:weak-pointer-value weak)) () "${call.replace(/"/g, "")} keeps its string's characters"))`;
    const r = await sbclEvalForms([probe(`(${P}::$walk 0 last nil 97)`), probe(`(${P}::$walk 1 last t 97)`), '(write-line "CAPTURE_OK")'], [emitted.cursor_capture.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("CAPTURE_OK");
  });

  test("cursor_suffix: a loop that steps its string only through a callee that returns a suffix carries it as a cursor", () => {
    const lispSrc = fs.readFileSync(emitted.cursor_suffix.lispPath, "utf8");
    expect(flatBody(lispSrc, "$only_step")).toMatch(/\(bstr-span \S+\) \(\$only_step\$cur1 /);
    const only = defText(lispSrc, "$only_step$cur1");
    expect(only).toContain("(tail-loop (_n_0 _s_b_0 _s_i_0 _s_e_0)");
    expect(only).toMatch(/\((\S+) \(\$ddrop\$cur1\$suf1 1 (\S+) \S+ ([^\s()]+)\)\)\)\s+\(again \S+ \2 \1 \3\)/);
    expect(only).not.toMatch(cursorSlices);
  });

  test("cursor_literal: call-shaped string data survives a suffix twin and a reader", async () => {
    const { lispPath } = await emitCl(path.join(FIXTURES, "cursor_literal.bend"), distDir);
    const lispSrc = fs.readFileSync(lispPath, "utf8");
    expect(flatBody(lispSrc, "$walk")).toMatch(/\(bstr-span \S+\) \(\$walk\$cur1 /);
    const walk = defText(lispSrc, "$walk$cur1");
    expect(walk).toContain("($skip$cur1$suf1 0 ");
    expect(walk).toContain("(done ($read ");
    expect(defText(lispSrc, "$read")).toContain('"(bstr-head _s_0)"');

    const r = await sbclEval('(format t "~s~%~s~%" (bend.cursor_literal:bend-read "x") (bend.cursor_literal:walk 0 "x"))', [lispPath]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(['"(bstr-head _s_0)"', '"(bstr-head _s_0)"']);
  });

  test("cursor_pass2_literal: a walker preserves call-shaped data with an eligible reader", async () => {
    const { lispPath } = await emitCl(path.join(FIXTURES, "cursor_pass2_literal.bend"), distDir);
    const lispSrc = fs.readFileSync(lispPath, "utf8");
    const walk = defText(lispSrc, "$walk$cur0");
    expect(walk).toContain('(done "(bstr-head _s_0)")');
    expect(walk).toContain("(done ($read$cur0 ");
    expect(walk).not.toMatch(cursorSlices);
    expect(defText(lispSrc, "$read$cur0")).toContain("(char-code (schar ");

    const r = await sbclEval('(format t "~s~%" (bend.cursor_pass2_literal:walk "" 0))', [lispPath]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe('"(bstr-head _s_0)"');
  });

  test("cursor_suffix: a computed suffix index is evaluated in argument order", () => {
    const ordered = defText(fs.readFileSync(emitted.cursor_suffix.lispPath, "utf8"), "$ordered_read$cur1");
    // The first strict Nat argument must run before ddrop computes the cursor index,
    // and the last strict Nat argument must run after it.
    const first = ordered.indexOf("(nat-chk (+ _n_0 1))");
    const suffix = ordered.indexOf("($ddrop$cur1$suf1 (nat-chk (+ _n_0 2))");
    const last = ordered.indexOf("(nat-chk (+ _m_0 3))");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(suffix).toBeGreaterThanOrEqual(0);
    expect(last).toBeGreaterThan(suffix);
    expect(ordered.split("($ddrop$cur1$suf1 ")).toHaveLength(2);
    expect(suffix).toBeGreaterThan(first);
  });

  test("cursor_default: default match arms over strings still walk cursors and compute Bend's answers", async () => {
    const lispSrc = fs.readFileSync(emitted.cursor_default.lispPath, "utf8");
    expect(flatBody(lispSrc, "$trim")).toMatch(/\(bstr-span \S+\) \(\$trim\$cur0 /);
    expect(flatBody(lispSrc, "$order_go")).toMatch(/\(bstr-span \S+\) .* \(\$order_go\$cur0_1 /);
    expect(defText(lispSrc, "$order_go$cur0_1")).not.toMatch(cursorSlices);
    const P = "bend.cursor_default";
    const r = await sbclEval(
      [
        "(progn",
        `  (assert (string= (${P}:trim "000abc") "abc"))`,
        `  (assert (string= (${P}:trim "000") ""))`,
        `  (assert (string= (${P}:trim "abc") "abc"))`,
        `  (assert (${P}::eq-p (${P}:order "abc" "abc")))`,
        `  (assert (${P}::lt-p (${P}:order "ab" "abc")))`,
        `  (assert (${P}::gt-p (${P}:order "abd" "abc")))`,
        '  (write-line "CURSOR_DEFAULT_OK"))',
      ].join("\n"),
      [emitted.cursor_default.faslPath],
    );
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("CURSOR_DEFAULT_OK");
  });

  test("cursor_spans: a string taken apart for a call or a Jump is evaluated after the arguments before it", async () => {
    const lispSrc = fs.readFileSync(emitted.cursor_spans.lispPath, "utf8");
    for (const f of ["$jump_walk$cur2", "$call_walk$cur1"]) {
      const body = defText(lispSrc, f);
      const sq = body.indexOf("($sq ");
      expect(sq, f).toBeGreaterThanOrEqual(0);
      expect(body.indexOf("(bstr-span "), f).toBeGreaterThan(sq);
    }
    // an argument the round evaluates comes before the string after it, in each def round_walk becomes
    const rounds = defs(lispSrc)
      .filter((d) => d.name.startsWith("$round_walk"))
      .map((d) => defBody(lispSrc, d.name))
      .filter((b) => b.includes("($sq "));
    expect(rounds.length).toBeGreaterThan(0);
    for (const b of rounds) expect(b.indexOf("($text "), b.slice(0, 60)).toBeGreaterThan(b.indexOf("($sq "));
    // the call that takes a string apart is an argument: what stands before it in the call around comes first
    const nest = defText(lispSrc, "$nest_walk$cur1");
    expect(nest.indexOf("($sq ")).toBeGreaterThanOrEqual(0);
    expect(nest.indexOf("($sq2 ")).toBeGreaterThan(nest.indexOf("($sq "));
    expect(nest.indexOf("(bstr-span ")).toBeGreaterThan(nest.indexOf("($sq2 "));
    // the rest skip gives is of a string taken apart for the call: its slice is made inside that
    for (const f of ["$esc_walk$cur1", "$esc_direct$cur1"]) {
      expect(defText(lispSrc, f), f).toMatch(/\(bstr-span \S+\)\s+\(let \(\(cur-i \(\$skip\$cur1_2\$suf2 /);
    }
    const r = await sbclEvalForms(['(format t "SPANS=~a~%" (bend.cursor_spans::$main))'], [emitted.cursor_spans.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("SPANS=83"); // what bend gives
  });

  test("strings: cursor loops and reader twins, bstr-store copy-out, and >=64 rope flatten", async () => {
    const lispSrc = fs.readFileSync(emitted.strings.lispPath, "utf8");
    expect(flatBody(lispSrc, "$starts_with$cur0")).toMatch(/\(char-code \(schar \(the bend-str \S+\) \(the fixnum \S+\)\)\)/);
    expect(lispSrc).toContain("(bstr-store _rest_0)");
    const count = flatBody(lispSrc, "$count_a_go$cur0");
    expect(count).toMatch(/\((\S+) \(the fixnum \(1\+ \(the fixnum \S+\)\)\)\)\s+\(\S+ \(and .*\(\$head_is_a\$cur0 \S+ \1 \S+\)\)/);
    expect(count).not.toMatch(cursorSlices);
    expect(flatBody(lispSrc, "$count_a_go")).toMatch(/\(multiple-value-bind \((\S+) (\S+) ([^\s()]+)\) \(bstr-span \S+\) \(\$count_a_go\$cur0 \1 \2 \3 /);
    // The reader takes the two bound values alongside the cursor triple.
    const skip = flatBody(lispSrc, "$skip_range_go$cur0");
    expect(skip).toContain("($head_in$cur0 _s_b_0 _t_i_0 _s_e_0 _lo_0 _hi_0)");
    expect(skip).not.toMatch(cursorSlices);
    // A walker that returns its suffix gives the index to the entry, which makes the slice.
    expect(flatBody(lispSrc, "$drop_n")).toMatch(/\(let \(\(cur-i \(\$drop_n\$cur1\$suf1 [^\n]+\(make-bstr-slice \S+ cur-i /);
    expect(flatBody(lispSrc, "$drop_n$cur1$suf1")).not.toMatch(cursorSlices);

    const fasl = emitted.strings.faslPath;
    const script = [
      '(assert (bend.strings:starts-with "abc" (char-code #\\a)))',
      '(assert (not (bend.strings:starts-with "" (char-code #\\a))))',
      '(assert (= (bend.strings:count-a "aaabaa") 3))',
      '(assert (= (bend.strings:count-char "banana" (char-code #\\a)) 6))',
      '(let ((sp (bend.strings:split-first "hello"))',
      '      (emp (bend.strings:split-first "")))',
      "  (assert (bend.strings:split-p sp))",
      "  (assert (= (bend.strings:split-head sp) (char-code #\\h)))",
      // the rest is most of its source, so it is stored as a slice, not copied
      "  (assert (bend.strings::bstr-slice-p (bend.strings:split-rest-slot sp)))",
      '  (assert (string= (bend.strings::bstr->string (bend.strings:split-rest-slot sp)) "ello"))',
      "  (assert (bend.strings:emptystr-p emp)))",
      '(assert (bend.strings::bstr-cat-p (bend.strings::$repeat_chunk 10 "abcdefgh")))',
      '(let ((big (bend.strings:repeat-chunk 10 "abcdefgh")))',
      "  (assert (typep big '(simple-array character (*))))",
      "  (assert (= (length big) 80))",
      '  (assert (string= (subseq big 0 16) "abcdefghabcdefgh"))',
      "  (assert (= (bend.strings:count-char big (char-code #\\a)) 19)))",
      '(assert (= (bend.strings:count-pairs "aaba" (char-code #\\a)) 1))',
      // a peeled String.get on a tail slice reads it in place: a copy of the rest
      // at each step conses about 5 GB here, the walk itself about 4 MB
      "(let ((s (make-string 50000 :initial-element #\\a))",
      "      (before (sb-ext:get-bytes-consed)))",
      "  (assert (= (bend.strings:count-pairs s (char-code #\\a)) 49999))",
      "  (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '    (assert (< consed 100000000) () "count-pairs consed ~:D bytes: String.get copies the slice" consed)))',
      '(assert (= (bend.strings:skip-range "xxa" 97 98) 2))',
      '(assert (= (bend.strings:skip-range "xxx" 97 98) 3))',
      '(assert (= (bend.strings:skip-range "" 97 98) 0))',
      '(assert (= (bend.strings:drop-len 2 "hello") 3))',
      '(assert (= (bend.strings:drop-len 9 "hello") 0))',
      // peeled, neither walk conses per char: a slice per step is about 3 MB here
      "(let ((s (make-string 50000 :initial-element #\\x))",
      "      (before (sb-ext:get-bytes-consed)))",
      "  (assert (= (bend.strings:skip-range s 97 98) 50000))",
      "  (assert (= (bend.strings:drop-len 40000 s) 10000))",
      "  (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '    (assert (< consed 1000000) () "skip-range and drop-len consed ~:D bytes" consed)))',
      // a stored slice under a quarter of its source is copied out; a longer one is kept
      "(let ((s (make-string 1000 :initial-element #\\b)))",
      "  (let ((short (bend.strings:split-rest-slot (bend.strings:store-rest 990 s)))",
      "        (long (bend.strings:split-rest-slot (bend.strings:store-rest 10 s))))",
      "    (assert (typep short '(simple-array character (*))))",
      "    (assert (= (length short) 10))",
      "    (assert (bend.strings::bstr-slice-p long))",
      "    (assert (eq (bend.strings::bstr-slice-str long) s))",
      "    (assert (= (bend.strings::bstr-length long) 990))))",
      // reading the head of a growing concatenation flattens it each step when it
      // is done by flattening: about 800 MB here; walking its left side, about 1 MB
      // an ASCII char put before a long string is one shared string, not a new one each time
      "(let ((a (bend.strings::bstr-con 97 (make-string 64 :initial-element #\\z)))",
      "      (b (bend.strings::bstr-con 97 (make-string 64 :initial-element #\\y))))",
      "  (assert (eq (bend.strings::bstr-cat-left a) (bend.strings::bstr-cat-left b))))",
      // the character a slice's source holds in front of it, put in front of it: the slice one
      // longer, of the same source; any other character, or no character in front, links or copies
      "(let* ((s (concatenate 'string (make-string 500 :initial-element #\\b) (make-string 500 :initial-element #\\c)))",
      "       (same (bend.strings::$put_back 400 (char-code #\\b) s))",
      "       (other (bend.strings::$put_back 400 (char-code #\\x) s))",
      "       (whole (bend.strings::$put_back 0 (char-code #\\b) s))",
      "       (short (bend.strings::$put_back 990 (char-code #\\x) s))",
      "       (twice (bend.strings::bstr-con 98 (bend.strings::bstr-con 98 (bend.strings::$drop_n 400 s)))))",
      "  (assert (bend.strings::bstr-slice-p same))",
      "  (assert (eq (bend.strings::bstr-slice-str same) s))",
      "  (assert (= (bend.strings::bstr-slice-pos same) 399))",
      "  (assert (= (bend.strings::bstr-slice-pos twice) 398))",
      "  (assert (string= (bend.strings::bstr->string same) (subseq s 399)))",
      "  (assert (bend.strings::bstr-cat-p other))",
      '  (assert (string= (bend.strings::bstr->string other) (concatenate \'string "x" (subseq s 400))))',
      "  (assert (bend.strings::bstr-cat-p whole))",
      "  (assert (= (bend.strings::bstr-length whole) 1001))",
      // a short slice that is not extended is copied, as a stored one is: the result keeps no big source
      "  (assert (typep short '(simple-array character (*))))",
      '  (assert (string= short "xcccccccccc")))',
      // one long enough to link, under a quarter of its source: the link holds a copy of it
      "(let* ((s (make-string 4000 :initial-element #\\d))",
      "       (r (bend.strings::$put_back 3900 (char-code #\\x) s)))",
      "  (assert (bend.strings::bstr-cat-p r))",
      "  (assert (typep (bend.strings::bstr-cat-right r) '(simple-array character (100)))))",
      // a character with no code of its own reads as U+FFFD, and extends a slice that has U+FFFD in front
      "(let* ((s (concatenate 'string (string (code-char #xfffd)) (make-string 80 :initial-element #\\z)))",
      "       (r (bend.strings::bstr-con #xd800 (bend.strings::$drop_n 1 s))))",
      "  (assert (and (bend.strings::bstr-slice-p r) (= (bend.strings::bstr-slice-pos r) 0))))",
      '(assert (= (bend.strings:rev-heads "") 0))',
      '(assert (= (bend.strings:rev-heads "abab") 2))',
      "(let ((s (make-string 20000 :initial-element #\\a))",
      "      (before (sb-ext:get-bytes-consed)))",
      "  (assert (= (bend.strings:rev-heads s) 19999))",
      "  (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '    (assert (< consed 50000000) () "rev-heads consed ~:D bytes: bstr-head flattens" consed)))',
      '(write-line "STRINGS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("STRINGS_OK");
  });

  test("pairs: a pair returned and taken apart at once is two values, not a tuple", async () => {
    const lispSrc = fs.readFileSync(emitted.pairs.lispPath, "utf8");
    // Array.get's pair goes straight into the loop's split parameter
    expect(flatBody(lispSrc, "$array_sum")).toMatch(/\(multiple-value-bind \(_t_0 _t_1\) \(array-get-values-as bend-u32 .*\(\$sum_go\$s1 _k_0 _t_0 _t_1 0 0\)/);
    expect(flatBody(lispSrc, "$array_sum")).not.toContain("make-tuple");
    expect(flatBody(lispSrc, "$sum_go$s1")).not.toContain("make-tuple");
    // a function returning a pair has a twin returning two values, for the split parameter of its caller
    expect(hasDef(lispSrc, "$peek$mv")).toBe(true);
    expect(flatBody(lispSrc, "$peek_sum")).toContain("(multiple-value-bind (_t_0 _t_1) ($peek$mv ($fill _depth_0 _n_0) 0) ($peek_sum_go$s1 _k_0 _t_0 _t_1 0 0))");
    for (const f of ["$peek_sum", "$peek_sum_go$s1", "$peek$mv", "$peek_of$s1$mv"]) {
      expect(flatBody(lispSrc, f), f).not.toContain("make-tuple");
    }
    // A round enters the split twin with the pair's fields.
    expect(flatBody(lispSrc, "$lazy_go")).toContain("(done ($lazy_go$s2");
    expect(flatBody(lispSrc, "$spread")).toContain("(multiple-value-bind (_t_0 _t_1) ($min_max$mv _a_0 _b_0) ($spread_of$s0 _t_0 _t_1))");
    for (const f of ["$spread", "$min_max$mv", "$spread_of$s0", "$lazy_go$s2"]) {
      expect(flatBody(lispSrc, f), f).not.toContain("make-tuple");
    }
    // an element read from an Array<U32> dispatches over the union representations
    // and declares the element bend-u32
    expect(lispSrc).toContain("(array-get-values-as bend-u32");
    expect(lispSrc).toContain("(array-get-unchecked-values-as bend-u32");
    expect(lispSrc).toContain("(array-swap-values-as bend-u32");
    expect(
      defs(lispSrc)
        .flatMap((d) => d.body.map(printForm))
        .join(" "),
    ).toContain("(array-get-unchecked-values-as bend-u32 _b_0 3)");
    expect(defFtype(lispSrc, "$peek_of$s1")).toBe("(function (bend-u32 (or simple-vector (simple-array (unsigned-byte 32) (*))) bend-u32) (values tuple &optional))");
    expect(defFtype(lispSrc, "$peek_of$s1$mv")).toBe("(function (bend-u32 (or simple-vector (simple-array (unsigned-byte 32) (*))) bend-u32) (values (or simple-vector (simple-array (unsigned-byte 32) (*))) bend-u32 &optional))");

    const fasl = emitted.pairs.faslPath;
    const script = [
      "(assert (= (bend.pairs:array-sum 4 16 10) 165))",
      "(assert (= (bend.pairs:peek-sum 4 16 10) 220))",
      "(assert (= (bend.pairs:lazy-sum 4 16 10) 30))",
      "(assert (= (bend.pairs:spread 7 3) 4))",
      "(assert (= (bend.pairs:spread 3 7) 4))",
      "(assert (= (bend.pairs:div-sum 17 5) 5))",
      "(assert (= (bend.pairs:div-sum 17 0) 17))",
      "(assert (= (bend.pairs:swap-sum 4 16) 22))",
      // the public function still returns a pair
      "(let ((m (bend.pairs:min-max 9 2)))",
      "  (assert (= (bend.pairs::tuple-fst m) 2))",
      "  (assert (= (bend.pairs::tuple-snd m) 9)))",
      // a tuple per step is 32 bytes: a million steps would cons 32 MB
      "(dolist (f (list #'bend.pairs:array-sum #'bend.pairs:peek-sum #'bend.pairs:lazy-sum))",
      "  (funcall f 2 4 1000)",
      "  (let ((before (sb-ext:get-bytes-consed)))",
      "    (funcall f 2 4 1000000)",
      "    (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '      (assert (< consed 100000) () "~a consed ~:D bytes for a million steps" f consed))))',
      '(write-line "PAIRS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("PAIRS_OK");
  });

  test("pairs: a pair nested in a pair is taken apart to every depth its uses allow", async () => {
    const lispSrc = fs.readFileSync(emitted.nested_pairs.lispPath, "utf8");
    // a loop's triple, refilled each round by a function returning a triple, is three values
    const scan = flatBody(lispSrc, "$scan_go$s1s$mvs");
    expect(requireDef(lispSrc, "$scan_go$s1s$mvs").params).toEqual(["_g_0", "_r_f_0", "_r_s_f_0", "_r_s_s_0", "_i_0", "_acc_0"]);
    expect(scan).toContain("(multiple-value-bind (_t_2 _t_3 _t_4) ($cls$s0$mvs _t_0 _t_1)");
    expect(scan).toContain("(tail-loop (_g_0 _r_f_0 _r_s_f_0 _r_s_s_0 _i_0 _acc_0)");
    expect(scan).toContain("(again _h_0 _t_2 _t_3 _t_4 ");
    expect(scan).not.toContain("make-tuple");
    // the leaves are declared with the types of the triple's components
    expect(defFtype(lispSrc, "$cls$s0$mvs")).toBe("(function ((or simple-vector (simple-array (unsigned-byte 32) (*))) bend-u32) (values (or simple-vector (simple-array (unsigned-byte 32) (*))) bend-u32 boolean &optional))");
    // a triple returned and taken apart by the caller
    expect(
      defs(lispSrc)
        .flatMap((d) => d.body.map(printForm))
        .join(" "),
    ).toContain("(multiple-value-bind (_t_0 _t_1 _t_2) ($sort3$mvs _a_0 _b_0) ($spread3_of$s0s _t_0 _t_1 _t_2))");
    // A & B & C & D, and (A & B) & C
    const quad = flatBody(lispSrc, "$quad_go$s1ss");
    expect(requireDef(lispSrc, "$quad_go$s1ss").params).toEqual(["_n_0", "_q_f_0", "_q_s_f_0", "_q_s_s_f_0", "_q_s_s_s_0", "_i_0"]);
    expect(quad).toContain("(multiple-value-bind (_t_0 _t_1 _t_2 _t_3) ($quad_next$mvss _i_0 _q_f_0 _q_s_f_0 _q_s_s_f_0 _q_s_s_s_0)");
    expect(quad).toContain("(tail-loop (_n_0 _q_f_0 _q_s_f_0 _q_s_s_f_0 _q_s_s_s_0 _i_0)");
    expect(quad).toContain("(again _p_0 _t_0 _t_1 _t_2 _t_3 ");
    expect(quad).not.toContain("make-tuple");
    const left = flatBody(lispSrc, "$left_go$s1f");
    expect(requireDef(lispSrc, "$left_go$s1f").params).toEqual(["_n_0", "_r_f_f_0", "_r_f_s_0", "_r_s_0", "_acc_0"]);
    expect(left).toContain("(multiple-value-bind (_t_0 _t_1 _t_2) ($left_next$mvf _r_f_f_0 _r_f_s_0 _r_s_0)");
    expect(left).toContain("(tail-loop (_n_0 _r_f_f_0 _r_f_s_0 _r_s_0 _acc_0)");
    expect(left).toContain("(again _p_0 _t_0 _t_1 _t_2 ");
    expect(left).not.toContain("make-tuple");
    // A round enters the twin with the nested pair split into fields.
    expect(flatBody(lispSrc, "$lazy3_go")).toContain("(done ($lazy3_go$s2s");
    // a component returned whole is made again where the loop returns it
    expect(flatBody(lispSrc, "$tail_go$s1s")).toMatch(/\(let \(\(_t_0 \(make-tuple _r_s_f_0 _r_s_s_0\)\)\)\s*\(done _t_0\)/);
    // a loop of several defs keeps its parameters whole
    expect(defs(lispSrc).some((d) => /^\$(ping|pong|mixa|mixb)\$s/.test(d.name))).toBe(false);
    // a component passed on whole to a def that takes its parts goes on as those parts
    expect(flatBody(lispSrc, "$keep_go$s1s")).toContain("($keep_sum$s0 _r_s_f_0 _r_s_s_0)");
    expect(flatBody(lispSrc, "$keep_go$s1s")).not.toContain("make-tuple");
    // a twin's round that makes one more pair goes on in the twin that takes that one apart too
    expect(flatBody(lispSrc, "$hop_with")).toContain("($hop_go$s1 _n_0 _x_0 1 _b_0)");
    expect(flatBody(lispSrc, "$hop_go$s1")).toContain("(done ($hop_go$s1_2 _p_0 _a_s_0 ");
    expect(flatBody(lispSrc, "$hop_go$s1_2")).not.toContain("make-tuple");

    const fasl = emitted.nested_pairs.faslPath;
    const P = "bend.nested_pairs";
    // the answers bend gives for the same calls
    const want: [string, number][] = [
      ["(scan 10 20)", 185],
      ["(scan 16 20)", 287],
      ["(scan 0 0)", 0],
      ["(spread3 7 3)", 8],
      ["(spread3 3 7)", 8],
      ["(quad 10 5)", 189],
      ["(quad 0 5)", 12],
      ["(left 10 4)", 240],
      ["(left 0 4)", 10],
      ["(lazy3 10 3)", 33],
      ["(lazy3 7 3)", 24],
      ["(lazy3 0 3)", 0],
      ["(mutual 10 4)", 28],
      ["(mutual 11 4)", 44],
      ["(mixed 10 4)", 28],
      ["(mixed 11 4)", 192],
      ["(keep 10 4)", 54],
      ["(keep 0 4)", 6],
      ["(tail-sum 10 4)", 13],
    ];
    const q = (call: string): string => call.replace(/^\((\S+)/, `(${P}:$1`);
    const script = [
      ...want.map(([call, v]) => `(assert (= ${q(call)} ${v}) () "${call} gave ~a" ${q(call)})`),
      // a nested pair handed back whole to the public function: ((2, 9, 7), (5, 8)) in bend
      `(let ((s (${P}:sort3 9 2)) (tl (${P}:tail 10 4)))`,
      `  (assert (equal (list (${P}::tuple-fst s) (${P}::tuple-fst (${P}::tuple-snd s)) (${P}::tuple-snd (${P}::tuple-snd s))) '(2 9 7)))`,
      `  (assert (equal (list (${P}::tuple-fst tl) (${P}::tuple-snd tl)) '(5 8))))`,
      // a tuple per round is 32 bytes: a million rounds would cons 32 MB (mutual, a loop of two defs, does: its
      // parameters stay whole)
      `(dolist (f (list (lambda (n) (${P}:scan 10 n)) (lambda (n) (${P}:quad n 5)) (lambda (n) (${P}:left n 4))`,
      `                 (lambda (n) (${P}:lazy3 n 3)) (lambda (n) (${P}:tail-sum n 4)) (lambda (n) (${P}:hop-with n 4 (${P}::make-tuple 1 2)))))`,
      "  (funcall f 1000)",
      "  (let ((before (sb-ext:get-bytes-consed)))",
      "    (funcall f 1000000)",
      "    (let ((consed (- (sb-ext:get-bytes-consed) before)))",
      '      (assert (< consed 100000) () "~a consed ~:D bytes for a million rounds" f consed))))',
      '(write-line "NESTED_PAIRS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("NESTED_PAIRS_OK");
  });

  test("a field read from a list cell, a pair or a slot that is not declared says its type", () => {
    const text = (k: keyof typeof emitted) => fs.readFileSync(emitted[k].lispPath, "utf8");
    expect(
      defs(text("frames"))
        .flatMap((d) => d.body.map(printForm))
        .join(" "),
    ).toContain("(let* ((_x_0 (the bend-u32 (car _xs_0))) (_t_0 (the list (cdr _xs_0))))");
    expect(text("lazy")).toContain("(_a_0 (the bend-u32 (tuple-fst _p_0)))");
    // a slot that holds a vector or a record has no declared type
    expect(text("reuse")).toContain("(_buf_0 (the (or simple-vector (simple-array (unsigned-byte 32) (*))) (c-buf _o_0)))");
    expect(text("rebuild")).toContain("(_t_0 (the p (box-p-slot _o_0)))");
    // a slot declared with its type is read as it is
    expect(text("reuse")).not.toMatch(/\(the bend-u32 \(c-[a-z0-9]+ /);
  });

  test("loops: a loop's parameters keep their types in every round, and a Bool.pick its value's type", async () => {
    const lispSrc = fs.readFileSync(emitted.loops.lispPath, "utf8");
    // defbend declares the head's types so they still apply after psetq updates the slots.
    expect(requireDef(lispSrc, "$mix_go").params).toEqual(["_n_0", "_i_0", "_acc_0"]);
    expect(defFtype(lispSrc, "$mix_go")).toBe("(function (bend-nat bend-u32 bend-u32) (values bend-u32 &optional))");
    expect(defBody(lispSrc, "$mix_go")).not.toContain("(declare (type");
    // Bool.pick returns its type parameter, which the ftype has as t
    expect(lispSrc).toContain("(_step_0 (the bend-u32 (if _odd_0 3 5)))");

    const fasl = emitted.loops.faslPath;
    const script = [
      "(defun ref-mix (n)",
      "  (let ((i 0) (acc 0))",
      "    (dotimes (k n (logxor acc i))",
      "      (let ((step (if (= (logand i 1) 1) 3 5)))",
      "        (setf acc (logand #xffffffff (+ (logand #xffffffff (* acc 31)) i))",
      "              i (logand #xffffffff (+ i step)))))))",
      "(dolist (n '(0 1 2 7 1000 100000))",
      '  (assert (= (bend.loops:mix n) (ref-mix n)) () "mix ~a: ~a, expected ~a" n (bend.loops:mix n) (ref-mix n)))',
      // two rounds that differ only in the def they go to are two arms
      "(assert (= (bend.loops:bit-a 0) 10))",
      "(assert (= (bend.loops:bit-a 1) 20))",
      // a function value that calls the loop's def returns to the def that called it
      "(assert (= (bend.loops:lam-step 2) 17))",
      '(write-line "LOOPS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("LOOPS_OK");
  });

  test("pick: a call of Bool.pick is an if: no thunk for either arm, only the selected arm runs, a self call in an arm is a loop round", async () => {
    const lispSrc = fs.readFileSync(emitted.pick.lispPath, "utf8");
    const body = (f: string) => defBody(lispSrc, f);
    for (const f of ["$walk", "$guard", "$label", "$labels"]) {
      expect(body(f), f).not.toContain("make-bthunk");
      expect(body(f), f).not.toContain("$bool_pick");
    }
    expect(body("$guard")).toContain("(the bend-u32 (if _c_0 7 ($deep _n_0)))");
    expect(body("$walk")).toContain("(again ");

    const script = [
      "(defun ref-walk (n)",
      "  (let ((acc 0))",
      "    (dotimes (k n acc)",
      "      (setf acc (logand #xffffffff (+ acc (if (= (logand acc 1) 1) 3 1)))))))",
      // a million rounds through an arm: a loop, no stack
      "(dolist (n '(0 1 2 7 1000 1000000))",
      '  (assert (= (bend.pick:walk n 0) (ref-walk n)) () "walk ~a" n))',
      // the arm not selected would take 10^12 rounds
      "(assert (= (bend.pick:guard t (expt 10 12)) 7))",
      "(assert (= (bend.pick:guard nil 1000) 1000))",
      '(assert (string= (bend.pick:label t "a" "b") "a"))',
      '(assert (string= (bend.pick:label nil "a" "b") "b"))',
      '(assert (string= (bend.pick:bend-labels 3) "odd"))',
      '(assert (string= (bend.pick:bend-labels 4) "even"))',
      '(write-line "PICK_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.pick.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("PICK_OK");
  });

  test("eager: calls pass typed U32 values and array-pair twins pass fields separately", async () => {
    const lispSrc = fs.readFileSync(emitted.eager.lispPath, "utf8");
    const body = (f: string): string => defText(lispSrc, f);
    const ftype = (f: string) => defFtypePart(lispSrc, f, "params");
    expect(body("$sum_keep")).toContain("($keep (= _x_0 0) ($inc (logand #xffffffff (* _acc_0 3))))");
    expect(body("$guard")).toContain("($keep2 _c_0 ($deep _n_0))");
    expect(body("$guard2")).toContain("($keep2 _c_0 (logand #xffffffff (+ _k_0 1)))");
    expect(body("$guard3")).toContain("($pass _c_0 ($deep _n_0))");
    expect(body("$g")).toContain("($keep4 _d_0 ($bump _c_0 ($deep _n_0)))");
    expect(body("$fcmp")).toContain("($keepb _c_0 (f32-lt _f_0 1.0f0))");
    for (const f of ["$keep", "$keep2", "$pass", "$bump"]) expect(ftype(f), f).toBe("(boolean bend-u32)");
    for (const f of ["$sum_keep", "$keep", "$guard", "$guard2", "$keep2", "$guard3", "$pass", "$bump", "$g", "$fcmp", "$sumb_go"]) {
      expect(body(f), f).not.toMatch(argumentThunks);
    }
    expect(hasDef(lispSrc, "$sumb_go$s1")).toBe(true);
    expect(body("$sumb_go$s1")).not.toContain("make-tuple");
    expect(flatBody(lispSrc, "$sumw_go")).toContain("(let* ((");
    expect(hasDef(lispSrc, "$sumw_go$s1")).toBe(true);
    expect(body("$sumw_go$s1")).not.toContain("make-tuple");

    const script = [
      "(defun ref-sum (n)",
      "  (let ((acc 0))",
      "    (dotimes (k n acc)",
      "      (setf acc (logand #xffffffff (+ acc (if (evenp acc) (logand #xffffffff (1+ (* acc 3))) 0)))))))",
      "(dolist (n '(0 1 2 7 1000 100000))",
      '  (assert (= (bend.eager:sum-keep n 0) (ref-sum n)) () "sum-keep ~a" n))',
      "(assert (= (bend.eager:guard nil 1000) 0))",
      "(assert (= (bend.eager:guard t 1000) 1000))",
      "(assert (= (bend.eager:guard2 t 41) 42))",
      "(assert (= (bend.eager:guard2 nil 41) 0))",
      "(assert (= (bend.eager:guard3 nil 1000) 0))",
      "(assert (= (bend.eager:guard3 t 1000) 1001))",
      "(assert (= (bend.eager:g t nil 1000) 0))",
      "(assert (= (bend.eager:g t t 1000) 1001))",
      // The helper computes the next accumulator each round.
      "(assert (= (bend.eager:acc-lp 1 nil 9 0) 0))",
      "(assert (= (bend.eager:acc-lp 1000000 t 5 7) 7))",
      "(assert (= (bend.eager:acc-lp 3 t 5 7) 7))",
      "(assert (= (bend.eager:acc-main 1 9) 0))",
      // NaN compares false, including when keepb selects the comparison's result.
      "(assert (eq (bend.eager:fcmp t (sb-kernel:make-single-float #x7fc00000)) nil))",
      "(assert (eq (bend.eager:fcmp nil (sb-kernel:make-single-float #x7fc00000)) nil))",
      "(assert (eq (bend.eager:fcmp t 0.5f0) t))",
      // 4 words of bytes 1..4: 10 per word; n past the end wraps around
      "(assert (= (bend.eager:sumb 2 0) 0))",
      "(assert (= (bend.eager:sumb 2 1) 1))",
      "(assert (= (bend.eager:sumb 2 16) 40))",
      "(assert (= (bend.eager:sumb 0 3) 6))",
      "(assert (= (bend.eager:sumb 1 9) 21))",
      "(assert (= (bend.eager:sumw 3 0) 0))",
      "(assert (= (bend.eager:sumw 3 5) 35))",
      "(assert (= (bend.eager:sumw 0 3) 21))",
      '(write-line "EAGER_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.eager.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("EAGER_OK");
  });

  test("tails: a def that ends in a call of a function value declares no result, and the call is a jump", async () => {
    const lispSrc = fs.readFileSync(emitted.tails.lispPath, "utf8");
    const body = (f: string) => defBody(lispSrc, f);
    const result = (f: string) => defFtypePart(lispSrc, f, "result");
    // add_then ends in k(..); sum_k and walk are loops that end in k(..); run ends in a call of sum_k, again of walk
    for (const f of ["$add_then", "$sum_k", "$walk", "$run", "$again"]) expect(result(f), f).toBe("*");
    // a def that ends in no such call says its result, and so does every public entry
    for (const f of ["$ident", "$ones", "$more", "run", "again"]) expect(result(f), f).toMatch(/^\(values (bend-u32|list) &optional\)$/);
    // where the call is not what the def ends in, the call says the type
    expect(body("$more")).toContain("(the bend-u32 ($run ");
    expect(body("$run")).not.toContain("(the ");
    expect(body("$again")).not.toContain("(the ");

    const script = [
      // a million continuations, each a call that ends in the next, on the default control stack
      "(assert (= (bend.tails:run 1000000) 1000000))",
      "(assert (= (bend.tails:again 1000000 0 0) 1000000))",
      "(assert (= (bend.tails:more 10) 11))",
      "(assert (= (bend.tails:main) 151))",
      '(write-line "TAILS_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.tails.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("TAILS_OK");
  });

  test("reuse: a function that takes a Type-kinded record apart fills in its cell instead of making a new one", async () => {
    const lispSrc = fs.readFileSync(emitted.reuse.lispPath, "utf8");
    const body = (f: string) => defBody(lispSrc, f);
    // c.store makes a C in each arm: its twin fills in the cell it is given
    expect(requireDef(lispSrc, "$c_store$r").params[0]).toBe("$cell");
    expect(body("$c_store$r")).not.toContain("make-c");
    expect(body("$c_put")).toContain("($c_store$r _o_0 ");
    // c.bump stores only the slot that changes
    expect(body("$c_bump")).not.toContain("make-c");
    expect(body("$c_bump")).toContain("(setf (c-w _o_0) ");
    expect(body("$c_bump")).not.toContain("(c-buf _o_0) _buf_0");
    expect(body("$c_out")).not.toContain("setf");
    expect(lispSrc).toMatch(/\(defstruct \(c [^\n]*\n  \(buf nil\)\n/);
    // D is Data: a value may be shared, so it is never filled in
    expect(body("$d_put")).toContain("(make-d ");
    expect(lispSrc).not.toContain("(setf (d-");
    expect(lispSrc).toContain("(n 0 :type bend-u32 :read-only t)");
    // two lets with the same text that are not Data are two values
    expect(body("$two")).toContain("(_y_0 ($mk _k_0))");
    expect(body("$two_ctr")).toContain("(_y_0 (make-e _k_0 0))");
    expect(body("$two_arr")).toContain("(_y_0 (array-new-as bend-u32 2 _k_0))");
    // a maker that fills in its own parameter: its twin fills in the cell it is given
    expect(body("$e_add$r")).toContain("(setf (e-n $cell)");
    // ftypes name the type F, the struct is its constructor Mk
    expect(body("$f_bump")).not.toContain("make-mk");

    const script = [
      "(defun ref-crun (k)",
      "  (let ((buf (make-array 8 :initial-element 0)) (n 0) (w 0))",
      "    (dotimes (i k)",
      "      (let ((w2 (logand #xffffffff (+ w 3))))",
      "        (if (= (logand n 1) 1)",
      "            (setf (aref buf (logand n 7)) w2 w 0)",
      "            (setf w w2))",
      "        (setf n (logand #xffffffff (1+ n)) w (logand #xffffffff (1+ w)))))",
      "    (logand #xffffffff (+ n (* w 1000) (* 7 (aref buf 3))))))",
      "(dolist (k '(0 1 2 3 4 5 11 12 1000))",
      '  (assert (= (bend.reuse:crun k) (ref-crun k)) () "crun ~a: ~a /= ~a" k (bend.reuse:crun k) (ref-crun k)))',
      "(dolist (n '(0 1 41))",
      '  (assert (= (bend.reuse:dtwice n) (+ (+ n 6) (* 1000 (+ n 8)))) () "dtwice ~a: ~a" n (bend.reuse:dtwice n)))',
      "(assert (= (bend.reuse:two 5) 1))",
      "(assert (= (bend.reuse:two-ctr 5) 1))",
      "(assert (= (bend.reuse:two-arr 5) 57))",
      "(assert (= (bend.reuse:mvw 4) 7))",
      "(assert (= (bend.reuse:frun 10) 21))",
      // a round makes two records without reuse: 64 MB over a million rounds
      "(bend.reuse:crun 1000)",
      "(let ((b (sb-ext:get-bytes-consed)))",
      "  (assert (= (bend.reuse:crun 1000000) (ref-crun 1000000)))",
      "  (let ((d (- (sb-ext:get-bytes-consed) b)))",
      '    (assert (< d 8000000) () "crun conses ~a bytes" d)))',
      '(write-line "REUSE_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.reuse.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("REUSE_OK");
  });

  test("build: a loop that puts characters in front of its accumulator fills a buffer; ropes flatten without a cons per node", async () => {
    const lispSrc = fs.readFileSync(emitted.build.lispPath, "utf8");
    const defOf = (name: string) => defBody(lispSrc, name);
    for (const f of ["$fill_go", "$codes_go", "$lenof_go"]) expect(defOf(f), f).toContain("(bsb-con ");
    expect(defOf("$two_go").match(/\(bsb-con /g)?.length).toBe(2);
    expect(defOf("$twice_go").match(/\(bsb-done /g)?.length).toBe(1);
    // a read in another slot keeps bstr-con for that accumulator, and the one it copies into stays
    expect(defOf("$dup_go")).not.toContain("bsb-con");
    // a round that reads the accumulator keeps bstr-con
    expect(defOf("$mark_go")).not.toContain("bsb-con");
    expect(defOf("$mark_go")).toContain("(bstr-con ");
    const script = [
      "(defun ref-scalar (c) (cond ((< c #xd800) c) ((< c #xe000) (+ c #x800)) ((< c #x110000) c) (t (+ #x10000 (logand c #xffff)))))",
      "(defun ref-codes (n k) (let ((s (make-string n))) (dotimes (i n s) (setf (char s (- n 1 i)) (code-char (ref-scalar (logand (+ k i) #xffffffff)))))))",
      '(defun ref-tree (n) (if (= n 0) "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef!" (let ((u (ref-tree (1- n)))) (concatenate \'string u "(" u))))',
      "(defun rep (n s) (apply #'concatenate 'string (make-list n :initial-element s)))",
      // the buffer grows past its first 16 characters; the starting string stays at the end, short or long
      '(assert (string= (bend.build:bend-fill 0 "ab") "ab"))',
      '(assert (string= (bend.build:bend-fill 5 "") "xxxxx"))',
      '(assert (string= (bend.build:bend-fill 40 "ab") (concatenate \'string (make-string 40 :initial-element #\\x) "ab")))',
      '(assert (string= (bend.build:bend-fill 3 (make-string 100 :initial-element #\\q)) (concatenate \'string "xxx" (make-string 100 :initial-element #\\q))))',
      // code points made scalars by the fixture: ASCII to two bytes, past the surrogates, astral, past the last code point
      "(dolist (nk '((300 0) (40 #xd7f0) (40 #x10fff0) (20 #x1f600) (3 #xffffffff)))",
      '  (assert (string= (bend.build:codes (first nk) (second nk)) (ref-codes (first nk) (second nk))) () "codes ~a" nk))',
      // a Char that is not a Unicode scalar, a surrogate or a code past U+10FFFF, is U+FFFD in the Lisp
      // (bchar), as bsb-con reads it; bend keeps the code and prints it as \u{hex}: a known divergence
      "(dolist (c '(#xd800 #xdfff #x110000 #xffffffff))",
      '  (assert (char= (bend.build::bchar c) (code-char #xfffd)) () "bchar ~x" c)',
      '  (multiple-value-bind (bb bp) (bend.build::bsb-con "" 0 c)',
      '    (assert (string= (bend.build::bstr->string (bend.build::bsb-done bb bp "a")) (coerce (list (code-char #xfffd) #\\a) \'string)) () "bsb-con ~x" c)))',
      '(assert (= (bend.build:lenof 0 "") 0))',
      '(assert (= (bend.build:lenof 1000 "ab") 1002))',
      '(assert (string= (bend.build:two 3) "aaabbb|"))',
      '(assert (string= (bend.build:mark 5) "xyxyx"))',
      '(assert (string= (bend.build:twice 3) "ttt|ttt|"))',
      '(assert (string= (bend.build:dup 3) "aaaaa"))',
      // a short slice the loop started from is copied as bstr-con copied it, not linked: the result keeps no big source alive
      "(defun holds (x big) (cond ((bend.build::bstr-slice-p x) (eq (bend.build::bstr-slice-str x) big)) ((bend.build::bstr-cat-p x) (or (holds (bend.build::bstr-cat-left x) big) (holds (bend.build::bstr-cat-right x) big))) (t (eq x big))))",
      "(let* ((big (make-string 100000 :initial-element #\\s)) (sl (bend.build::make-bstr-slice big 0 10)))",
      "  (dolist (n '(1 60 100))",
      "    (let ((r (bend.build::$fill_go n 120 sl)))",
      '      (assert (not (holds r big)) () "fill ~a keeps the source" n)',
      "      (assert (string= (bend.build::bstr->string r) (concatenate 'string (make-string n :initial-element #\\x) (make-string 10 :initial-element #\\s))))))",
      "  (assert (eq (bend.build::$fill_go 0 120 sl) sl)))",
      '(assert (string= (bend.build:left 20000) (rep 20000 "<abc>")))',
      '(assert (string= (bend.build:right 20000) (rep 20000 "<abc>")))',
      "(assert (string= (bend.build:tree 12) (ref-tree 12)))",
      // a node per character before: 48 bytes each, and the chain kept until flattened
      '(bend.build:bend-fill 1000 "")',
      "(let ((b (sb-ext:get-bytes-consed)))",
      '  (assert (= (length (bend.build:bend-fill 300000 "")) 300000))',
      "  (let ((d (- (sb-ext:get-bytes-consed) b)))",
      '    (assert (< d 8000000) () "fill conses ~a bytes" d)))',
      // flattening a chain of 50000 nodes conses its string and no list (old: 16 bytes a node);
      // the tree pushes a cons only at its 1024 nodes with two unflattened sides
      "(dolist (r (list (bend.build::$left 50000) (bend.build::$right 50000) (bend.build::$tree 10)))",
      "  (assert (bend.build::bstr-cat-p r))",
      "  (let ((b (sb-ext:get-bytes-consed)))",
      "    (let ((n (length (bend.build::bstr->string r))))",
      "      (let ((d (- (sb-ext:get-bytes-consed) b)))",
      '        (assert (< d (+ (* 4 n) 131072)) () "flatten of ~a chars conses ~a bytes" n d)))))',
      '(write-line "BUILD_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.build.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("BUILD_OK");
  });

  test("build: an accumulator read by the loop's condition or captured by a lambda keeps bstr-con; the pair pass's twins fill a buffer", async () => {
    const src = fs.readFileSync(emitted.build.lispPath, "utf8");
    // the condition of the loop reads the accumulator: a match on it (pad), its length (upto)
    // The returned lambda captures it (wrap); hold and its $mv twin also return it directly.
    for (const f of ["$pad_go", "$upto_go", "$wrap_go", "$hold_go", "$hold_go$mv"]) {
      expect(defText(src, f), f).not.toContain("bsb-con");
      expect(defText(src, f), f).toContain("(bstr-con ");
    }
    expect(defText(src, "$hold_go$mv")).toContain("(done (values (bstr-store _acc_0) (lambda ");
    // the pair parameter split and the pair result in values: that twin is what the caller runs, and it fills a buffer
    expect(defText(src, "$alt")).toContain("($alt_go$s1$mv ");
    const twin = defText(src, "$alt_go$s1$mv");
    expect(twin).toContain("(bsb-con ");
    expect(twin).toContain("(values (bstr-store _acc_0) ");
    expect(twin).not.toContain("(bstr-con ");
    expect(twin).not.toContain("(make-tuple ");
    expect(twin).not.toContain("(tuple-");
    // bend's answers (bend run on the same calls); a Char is its code point
    const cases: [string, string][] = [
      ['(bend.build:pad 3 "ab")', "aaaab"],
      ['(bend.build:pad 5 "")', ""],
      ['(bend.build:pad 0 "xy")', "xy"],
      ['(bend.build:upto 5 "ab")', "uuuab"],
      ['(bend.build:upto 2 "abc")', "abc"],
      ['(bend.build:upto 0 "")', ""],
      ['(bend.build:upto 40 "")', "u".repeat(40)],
      ['(bend.build:wrap 3 "s")', "wwws"],
      ['(bend.build:wrap 0 "s")', "s"],
      ['(bend.build:hold 3 "s")', "vvvsvvv"],
      ['(bend.build:hold 0 "s")', "s"],
      ['(bend.build:hold 20 "-")', `${"v".repeat(20)}-${"v".repeat(20)}`],
      ["(bend.build:alt 4 97 98)", "ababa."],
      ["(bend.build:alt 3 97 98)", "baba."],
      ["(bend.build:alt 0 97 98)", "a."],
      ["(bend.build:alt 41 120 121)", `${"yx".repeat(21)}.`],
    ];
    const script = [...cases.map(([call, want]) => `(let ((r ${call})) (assert (string= r ${JSON.stringify(want)}) () "~a: ~s" '${call} r))`), '(write-line "BUILD_REFUSE_OK")'].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.build.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("BUILD_REFUSE_OK");
  });

  test("fwd: a function that puts pieces in front of a call to itself writes them forward in a loop", async () => {
    const lispSrc = fs.readFileSync(emitted.fwd.lispPath, "utf8");
    const defOf = (name: string) => defBody(lispSrc, name);
    // String entries span once; their cursor workers read the characters in the loop.
    for (const f of ["$clean", "$esc", "$upto"]) {
      const entry = defOf(f);
      expect(entry, f).toContain("(bstr-span ");
      expect(entry, f).toContain("(" + f + "$cur0 ");
      const worker = defOf(f + "$cur0");
      expect(worker, f).toMatch(/\(char-code \(schar \(the bend-str \S+\) \(the fixnum \S+\)\)\)/);
      expect(worker, f).not.toMatch(/[(]bstr-(?:slice-)?tail /);
      if (f !== "$upto") expect(worker, f).not.toMatch(cursorSlices);
    }
    // $copies takes a pair: its rounds run in the twin that takes the pair's parts.
    expect(defOf("$copies")).toContain("($copies$s1 ");
    for (const f of ["$clean$cur0", "$esc$cur0", "$upto$cur0", "$pad", "$joinl", "$codes", "$copies$s1", "$bound"]) {
      expect(defOf(f), f).toContain("(buffer-loop (");
      expect(defOf(f), f).toContain("(done ");
      expect(defOf(f).split("(" + f + " ").length, f + " calls itself").toBe(1);
    }
    // The recursive result read twice is bound to a name: a frame on the heap for what is done with it, and no buffer.
    expect(defOf("$twice$cur0")).not.toContain("($twice$cur0 ");
    expect(defOf("$twice$cur0")).toContain("(save (_c_0))");
    expect(defOf("$twice$cur0")).toContain("(yield (bstr-append _x_0 _r_0))");
    expect(defOf("$twice$cur0")).not.toContain("(buffer-loop ");
    expect(defOf("$twice")).not.toContain("(buffer-loop ");
    // expected values: bend's run of the fixture (bend fwd.bend), but for the code
    // points that are not Unicode scalars, which are the runtime's (bchar), and the
    // 1,000,000 characters, which bend's interpreter does not get through
    const script = [
      "(defun ref-scalar (c) (cond ((< c #xd800) c) ((< c #xe000) (+ c #x800)) ((< c #x110000) c) (t (+ #x10000 (logand c #xffff)))))",
      "(defun ref-codes (n k) (let ((s (make-string n))) (dotimes (i n s) (setf (char s i) (code-char (ref-scalar (logand (+ k i) #xffffffff)))))))",
      "(defun holds (x big) (cond ((bend.fwd::bstr-slice-p x) (eq (bend.fwd::bstr-slice-str x) big)) ((bend.fwd::bstr-cat-p x) (or (holds (bend.fwd::bstr-cat-left x) big) (holds (bend.fwd::bstr-cat-right x) big))) (t (eq x big))))",
      // a char in front, the base past the last round
      '(assert (string= (bend.fwd:clean (coerce (list (code-char 0) #\\a (code-char 0) #\\b #\\c) \'string)) "?a?bc"))',
      '(assert (string= (bend.fwd:clean "") ""))',
      // several arms, each a different string or a char, in front of one bound call
      '(assert (string= (bend.fwd:esc "a<b>&\\"c") "a&lt;b&gt;&amp;\\"c"))',
      '(assert (string= (bend.fwd:esc "") ""))',
      '(assert (string= (bend.fwd:esc "plain") "plain"))',
      // an arm with no call
      '(assert (string= (bend.fwd:upto "ab|xyz") "abxyz"))',
      '(assert (string= (bend.fwd:upto "abc") "abc"))',
      '(assert (string= (bend.fwd:upto "|rest") "rest"))',
      '(assert (string= (bend.fwd:upto "") ""))',
      '(assert (string= (bend.fwd:bound 3 "seed" t) "azero!"))',
      '(assert (string= (bend.fwd:bound 3 "seed" nil) "bzero!"))',
      '(assert (string= (bend.fwd:bound 1 "seed" t) "seed"))',
      // a record parameter: 500000 rounds would not fit the stack
      '(assert (string= (bend.fwd:copies-ab 5) "ababa"))',
      "(assert (= (length (bend.fwd:copies-ab 500000)) 500000))",
      // A string value supplies the piece for each round.
      '(assert (string= (bend.fwd:pad "ab" 3) "ababab"))',
      '(assert (string= (bend.fwd:pad "ab" 0) ""))',
      '(assert (string= (bend.fwd:pad-esc "<" 2) "&lt;&lt;"))',
      '(assert (string= (bend.fwd:pad-esc "<" 0) ""))',
      '(assert (equal (bend.fwd::$pad "ab" 0) ""))',
      '(assert (string= (bend.fwd::bstr->string (bend.fwd::$pad "ab" 40)) (format nil "~v@{~a~:*~}" 40 "ab")))',
      // two pieces in front, on a list
      '(assert (string= (bend.fwd:joinl (list "a" "bc")) "a;bc;."))',
      '(assert (string= (bend.fwd:joinl nil) "."))',
      // code points as bstr-con reads them
      '(assert (string= (bend.fwd:codes 5 65) "ABCDE"))',
      "(assert (string= (bend.fwd:codes 3 233) (coerce (mapcar #'code-char '(233 234 235)) 'string)))",
      "(assert (string= (bend.fwd:codes 2 128512) (coerce (mapcar #'code-char '(128512 128513)) 'string)))",
      "(dolist (nk '((300 0) (40 #xd7f0) (40 #x10fff0) (3 #xffffffff)))",
      '  (assert (string= (bend.fwd:codes (first nk) (second nk)) (ref-codes (first nk) (second nk))) () "codes ~a" nk))',
      // a code that is not a Unicode scalar, as bfwd-con writes it: U+FFFD (bchar)
      "(dolist (c '(#xd800 #xdfff #x110000 #xffffffff))",
      '  (multiple-value-bind (fb fp) (bend.fwd::bfwd-con "" 0 c)',
      '    (assert (string= (bend.fwd::bstr->string (bend.fwd::bfwd-done fb fp "a")) (coerce (list (code-char #xfffd) #\\a) \'string)) () "bfwd-con ~x" c)))',
      // the call read twice
      '(assert (string= (bend.fwd:twice "ab") "ab!!b!!"))',
      '(assert (string= (bend.fwd:twice "") "!"))',
      // the base a short slice of a big string is copied, a long one linked; no piece: the slice as it is
      '(let* ((big (concatenate \'string (make-string 100000 :initial-element #\\s) "ab|xyz")) (sl (bend.fwd::make-bstr-slice big 100000 100006)))',
      "  (let ((r (bend.fwd::$upto sl)))",
      "    (assert (not (holds r big)))",
      '    (assert (string= (bend.fwd::bstr->string r) "abxyz"))))',
      '(let* ((big (concatenate \'string "ab|" (make-string 1000 :initial-element #\\q))) (r (bend.fwd::$upto big)))',
      "  (assert (holds r big))",
      '  (assert (string= (bend.fwd::bstr->string r) (concatenate \'string "ab" (make-string 1000 :initial-element #\\q)))))',
      '(let* ((big (concatenate \'string "|" (make-string 1000 :initial-element #\\q))) (r (bend.fwd::$upto big)))',
      "  (assert (and (bend.fwd::bstr-slice-p r) (eq (bend.fwd::bstr-slice-str r) big) (= (bend.fwd::bstr-slice-pos r) 1))))",
      // 1,000,000 characters under SBCL's default control stack: a frame each overflowed it
      "(let* ((n 1000000) (s (make-string n)))",
      "  (dotimes (i n) (let ((k (mod i 1000))) (setf (char s i) (if (= k 0) (code-char 0) (code-char (+ 97 (mod k 26)))))))",
      "  (let ((r (bend.fwd:clean s)))",
      "    (assert (string= r (substitute #\\? (code-char 0) s)))))",
      '(write-line "FWD_OK")',
    ].join("\n");
    // SBCL's default control stack: no --control-stack-size
    const r = await runCmd([SBCL, "--noinform", "--non-interactive", "--load", emitted.fwd.faslPath, "--eval", `(progn ${script})`, "--quit"]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("FWD_OK");
  });

  test("frames: a frame on the heap holds the values its hole reads, not a closure; a pair result goes through as two values", async () => {
    const lispSrc = fs.readFileSync(emitted.frames.lispPath, "utf8");
    const defOf = flatBody;
    // $cons_c's hole calls $c: a function's name, not the pass's variable
    // a cons in front of the call is a cell loop (cells.bend): inc, zeros and sub put their values through put to keep frames
    for (const f of ["$inc", "$zeros", "$two", "$sub", "$total$mv", "$chain$mv", "$cons_c"]) {
      const d = defOf(lispSrc, f);
      expect(d, f).toContain("(frame-loop ");
      expect(d, f).not.toContain("cl:lambda");
      expect(d, f).not.toContain("bunwind");
      expect(d.split(`(${f} `).length, `${f} calls itself`).toBe(1);
    }
    // a declaration of a parameter the body does not read names the slot the defun has now
    // spare's cons is a cell loop
    expect(defOf(lispSrc, "$spare")).toContain("(collect-loop (");
    expect(defOf(lispSrc, "$spare")).toContain("(declare (ignorable _u_0))");
    // one site, one value: one cons a frame
    expect(defOf(lispSrc, "$inc").match(/\(save /g)?.length).toBe(1);
    expect(defOf(lispSrc, "$zeros")).toContain("(save ())");
    // two sites: each frame has its site's number on top
    expect(defOf(lispSrc, "$two").match(/\(resume /g)).toHaveLength(2);
    expect(defOf(lispSrc, "$two")).toContain("(save 1 (_y_0 _k_0 _x_0))");
    // The unwinder returns two values; only the whole-result def constructs a pair.
    const total = defOf(lispSrc, "$total$mv");
    expect(total).toContain("(frame-loop (_xs_0 _n_0) ($ra $rb)");
    expect(total).toContain("(yield nil _n_0)");
    expect(total).not.toMatch(/make-tuple|tuple-fst|tuple-snd/);
    expect(defOf(lispSrc, "$total").match(/make-tuple/g)?.length).toBe(1);
    expect(defOf(lispSrc, "$total")).toMatch(/\(multiple-value-bind \(_t_1 _t_2\) \(\$total\$mv .*\(\$total_con\$s1 _x_0 _t_1 _t_2\)/);
    expect(defOf(lispSrc, "$total_con$s1").match(/make-tuple/g)?.length).toBe(1);
    // $chain's hole hands the pair on to a def that takes its parts: the rounds run in the twin that gives two values
    expect(defOf(lispSrc, "$chain")).toContain("(multiple-value-bind (_t_0 _t_1) ($chain$mv _p_0) ($step$s0 _t_0 _t_1))");
    // the hole reads the two results under their types: the loop's variables start as nil
    expect(defOf(lispSrc, "$chain$mv").replace(/\s+/g, " ")).toContain("(yield-values (cl:let (($ra (the function $ra)) ($rb (the bend-u32 $rb))) ($step$s0$mv $ra $rb)))");
    expect(defOf(lispSrc, "$chain$mv")).toContain("(frame-loop (_n_0) ($ra $rb)");
  });

  test("frames: a one-field record still uses a values-mode result list", async () => {
    const dir = path.join(tmpDir, "one_field_frame");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "one_field_frame.bend");
    fs.writeFileSync(
      file,
      `import Base

type Box is Data:
  Box{val: U32}

def step(+x: U32, r: Box) -> Box:
  Box{+v} = r
  Box{(x + v : U32)}

def chain(xs: List<&2, U32>) -> Box:
  match xs:
    case []:
      Box{0}
    case x <> t:
      step(x, chain(t))

def unbox(r: Box) -> U32:
  Box{v} = r
  v

def answer(xs: List<&2, U32>) -> U32:
  unbox(chain(xs))
`,
    );
    const res = await emitCl(file, dir);
    const chain = defBody(fs.readFileSync(res.lispPath, "utf8"), "$chain$mv");
    expect(chain).toContain("(frame-loop (_xs_0) ($ra)");
    expect(chain).toContain("(yield 0)");
    expect(chain).toContain("(yield-values ");
    const run = await sbclEvalForms([`(load (compile-file ${JSON.stringify(res.lispPath)} :verbose nil :print nil))`, "(assert (= 9 (bend.one_field_frame:answer '(2 3 4))))"]);
    expect(run.code, run.err + "\n" + run.out).toBe(0);
  });

  test("frames: a recursive argument under a multiple-value binding still becomes a loop, here one with cells", () => {
    const src = fs.readFileSync(emitted.frames.lispPath, "utf8");
    const twin = defBody(src, "$fltf_go$s1");
    expect(twin).toContain("(collect-loop (_n_0 _p_f_0 _p_s_0)");
    expect(twin).toContain("(collect _p_f_0)");
    expect(twin).not.toContain("(frame-loop ");
    expect(twin).not.toContain("($fltf_go$s1 ");
  });

  test("frames: checked Nat arithmetic around a self-call becomes a heap frame", async () => {
    const r = await runCmd(["bun", path.join(ROOT, "src/emit-cl.ts"), path.join(FIXTURES, "frames.bend"), path.join(tmpDir, "report-frames"), "--report", "frames"]);
    expect(r.code, r.err).toBe(0);
    const src = fs.readFileSync(emitted.frames.lispPath, "utf8");
    for (const name of ["half", "half_call", "dbl"]) {
      const f = `$${name}`;
      const d = defBody(src, f);
      expect(d, f).toContain("(frame-loop ");
      expect(d, f).toContain("(save ())");
      expect(d, f).not.toContain(`(${f} `);
      expect(r.out.split("\n")).toContain(`frames ${name} [${f}]: applied, calls of itself: 1 on the heap, 0 on the stack`);
    }
  });

  test("frames: half of 2,000,000 runs on SBCL's default control stack", async () => {
    const r = await runCmd([SBCL, "--noinform", "--non-interactive", "--load", emitted.frames.faslPath, "--eval", "(assert (= (bend.frames:half 2000000) 1000000))", "--quit"]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
  });

  test("frames: results are right, frames are applied newest first, 1,000,000 of them run in SBCL's default control stack", async () => {
    const script = [
      "(defun u32 (x) (logand x #xffffffff))",
      "(defun ref-inc (xs) (mapcar (lambda (x) (u32 (1+ x))) xs))",
      "(defun ref-sub (xs k) (loop for x in xs for i from k collect (u32 (- x (u32 i)))))",
      "(defun ref-two (xs k) (let ((out nil)) (loop while xs do (let ((x (pop xs))) (if (null xs) (push (u32 (- x k)) out) (let ((y (pop xs))) (push (u32 (- y k)) out) (push (u32 (* x 2)) out) (setq k (u32 (1+ k))))))) (nreverse out)))",
      "(defun ref-total-list (xs) (mapcar (lambda (x) (u32 (* x 3))) xs))",
      "(defun ref-total-count (xs) (u32 (+ (reduce #'+ xs) (length xs))))",
      "(defun check (xs)",
      '  (assert (equal (bend.frames:inc xs) (ref-inc xs)) () "inc ~a" xs)',
      '  (assert (equal (bend.frames:zeros xs) (make-list (length xs) :initial-element 0)) () "zeros ~a" xs)',
      "  (dolist (k '(0 3 4294967295))",
      '    (assert (equal (bend.frames:sub xs k) (ref-sub xs k)) () "sub ~a ~a" xs k)',
      '    (assert (equal (bend.frames:two xs k) (ref-two xs k)) () "two ~a ~a" xs k))',
      '  (assert (equal (bend.frames:total_list xs) (ref-total-list xs)) () "total_list ~a" xs)',
      '  (assert (= (bend.frames:total_count xs) (ref-total-count xs)) () "total_count ~a" xs))',
      // the newest frame first: the first element's frame is applied last
      "(assert (equal (bend.frames:inc '(1 2 3)) '(2 3 4)) () \"inc (1 2 3)\")",
      "(dolist (xs '(() (7) (1 2) (5 1 9) (10 0 4294967295 3) (1 2 3 4 5 6 7 8 9 10 11))) (check xs))",
      "(assert (= (bend.frames:held 1) 3))",
      "(assert (= (bend.frames:held 4) 7))",
      "(assert (= (bend.frames:chose 1000000) 1000000))",
      "(assert (= (bend.frames:mixf 1000) 29348871))",
      "(assert (= (bend.frames:mixf 1000000) 898168027))",
      "(assert (= (bend.frames:emitf 1000) 2487236014))",
      "(assert (= (bend.frames:emitf 2000000) 2092433838))",
      "(assert (= (bend.frames:fltf 1000) 913775744))",
      "(assert (= (bend.frames:fltf 1000000) 169481216))",
      // 1,000,000 elements: a frame of the control stack each overflowed it
      "(let ((xs (loop for i below 1000000 collect (u32 (* i 2654435761)))))",
      "  (check xs)",
      // a frame of total is one cons for the value its hole reads, and the result one cons an element:
      // 32 bytes; a tuple made each frame was 32 more, a closure 48
      "  (bend.frames:total_list xs)",
      "  (let ((b (sb-ext:get-bytes-consed)))",
      "    (bend.frames:total_list xs)",
      "    (let ((d (- (sb-ext:get-bytes-consed) b)))",
      '      (assert (< d 40000000) () "total_list of 1000000 conses ~a bytes" d))))',
      // a closure made in a frame of chain reads that frame's pair, not one made after it
      "(assert (equal (mapcar #'bend.frames:answer '(0 1 2 3 4)) '(10 10 11 12 13)) () \"answer ~a\" (mapcar #'bend.frames:answer '(0 1 2 3 4)))",
      "(assert (equal (bend.frames:cons_c '(1 2 3)) '(1 2 3)) () \"cons_c\")",
      '(write-line "FRAMES_OK")',
    ].join("\n");
    // SBCL's default control stack: no --control-stack-size
    const r = await runCmd([SBCL, "--noinform", "--non-interactive", "--load", emitted.frames.faslPath, "--eval", `(progn ${script})`, "--quit"]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("FRAMES_OK");
  }, 60_000);

  test("cells: a cons in front of a call of itself is a loop that links its cells forward, with no frame; 1,000,000 cells run in SBCL's default control stack", async () => {
    const src = fs.readFileSync(emitted.cells.lispPath, "utf8");
    for (const f of ["$scale", "$add", "$take", "$bump", "$nonzero", "$pows"]) {
      const d = defBody(src, f);
      expect(d, f).toContain("(collect-loop (");
      expect(d, f).toContain("(collect ");
      expect(d, f).not.toContain("(frame-loop ");
      expect(d.split(`(${f} `).length, `${f} calls itself`).toBe(1);
    }
    // two sites with a cell each
    expect(defText(src, "$bump").match(/\(collect /g)?.length).toBe(2);
    // a list given back at the end is the last cell's tail
    expect(defText(src, "$add")).toContain("(done _b_0)");
    // the cell's value is computed in the round, before the next round's arguments: written first, computed first
    const pows = defText(src, "$pows").replace(/\s+/g, " ");
    expect(pows).toContain("(cl:progn (collect ($pow2 _x_0)) (again _t_0))");
    const script = [
      "(defun u32 (x) (logand x #xffffffff))",
      '(assert (equal (bend.cells:main) \'(25 31 25 12)) () "main ~a" (bend.cells:main))',
      "(assert (equal (bend.cells:add '(1 2) '(10 20 30 40)) '(11 22 30 40)))",
      "(assert (equal (bend.cells:add '(1 2 3) '(10)) '(11 2 3)))",
      "(assert (equal (bend.cells:add nil '(5)) '(5)))",
      "(assert (equal (bend.cells:take 0 '(1 2)) nil))",
      "(assert (equal (bend.cells:pows '(0 1 10)) '(1 2 1024)))",
      // the cap: 2^60 is past the largest Nat
      "(assert (handler-case (progn (bend.cells:pows '(3 60)) nil) (error () t)))",
      // 1,000,000 elements: a frame of the control stack each overflowed it
      "(let ((xs (loop for i below 1000000 collect (u32 (* i 2654435761)))))",
      "  (assert (equal (bend.cells:scale 3 xs) (mapcar (lambda (x) (u32 (* x 3))) xs)))",
      "  (assert (equal (bend.cells:add xs xs) (mapcar (lambda (x) (u32 (* x 2))) xs)))",
      "  (assert (equal (bend.cells:take 999999 xs) (butlast xs)))",
      "  (assert (equal (bend.cells:bump xs) (mapcar (lambda (x) (if (= x 0) 100 (u32 (1+ (* x 3))))) xs)))",
      "  (assert (equal (bend.cells:nonzero xs) (remove 0 xs)))",
      "  (assert (equal (bend.cells:pows (mapcar (lambda (x) (mod x 40)) xs)) (mapcar (lambda (x) (expt 2 (mod x 40))) xs))))",
      '(write-line "CELLS_OK")',
    ].join("\n");
    // SBCL's default control stack: no --control-stack-size
    const r = await runCmd([SBCL, "--noinform", "--non-interactive", "--load", emitted.cells.faslPath, "--eval", `(progn ${script})`, "--quit"]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("CELLS_OK");
  }, 60_000);

  test("cells: a def whose result type depends on an argument, List on one arm and no List on the other, is no cell loop; the file compiles clean and main is bend's", async () => {
    const { lispPath } = emitted.cells_dep;
    const src = fs.readFileSync(lispPath, "utf8");
    // bad_cur is taken as a cursor: its twin holds the loop
    expect(hasDef(src, "$bad_cur$cur1")).toBe(true);
    for (const f of ["$bad", "$bad_poly", "$bad_cur", "$bad_cur$cur1"]) {
      const d = defText(src, f);
      expect(d, f).not.toContain("(collect-loop ");
    }
    // a cell loop declares its head a list: here a U32 or an argument's value
    const fasl = path.join(tmpDir, "cells_dep_own.fasl");
    const compile = [
      "(let ((w-count 0))",
      "  (handler-bind ((sb-ext:compiler-note #'muffle-warning)",
      "                 (warning (lambda (c) (declare (ignore c)) (incf w-count))))",
      `    (multiple-value-bind (o w f) (compile-file ${JSON.stringify(lispPath)} :output-file ${JSON.stringify(fasl)} :verbose nil :print nil)`,
      "      (declare (ignore o))",
      '      (format t "~%WARNINGS=~D W=~A F=~A~%" w-count w f))))',
    ].join("\n");
    const c = await sbclEval(compile);
    expect(c.code, c.err + "\n" + c.out).toBe(0);
    expect(c.out).toContain("WARNINGS=0 W=NIL F=NIL");
    const bend = findBend() ?? "bend";
    const b = await runCmd([bend, path.join(FIXTURES, "cells_dep.bend")]);
    expect(b.code, b.err + "\n" + b.out).toBe(0);
    expect(b.out.trim()).toBe("5718072");
    const r = await runCmd([SBCL, "--noinform", "--non-interactive", "--load", fasl, "--eval", '(format t "~D~%" (bend.cells_dep:main))', "--quit"]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out.trim()).toBe(b.out.trim());
  }, 60_000);

  test("rebuild: a record made from its own fields, in order, is the record; any other record is made", async () => {
    const src = fs.readFileSync(emitted.rebuild.lispPath, "utf8");
    // a Data record rebuilt as it was: o, and only the other arm makes one
    expect(defText(src, "$p_keep")).toContain("(if (= _x_0 _b_0) _o_0 (make-p (logand");
    // fields in another order, a field changed, fields of two records: made
    expect(defText(src, "$p_swap")).toContain("(make-p _b_0 _a_0)");
    expect(defText(src, "$p_inc")).toContain("(make-p _a_0 (logand #xffffffff (+ _b_0 1)))");
    expect(defText(src, "$p_mix")).toContain("(make-p _a_0 _d_0)");
    // SA's fields made into an SB: made; SB's made into an SB: the record
    expect(defText(src, "$s_flip")).toContain("(make-sb _x_0 _y_0)");
    const [choice] = requireDef(src, "$s_flip").body;
    expect(Array.isArray(choice) && [choice[0], choice[1], choice[3]]).toEqual(["if", ["sa-p", "_s_0"], "_s_0"]);
    // a record in a record, both made again as they were: the outer one; the other arm makes both
    const box = defText(src, "$box_keep");
    expect(box).toContain("(if (= _k_0 _n_0) _o_0 (make-box (make-p _b_0 _a_0) _n_0))");
    expect(requireDef(src, "$box_same").params).toEqual(["_o_0"]);
    expect(defBody(src, "$box_same")).toBe("_o_0");
    // a Type-kinded record made twice on a path: two records, one of which r.inc fills in
    expect(defText(src, "$rebuild_type_r_twice").match(/\(make-r _n_0 _w_0\)/g)?.length).toBe(2);
    expect(defText(src, "$rebuild_type_r_inc")).toContain("(setf (r-n _o_0)");
    // a Type-kinded record rebuilt in one arm: o; the reuse pass fills in o in the other
    const step = defText(src, "$rebuild_type_r_step");
    expect(step).toMatch(/\(if\s+_c_0\s+_o_0\s+\(let\s/);
    expect(step).toContain("(setf (r-n _o_0) $u0 (r-w _o_0) $u1)");
    expect(step).not.toContain("make-r");
    // a frame holds the record, one value, and no record is made when it is unwound
    const bt = defText(src, "$rebuild_type_bt$mv");
    expect(bt.match(/\(save /g)?.length).toBe(1);
    expect(bt).toContain("(save (_t_0))");
    expect(bt).not.toContain("make-b");
    expect(bt).not.toContain("(b-xs ");

    const script = [
      "(defun u32 (x) (logand x #xffffffff))",
      "(defun ref-keep (a b k) (if (= (u32 (+ a k)) b) (u32 (+ a (* b 1000))) (u32 (+ (u32 (+ a k)) (* b 1000)))))",
      "(defun ref-rrun (k a)",
      "  (let ((n a) (w 1) (b a))",
      "    (dotimes (i k)",
      "      (setf n (u32 (+ n b)))",
      "      (unless (oddp b) (setf w (u32 (+ w n)) n (u32 (1+ n))))",
      "      (setf b (u32 (1+ b))))",
      "    (u32 (+ n (* w 7)))))",
      "(dolist (c '((0 0 0) (1 2 1) (1 5 1) (7 7 0) (4294967295 0 1) (3 9 2)))",
      "  (destructuring-bind (a b k) c",
      '    (assert (= (bend.rebuild:keep a b k) (ref-keep a b k)) () "keep ~a" c)',
      '    (assert (= (bend.rebuild:swap a b) (u32 (+ b (* a 1000)))) () "swap ~a" c)',
      '    (assert (= (bend.rebuild:inc a b) (u32 (+ a (* (1+ b) 1000)))) () "inc ~a" c)',
      '    (assert (= (bend.rebuild:mix a b k a) (u32 (+ a (* a 1000)))) () "mix ~a" c)',
      '    (assert (= (bend.rebuild:rtwice a) (u32 (+ (* 8 a) 1 (* 8000 a)))) () "rtwice ~a" c)',
      '    (assert (= (bend.rebuild:boxed a b k k) (u32 (+ a (* b 1000) (* k 1000000)))) () "boxed kept ~a" c)',
      '    (assert (= (bend.rebuild:boxed a b k (u32 (1+ k))) (u32 (+ b (* a 1000) (* k 1000000)))) () "boxed swapped ~a" c)',
      "    (dolist (sa '(t nil))",
      '      (assert (= (bend.rebuild:flip sa a b) (u32 (+ a (* b 10) 200000))) () "flip ~a ~a" sa c))))',
      "(dolist (k '(0 1 2 3 10 101))",
      "  (dolist (a '(0 1 4 4294967295))",
      '    (assert (= (bend.rebuild:rrun k a) (ref-rrun k a)) () "rrun ~a ~a: ~a /= ~a" k a (bend.rebuild:rrun k a) (ref-rrun k a))))',
      "(dolist (xs (list nil '(5) '(1 2 3) '(4294967295 0 7) (loop for i below 100000 collect (u32 (* i 2654435761)))))",
      '  (assert (equal (bend.rebuild:bt_list xs) (loop for x in xs collect x collect (u32 (+ x x 1)))) () "bt_list ~a" (length xs))',
      '  (assert (= (bend.rebuild:bt_count xs) (u32 (reduce #\'+ xs))) () "bt_count ~a" (length xs)))',
      '(write-line "REBUILD_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.rebuild.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("REBUILD_OK");
  }, 60_000);

  test("pipe: a | in a string or a character leaves a def to every pass; a | or \\ in a symbol or a #| comment keeps it as it is", async () => {
    // pipe.bend: each def holds "|" in a string literal, and each pass rewrites one of them
    const dir = path.join(tmpDir, "pipe-reports");
    fs.mkdirSync(dir, { recursive: true });
    const res = await emitCl(path.join(FIXTURES, "pipe.bend"), dir, undefined, { report: ["build", "fwd", "rebuild"] });
    expect(res.report.filter((l) => l.includes(": applied"))).toEqual([
      "build fence.go [$fence_go]: applied, parameter acc: the characters go into a buffer",
      "fwd bars [$bars]: applied, the pieces in front of its call of itself are written forward into a buffer, in a loop",
      "rebuild q.keep [$q_keep]: applied, the Q made from a, b is o itself",
    ]);
    expect(C.REUSE_REPORT).toEqual(["$r_bump _o_0"]);
    const src = fs.readFileSync(res.lispPath, "utf8");
    for (const f of ["$bars", "$fence_go", "$q_keep", "$cut_go$mv", "$cut_of$s0", "$r_bump"]) expect(defText(src, f), f).toContain('"|"');
    expect(defText(src, "$bars")).toContain("(buffer-loop (");
    expect(defText(src, "$fence_go")).toContain("(bsb-con ");
    expect(defText(src, "$q_keep")).toContain(" _o_0 (make-q ");
    expect(defText(src, "$r_bump")).not.toContain("make-r");
    expect(flatBody(src, "$cut")).toContain("(multiple-value-bind (_t_0 _t_1) ($cut_go$mv _n_0 0 _s_0) ($cut_of$s0 _t_0 _t_1))");
    expect(defText(src, "$cut_go$mv")).not.toContain("make-tuple");
    expect([...C.PAIRS_REPORT].sort()).toEqual(["$cut_go$mv", "$cut_of$s0", "$q_keep$s0$mv", "$q_out$s0"]);
    // bend's answers (bend run on the same calls)
    const cases: [string, string][] = [
      ['(bend.pipe:bars (list "a" "bc"))', '"a|bc||"'],
      ["(bend.pipe:bars nil)", '"|"'],
      ["(bend.pipe:fence 0)", '"|"'],
      ["(bend.pipe:fence 3)", '"|xxx"'],
      ["(bend.pipe:fence 40)", JSON.stringify("|" + "x".repeat(40))],
      ['(bend.pipe:keep 1 2 "|")', "2001"],
      ['(bend.pipe:keep 1 2 "x")', "1002"],
      ['(bend.pipe:cut 0 "a")', '"a|"'],
      ['(bend.pipe:cut 3 "a")', '"a||"'],
      ["(bend.pipe:rrun 0)", '""'],
      ["(bend.pipe:rrun 5)", '"|||||"'],
    ];
    const script = [...cases.map(([call, want]) => `(let ((r ${call})) (assert (equal r ${want}) () "~a: ~s" '${call} r))`), '(write-line "PIPE_OK")'].join("\n");
    const r = await sbclEval(`(progn ${script})`, [emitted.pipe.faslPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("PIPE_OK");

    // the reader the passes share reads a | in a string or a character as Lisp does
    const def = (x: string) => `(defun $f (v w)\n  (cons ${x} v))\n`;
    for (const x of ['"|"', '"a (b|"', '"\\"|"', "#\\|", "#\\\\"]) {
      expect(sx_unreadable(def(x)), x).toBe(false);
      expect(sx_parse(def(x)), x).toEqual([["defun", "$f", ["v", "w"], ["cons", x, "v"]]]);
    }
    // a | or \ in a symbol, and a #| comment, it does not: a pass leaves the def as it is
    for (const x of ["'|a (b|", "'a\\ b", "'a|b|", "#|(make-x a b)|# w"]) expect(sx_unreadable(def(x)), x).toBe(true);
  });

  test("arena: an eligible public function runs in an arena and hands back the same result on the heap", async () => {
    const lispSrc = fs.readFileSync(emitted.arena.lispPath, "utf8");
    const wrapped = (name: string) => {
      if (!hasDef(lispSrc, name)) return false;
      const [entry] = readLisp(defBody(lispSrc, name));
      const body = entry?.form;
      const guard = Array.isArray(body) && body[0] === "let" ? body[2] : body;
      return Array.isArray(guard) && guard[0] === "if" && printForm(guard[1]) === "(arena-idle-p)";
    };
    // adder's returned function is eta-expanded into a second parameter
    for (const k of ["build", "names", "text", "drop-n", "keep", "initial", "second-ch", "bend-fill", "bump", "pair-up", "cube", "adder", "chain-sum"]) {
      expect(wrapped(k), `${k} runs in an arena`).toBe(true);
    }
    // a function parameter, a type parameter, an array of pointers updated in place, a function in a record,
    // a function in a type met before at another index
    for (const k of ["apply", "head-or", "put", "bend-step", "both"]) {
      expect(wrapped(k), `${k} stays on the heap`).toBe(false);
    }

    const fasl = emitted.arena.faslPath;
    const long = "L".repeat(70);
    const script = [
      "(assert (member :bend-arena *features*))",
      // every call below fails if a heap object points into its arena before the arena is emptied
      "(setf *arena-check* t)",
      "(defvar *g* nil)",
      '(assert (search "point into the arena" (handler-case (arena-call (lambda () (setf *g* (list 1 2)) 1)) (error (e) (princ-to-string e)))))',
      "(setf *g* nil)",
      "(assert (= (arena-reclaim) 1))",
      "(defun show (x) (let ((*print-length* nil) (*print-level* nil)) (prin1-to-string x)))",
      // a string inside a result may be a slice on the heap, where the arena hands back
      // a flat copy: both print as the characters they hold
      "(defmethod print-object ((s bstr-slice) out) (prin1 (bstr->string s) out))",
      '(defvar *tree* (let ((*use-arena* nil)) (build 3 "h")))',
      // names of 70 chars and more are ropes on the heap; its head is read without
      // flattening it, its tail first in an arena flattens it there, and the flat
      // string it keeps must be on the heap
      `(defvar *ropes* (let ((*use-arena* nil)) (build 2 "${long}")))`,
      "(assert (and (bstr-cat-p (fork-name *ropes*)) (null (bstr-cat-flat (fork-name *ropes*)))))",
      "(assert (= (initial *ropes*) 76))",
      "(assert (null (bstr-cat-flat (fork-name *ropes*))))",
      "(assert (= (second-ch *ropes*) 76))",
      "(assert (bstr-cat-flat (fork-name *ropes*)))",
      // arena-call inside an arena runs in it: a second arena would end with the heap current
      "(assert (equal (arena-call (lambda () (let ((x (list 1))) (arena-call (lambda () (list 0))) (list x)))) '((1))))",
      '(defvar *calls* (list (lambda () (build 5 "s")) (lambda () (names 4 "q")) (lambda () (text 6 "t"))',
      '  (lambda () (drop-n 3 "hello world")) (lambda () (keep *tree* 2 "abcdef")) (lambda () (initial *tree*))',
      "  (lambda () (initial *ropes*)) (lambda () (dup 6))",
      "  (lambda () (bend-fill 16 10)) (lambda () (pair-up 5)) (lambda () (cube 1000))))",
      "(dolist (c *calls*)",
      "  (let ((h (let ((*use-arena* nil)) (show (funcall c)))) (a (show (funcall c))))",
      '    (assert (string= h a) () "heap ~a, arena ~a" h a)))',
      // the result is on the heap: kept after the arena is reused, heap parts kept as they are
      '(let ((r (build 4 "k")) (ref (let ((*use-arena* nil)) (show (build 4 "k")))))',
      '  (dotimes (i 3) (text 6 "x"))',
      "  (sb-ext:gc :full t)",
      "  (assert (string= (show r) ref)))",
      '(assert (eq (tuple-fst (keep *tree* 2 "abcdef")) *tree*))',
      // a value used twice comes out as one copy, not one per reference
      "(let ((r (dup 60)))",
      "  (assert (eq (fork-left r) (fork-right r)))",
      "  (assert (eq (fork-left (fork-left r)) (fork-right (fork-left r)))))",
      "(let ((a (let ((*use-arena* nil)) (bend-fill 8 4))))",
      "  (assert (eq (bump a 2) a))",
      "  (assert (= (aref a 2) 9)))",
      // a public function called inside an arena runs in that arena
      '(assert (string= (arena-call (lambda () (text 3 "z"))) "zll!zl!zlr!z!zrl!zr!zrr!"))',
      "(assert (= (length **arena-pool**) 1))",
      // a call that signals sets its arena aside until the host reclaims it
      "(assert (eq :err (handler-case (cube (expt 2 20)) (error () :err))))",
      "(assert (eql (sb-vm:thread-current-arena) 0))",
      "(assert (and (null **arena-pool**) (= (length **arena-retired**) 1)))",
      "(assert (= (arena-reclaim) 1))",
      "(assert (null **arena-retired**))",
      '(assert (string= (text 2 "w") "wl!w!wr!"))',
      '(write-line "ARENA_OK")',
    ].join("\n");
    // read after in-package, so the script's names are the core's
    const r = await sbclEvalForms(["(in-package :bend.arena)", `(progn ${script})`], [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("ARENA_OK");
  });

  test("frames: saved Nat values are typed when popped from the frame", async () => {
    // The frame saves m and the two Nat fields of q for the hole, a call of put: a cons there would be a cell loop.
    const src = [
      "import Base",
      "",
      "type Box is Data:",
      "  Box{v: Nat, w: Nat}",
      "",
      "def use(c: Bool, x: Nat) -> Nat:",
      "  match c:",
      "    case True{}: x",
      "    case False{}: 0n",
      "",
      "def add_box(b: Box, r: Nat & Nat, v: Nat) -> Nat:",
      "  Box{x, y} = b",
      "  (q, s) = r",
      "  (x + y + q + s + v : Nat)",
      "",
      "def put(x: Nat, r: List<&2, Nat>) -> List<&2, Nat>:",
      "  x <> r",
      "",
      "def rec(n: Nat, +m: Nat, +c: Bool, +b: Box) -> List<&2, Nat>:",
      "  match n:",
      "    case 0n: []",
      "    case 1n+p:",
      "      q = Nat.divmod(m, 2n)",
      "      put(add_box(b, q, use(c, m)), rec(p, (m + 1n : Nat), c, b))",
      "",
      "def main() -> List<&2, Nat>:",
      "  rec(4n, 4n, True{}, Box{7n, 2n})",
      "",
    ].join("\n");
    const dir = path.join(tmpDir, "saved_value");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "saved_value.bend"), src);
    const res = await emitCl(path.join(dir, "saved_value.bend"), dir);
    const rec = defText(fs.readFileSync(res.lispPath, "utf8"), "$rec");
    expect(rec).not.toMatch(argumentThunks);
    expect(rec).toContain("(_m_0 bend-nat)");
    expect(rec).toContain("(_q_s_0 bend-nat)");
    expect(rec).toContain("(_q_f_0 bend-nat)");
    const r = await sbclEvalForms([`(load (compile-file ${JSON.stringify(res.lispPath)} :verbose nil :print nil))`, '(format t "SAVED=~a~%" (bend.saved_value:main))']);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("SAVED=(15 17 18 20)");
  });

  test("a def too large to inline into says notinline for a twin it calls", async () => {
    // next is over the caller limit with step put in; its end calls mk's reuse twin, an inline def
    const sum = Array.from({ length: 18 }, (_, i) => i + 1).reduce((e, k) => `(${e} + ${k} : U32)`, "v");
    const src = [
      "import Base",
      "",
      "type Payload is Type:",
      "  Wrap{val: U32}",
      "",
      "def mk(+v: U32) -> Payload:",
      "  Wrap{v}",
      "",
      "def bump(+v: U32) -> U32:",
      `  ${sum}`,
      "",
      "def step(+v: U32) -> U32:",
      "  bump(bump(bump(bump(v))))",
      "",
      "def next(p: Payload) -> Payload:",
      "  Wrap{+v} = p",
      "  v0 = v",
      ...Array.from({ length: 30 }, (_, i) => `  v${i + 1} = step(v${i})`),
      "  mk(v30)",
      "",
      "def out(p: Payload) -> U32:",
      "  Wrap{+v} = p",
      "  v",
      "",
      "def main() -> U32:",
      "  out(next(mk(41)))",
      "",
    ].join("\n");
    const dir = path.join(tmpDir, "notinline_twin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "notinline_twin.bend"), src);
    const res = await emitCl(path.join(dir, "notinline_twin.bend"), dir);
    const lispSrc = fs.readFileSync(res.lispPath, "utf8");
    const next = defBody(lispSrc, "$next");
    expect(requireDef(lispSrc, "$mk$r").inline).toBe(true);
    expect(next).toContain("(declare (notinline $step $mk$r))");
  });

  test("pairs: in a unit of over 3000 definitions, a single-call function is inlined only under an inlined caller of several calls", async () => {
    // peek.of is referenced once, from peek, which is inlined and called twice:
    // it is inlined too. leaf is referenced once, from node, itself referenced
    // once: both stay out of line, their twins inlined. 3000 padding
    // definitions make the unit huge
    const src = [
      "import Base",
      "",
      "def peek.of(k: U32, r: Array<U32> & U32) -> Array<U32> & U32:",
      "  (a, w) = r",
      "  (a, (w + k : U32))",
      "",
      "def peek(a: Array<U32>, +i: U32) -> Array<U32> & U32:",
      "  peek.of(i, Array.get(U32, a, i))",
      "",
      "def peek_sum.go(n: Nat, r: Array<U32> & U32, +i: U32, +acc: U32) -> U32:",
      "  match n:",
      "    case 0n:",
      "      (a, v) = r",
      "      (acc + v : U32)",
      "    case 1n+p:",
      "      (a, v) = r",
      "      peek_sum.go(p, peek(a, (i + 1 : U32)), (i + 1 : U32), (acc + v : U32))",
      "",
      "def leaf(k: U32, r: Array<U32> & U32) -> Array<U32> & U32:",
      "  (a, w) = r",
      "  (a, (w * k : U32))",
      "",
      "def node(a: Array<U32>, +i: U32) -> Array<U32> & U32:",
      "  leaf(i, Array.get(U32, a, i))",
      "",
      "def peek_sum.with(k: Nat, r: Array<U32> & U32) -> U32:",
      "  (b, x) = r",
      "  (peek_sum.go(k, peek(b, 0), 0, 0) + x : U32)",
      "",
      "def peek_sum(n: Nat, k: Nat) -> U32:",
      "  peek_sum.with(k, node(Array.new(U32, n, 1), 0))",
      ...Array.from({ length: 3000 }, (_, i) => `\ndef pad${i}(x: U32) -> U32:\n  (x + ${i} : U32)`),
      "",
    ].join("\n");
    const dir = path.join(tmpDir, "huge_unit");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "huge_unit.bend"), src);
    const res = await emitCl(path.join(dir, "huge_unit.bend"), dir);
    const lispSrc = fs.readFileSync(res.lispPath, "utf8");
    const inl = defs(lispSrc)
      .filter((d) => d.inline)
      .map((d) => d.name);
    const inline = inl.filter((n) => n.startsWith("$peek"));
    expect(hasDef(lispSrc, "$peek_of")).toBe(true);
    expect(inline).toContain("$peek_of");
    expect(inline).toContain("$peek$mv");
    expect(hasDef(lispSrc, "$leaf")).toBe(true);
    expect(inl).not.toContain("$leaf");
    expect(inl).not.toContain("$node");
    // leaf's twin is referred to once as well, from node's twin
    expect(inl.filter((n) => n.startsWith("$leaf") || n.startsWith("$node"))).toEqual([]);

    const r = await sbclEvalForms([
      "(setf *compile-verbose* nil)",
      `(load (compile-file ${JSON.stringify(res.lispPath)} :verbose nil))`,
      // the sum of 1 + i for i from 0 to 10
      "(assert (= (bend.huge_unit:peek-sum 8 10) 66))",
      '(write-line "HUGE_OK")',
    ]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("HUGE_OK");
  }, 60_000);

  test("pairs: a mutual loop's slots and names", async () => {
    const lispSrc = fs.readFileSync(emitted.pair_slots.lispPath, "utf8");
    // slot 1 holds a Nat in second.a's arm: first.a is never split there
    expect(lispSrc).not.toContain("$first_a$s1");
    // a loop of several defs keeps its parameters whole
    expect(defs(lispSrc).some((d) => /^\$(first|second)_[ab]\$s/.test(d.name))).toBe(false);
  });

  test("records: an `is Data` record with one constructor goes in values, as a pair does, and is passed on in values", async () => {
    const twins = (s: string): string[] =>
      defs(s)
        .map((d) => d.name)
        .filter((name) => /^\$[a-z0-9_]+\$\S+$/.test(name))
        .sort();
    const src = fs.readFileSync(emitted.records.lispPath, "utf8");
    // made by one def and read by the next: no struct; the leaves have the slots' names and types
    for (const f of ["$chain", "$pick"]) expect(flatBody(src, f), f).not.toContain("make-w");
    expect(defFtype(src, "$w_xor$s0_1$mv")).toBe("(function (bend-u32 bend-u32 bend-u32 bend-u32) (values bend-u32 bend-u32 &optional))");
    expect(requireDef(src, "$w_xor$s0_1$mv").params).toEqual(["_a_hi_0", "_a_lo_0", "_b_hi_0", "_b_lo_0"]);
    expect(flatBody(src, "$chain")).toContain("($w_fold$s0 _t_4 _t_5)");
    // one field: one value
    expect(flatBody(src, "$one")).toContain("(multiple-value-bind (_t_0) ($one_inc$s0$mv _a_0) (multiple-value-bind (_t_1) ($one_inc$s0$mv _t_0) ($one_get$s0 _t_1)))");
    // a record in a list, and one handed to the host: a struct, made by the twin that takes its arguments apart
    expect(flatBody(src, "$whole")).toContain("(cons ($w_swap$s0 _a_0 _b_0) ");
    expect(flatBody(src, "$host")).toContain("($w_add$s0_1 _a_0 _b_0 _b_0 1)");
    // a record passed on whole: each def on the way hands on the leaves, and none makes a struct
    expect(flatBody(src, "$via_mid$s0_1")).toContain("($via_last$s0_1 _b_hi_0 _b_lo_0 _a_hi_0 _a_lo_0)");
    const noStruct = ["$via", "$via_mid$s0_1", "$via_last$s0_1", "$climbs", "$climb$s1", "$fields", "$q_of$s0_1", "$q_set$s0r0xr1xr2xr3_1$mvr0xr1xr2xr3", "$q_round$s0r0xr1xr2xr3$mvr0xr1xr2xr3", "$acc", "$acc_go$s2$mvs"];
    for (const f of noStruct) expect(flatBody(src, f), f).not.toMatch(/\(make-[wq] /);
    // passed to itself from under an addition: the next round takes the leaves
    expect(flatBody(src, "$climb$s1")).toContain("(again _p_0 _a_hi_0 _a_lo_0)");
    // whole as a field of the record a def returns: its leaves are values of the result
    expect(flatBody(src, "$q_set$s0r0xr1xr2xr3_1$mvr0xr1xr2xr3")).toContain("(values _w_hi_0 _w_lo_0 _s_v1_hi_0 _s_v1_lo_0 _t_0 _t_1 _s_v3_hi_0 _s_v3_lo_0)");
    // carried by a loop, and in the pair a loop returns
    expect(flatBody(src, "$rounds")).toContain("($rounds_go$s1r0xr1xr2xr3$mvr0xr1xr2xr3 _n_0 _a_0 _b_0 _b_0 _a_0 1 _a_0 _b_0 2)");
    expect(flatBody(src, "$acc_go$s2$mvs")).toContain("(done (values _i_0 _h_hi_0 _h_lo_0))");
    // passed on to a def that keeps it whole: a struct
    expect(twins(src).filter((n) => /^\$kept/.test(n))).toEqual([]);
    // a loop that sets one record parameter to the other carries the leaves of both
    expect(flatBody(src, "$spins")).toContain("($spin$s1_2 _n_0 _a_0 5 7 _a_0)");
    expect(flatBody(src, "$spin$s1_2")).toContain("(tail-loop (_n_0 _a_hi_0 _a_lo_0 _b_hi_0 _b_lo_0)");
    expect(flatBody(src, "$spin$s1_2")).toContain("(again _p_0 _b_hi_0 _b_lo_0 _t_4 _t_5)");
    expect(flatBody(src, "$kept_mid")).toContain("($kept_last _a_0 nil)");

    const big = 4000000000;
    const calls = [
      "(chain 1 2 3)",
      `(chain ${big} ${big} 9)`,
      "(pick t 5 6)",
      `(pick nil ${big} ${big})`,
      "(rounds 0 1 2)",
      `(rounds 5 7 ${big})`,
      "(acc 0 9)",
      `(acc 6 ${big})`,
      "(one 41)",
      "(whole 3 4)",
      "(via 1 2)",
      `(via ${big} 7)`,
      "(climbs 0 3)",
      `(climbs 4 ${big})`,
      "(spins 0 3)",
      `(spins 5 ${big})`,
      "(fields 5 6)",
      `(fields ${big} ${big})`,
      "(kept 3 4)",
      "(mixed 3 5)",
      "(mixed 4 5)",
      "(w-hi (host 3 4))",
      `(w-lo (host ${big} ${big}))`,
    ].map((c) => c.replace(/\((?=[a-z])/g, "(bend.records:"));
    const run = async (lispPath: string): Promise<string> => {
      const forms = calls.map((c) => `(format t "~&~a => ~a~%" ${JSON.stringify(c)} (handler-case ${c} (error (e) (type-of e))))`);
      const r = await sbclEvalForms(["(setf *compile-verbose* nil)", `(load (compile-file ${JSON.stringify(lispPath)} :verbose nil))`, ...forms]);
      expect(r.code, r.err + "\n" + r.out).toBe(0);
      return r.out
        .split("\n")
        .filter((l) => l.includes(" => "))
        .join("\n");
    };
    // test.sh compares every def of the fixture with Bend; these calls show the twins run
    const on = await run(emitted.records.lispPath);
    expect(on.split("\n").length).toBe(calls.length);
    expect(on).toContain("(bend.records:chain 1 2 3) => 20");
    expect(on).not.toContain("ERROR");
  });

  test("lits: a match on U32 literals tests each literal once, with no masked test, and holds the default arm once; the literals 0 to n-1 with constant arms are a read of a constant vector", async () => {
    const src = fs.readFileSync(emitted.lits.lispPath, "utf8");
    // the literals a def's cond tests on v, in the order Bend's bit tree gives them
    const lits = (s: string, f: string, v: string): number[] => [...defText(s, f).matchAll(/\(\(= (_[a-z]_0) (\d+)\)/g)].filter((m) => m[1] === v).map((m) => Number(m[2]));
    const defaults = (f: string): number =>
      requireDef(src, f)
        .body.flatMap(lists)
        .filter((form) => form[0] === "cond")
        .flatMap((form) => form.slice(1))
        .filter((clause) => Array.isArray(clause) && clause[0] === "t").length;
    expect(lits(src, "$lit_far", "_i_0")).toEqual([3, 1000, 4000000000]);
    expect(lits(src, "$lit_self", "_i_0")).toEqual([0, 5]);
    expect(lits(src, "$lit_arms", "_i_0")).toEqual([0, 2, 1]);
    expect(lits(src, "$lit_arms", "_j_0")).toEqual([0, 9]);
    // an arm that is no constant, and literals fewer than half of 0 to n-1: a cond
    expect(lits(src, "$lit_calc", "_i_0")).toEqual([0, 4, 2, 6, 1, 5, 3, 7]);
    expect(lits(src, "$lit_thin", "_i_0")).toEqual([0, 12, 6, 18, 3, 15, 9, 21]);
    for (const [f, n] of [
      ["$lit_far", 1],
      ["$lit_self", 1],
      ["$lit_arms", 2],
      ["$lit_calc", 1],
      ["$lit_thin", 1],
    ] as const) {
      expect(defaults(f), f).toBe(n);
      expect(defText(src, f), f).not.toMatch(/\(= \(logand |\(aref /);
    }

    // a vector: its length, the width of its elements, its values, and the arm of a word past it
    const table = (f: string): { n: number; width: number; vals: number[]; rest: string } => {
      const m = flatBody(src, f).match(/^ *\(if \(< _i_0 (\d+)\) \(aref (\*\*lits-[0-9a-f]{16}\*\*) _i_0\) (.+)\)$/m);
      if (!m) throw new Error(`${f} reads no vector`);
      const g = src.match(new RegExp(`^\\(sb-ext:defglobal ${m[2].replace(/\*/g, "\\*")}\\n  \\(make-array (\\d+) :element-type '\\(unsigned-byte (\\d+)\\) :initial-contents\\n    '\\(([\\d\\s]+)\\)\\)\\)$`, "m"));
      if (!g) throw new Error(`no global ${m[2]}`);
      expect(src).toContain(`(declaim (type (simple-array (unsigned-byte ${g[2]}) (${g[1]})) ${m[2]}))`);
      expect(g[1]).toBe(m[1]);
      return { n: Number(m[1]), width: Number(g[2]), vals: g[3].trim().split(/\s+/).map(Number), rest: m[3] };
    };
    expect(table("$lit_tab")).toEqual({ n: 8, width: 8, vals: [11, 22, 33, 44, 55, 66, 77, 88], rest: "99" });
    // a literal that is missing reads the default arm
    expect(table("$lit_gap")).toEqual({ n: 10, width: 32, vals: [1000, 2000, 3000, 7, 5000, 6000, 7, 8000, 9000, 70000], rest: "7" });
    // none missing: the default arm may be any form
    expect(table("$lit_full")).toEqual({ n: 8, width: 16, vals: [300, 301, 302, 303, 304, 305, 306, 307], rest: "(logand #xffffffff (* _i_0 3))" });
    expect(src.match(/^\(sb-ext:defglobal \*\*lits-/gm)?.length).toBe(3);

    // the words a masked test took share low bits with a literal and reach the default arm; so does a word past a vector
    const big = 4000000000;
    const want: [string, number][] = [
      ...[11, 22, 33, 44, 55, 66, 77, 88].map((r, i): [string, number] => [`(lit-tab ${i})`, r]),
      ["(lit-tab 8)", 99],
      ["(lit-tab 259)", 99],
      ["(lit-tab 4294967288)", 99],
      ["(lit-tab 4294967295)", 99],
      ["(lit-far 3)", 1],
      ["(lit-far 1000)", 2],
      [`(lit-far ${big})`, 3],
      ["(lit-far 0)", 0],
      ["(lit-far 1)", 0],
      ["(lit-far 2)", 0],
      ["(lit-far 1001)", 0],
      ["(lit-far 2024)", 0],
      [`(lit-far ${big - 2 ** 31})`, 0],
      [`(lit-far ${1000 + 2 ** 31})`, 0],
      ["(lit-self 0)", 100],
      ["(lit-self 5)", 500],
      ["(lit-self 4)", 5],
      ["(lit-self 8)", 9],
      ["(lit-self 13)", 14],
      ["(lit-self 4294967295)", 0],
      ["(lit-arms 0 6)", 6],
      [`(lit-arms 1 ${big})`, 3705032704],
      ["(lit-arms 2 0)", 7],
      ["(lit-arms 2 9)", 8],
      ["(lit-arms 2 25)", 30],
      ["(lit-arms 2 16)", 21],
      ["(lit-arms 3 1)", 4],
      ["(lit-arms 6 9)", 12],
      ["(lit-arms 4294967294 0)", 3],
      ["(lit-gap 0)", 1000],
      ["(lit-gap 3)", 7],
      ["(lit-gap 6)", 7],
      ["(lit-gap 9)", 70000],
      ["(lit-gap 10)", 7],
      ["(lit-gap 16)", 7],
      ["(lit-gap 4294967295)", 7],
      ["(lit-full 0)", 300],
      ["(lit-full 7)", 307],
      ["(lit-full 8)", 24],
      ["(lit-full 4294967295)", 4294967293],
      ["(lit-calc 4 77)", 77],
      ["(lit-calc 3 77)", 13],
      ["(lit-calc 8 1)", 0],
      ["(lit-calc 12 5)", 0],
      ["(lit-thin 0)", 40],
      ["(lit-thin 21)", 47],
      ["(lit-thin 3)", 41],
      ["(lit-thin 5)", 48],
      ["(lit-thin 20)", 48],
      ["(lit-thin 35)", 48],
      ["(lit-more 4 77)", 5425],
      ["(lit-more 4294967295 9)", 100],
    ];
    const forms = want.map(([c]) => `(format t "~&~a => ~a~%" ${JSON.stringify(c)} ${c.replace("(", "(bend.lits:")})`);
    const run = async (lispPath: string): Promise<string> => {
      const r = await sbclEvalForms(["(setf *compile-verbose* nil)", `(load (compile-file ${JSON.stringify(lispPath)} :verbose nil))`, ...forms]);
      expect(r.code, r.err + "\n" + r.out).toBe(0);
      return r.out
        .split("\n")
        .filter((l) => l.includes(" => "))
        .join("\n");
    };
    expect(await run(emitted.lits.lispPath)).toBe(want.map(([c, v]) => `${c} => ${v}`).join("\n"));
  });

  test("symbol hygiene: CL locked names become bend-*, slot p becomes -p-slot, downstream (:use :cl :bend.symbols) works", async () => {
    const fasl = emitted.symbols.faslPath;
    const forms = [
      "(defpackage #:test-consumer (:use #:cl #:bend.symbols))",
      "(in-package #:test-consumer)",
      [
        "(let* ((n0 +empty+)",
        "       (n1 (bend-step n0 10))",
        "       (n2 (bend-step n1 (bend-replace 31))))",
        "  (assert (node-p n2))",
        "  (assert (= (node-p-slot n2) 32))",
        "  (assert (= (bend-go n2) 42))",
        "  (assert (= (bend-length '(1 2 3 4)) 4))",
        "  (assert (= (bend-first '(99 88) 777) 99))",
        '  (cl:write-line "SYMBOLS_OK"))',
      ].join("\n"),
    ];
    const r = await sbclEvalForms(forms, [fasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("SYMBOLS_OK");
  });

  test("slot names: a field p and a field p_slot of one record get two slots; two fields that differ by case are refused", async () => {
    const dir = path.join(tmpDir, "slots");
    fs.mkdirSync(dir, { recursive: true });
    const emitOne = async (name: string, body: string[]) => {
      const file = path.join(dir, `${name}.bend`);
      fs.writeFileSync(file, ["import Base", "", ...body, ""].join("\n"));
      const out = path.join(dir, name);
      fs.mkdirSync(out, { recursive: true });
      return emitCl(file, out);
    };
    const both = await emitOne("both", [
      "type Two is Data:",
      "  Two{p: Nat, p_slot: Nat, count: Nat, count_slot: Nat, p_slot_slot: Nat}",
      "",
      "def mk(a: Nat, b: Nat, c: Nat, d: Nat, e: Nat) -> Two:",
      "  Two{a, b, c, d, e}",
      "",
      "def sum(t: Two) -> Nat:",
      "  match t:",
      "    case Two{p, p_slot, count, count_slot, p_slot_slot}:",
      "      ((((p + p_slot : Nat) + count : Nat) + count_slot : Nat) + p_slot_slot : Nat)",
    ]);
    const script = [
      "(setf *compile-verbose* nil)",
      `(load (compile-file ${JSON.stringify(both.lispPath)} :verbose nil))`,
      ["(let ((v (bend.both:mk 10 11 12 13 14)))", "  (assert (equal (list (bend.both:two-p-slot v) (bend.both:two-p-slot-slot v) (bend.both:two-count-slot v) (bend.both:two-count-slot-slot v) (bend.both:two-p-slot-slot-slot v)) (list 10 11 12 13 14)))", "  (assert (= (bend.both:sum v) 60)))"].join("\n"),
      '(write-line "SLOTS_OK")',
    ];
    const r = await sbclEvalForms(script);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("SLOTS_OK");

    let err = "";
    await emitOne("cased", ["type Cs is Data:", "  Cs{ab: Nat, aB: Nat}", "", "def mk(a: Nat, b: Nat) -> Cs:", "  Cs{a, b}"]).catch((e: Error) => (err = e.message));
    expect(err).toContain("fields ab and aB get one slot name, ab");
  });

  test("a data type that a public function names only under a function type is defined: the host builds one", async () => {
    const out = path.join(tmpDir, "carried");
    fs.mkdirSync(out, { recursive: true });
    const r0 = await emitCl(path.join(FIXTURES, "carried_user.bend"), out);
    const src = fs.readFileSync(r0.lispPath, "utf8");
    // the core neither makes an Only nor reads one
    expect(src).not.toMatch(/\(make-only [^(]/);
    expect(src).toContain("(defstruct (only (:constructor make-only (a))");
    const script = ["(setf *compile-verbose* nil)", `(load (compile-file ${JSON.stringify(r0.lispPath)} :verbose nil))`, "(assert (= 7 (funcall (bend.carried_user:later (lambda (n) (lambda (o) (+ n (bend.carried_user:only-a o)))) 2) (bend.carried_user:make-only 5))))", '(write-line "ONLY_OK")'];
    const r = await sbclEvalForms(script);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("ONLY_OK");
  });

  test("higher-order erased-param functions, closures, deep self-recursion, and cross-module imports", async () => {
    const hoFasl = emitted.higher_order.faslPath;
    const muFasl = emitted.module_user.faslPath;
    const script = [
      "(assert (= (bend.higher_order:apply-inc 10) 21))",
      "(assert (= (bend.higher_order:quad-inc 10) 14))",
      "(assert (= (bend.higher_order:make-adder 5 7) 12))",
      "(assert (bend.higher_order:is-even 50000))",
      "(assert (not (bend.higher_order:is-even 50001)))",
      "(assert (= (bend.higher_order:sum-non-tail 10) 55))",
      "(assert (= (bend.module_user:chain-sum 19 22) 42))",
      '(write-line "HO_AND_MOD_OK")',
    ].join("\n");
    const r = await sbclEval(`(progn ${script})`, [hoFasl, muFasl]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("HO_AND_MOD_OK");

    // standalone, an imported module contributes only what the entry module's functions reach
    const muSrc = fs.readFileSync(emitted.module_user.lispPath, "utf8");
    expect(hasDef(muSrc, "$symbols_step")).toBe(true);
    expect(hasDef(muSrc, "$symbols_replace")).toBe(true);
    expect(defs(muSrc).some((d) => d.name.startsWith("$symbols_first"))).toBe(false);
    expect(defs(muSrc).some((d) => d.name.startsWith("$symbols_length"))).toBe(false);
  });

  test("describe() reports public functions, erased counts, and ADT layouts", async () => {
    const desc = await describeBend(path.join(FIXTURES, "higher_order.bend"));
    const composeFn = desc.fns.find((f) => f.pub === "compose");
    expect(composeFn).toBeDefined();
    expect(composeFn?.erased).toBe(3);
    expect(composeFn?.declared).toBe(2);

    const symDesc = await describeBend(path.join(FIXTURES, "symbols.bend"));
    const nodeAdt = symDesc.adts.Node;
    expect(nodeAdt).toBeDefined();
    const nodeCtor = nodeAdt.ctors.find((c) => c.tag === "Node");
    expect(nodeCtor?.fields.map((f) => f.acc)).toEqual(["node-p-slot", "node-next"]);
  });

  test("unsafe: an @unsafe def that may use a non-Data value twice is refused; one that uses it once a path, or copies Data, is emitted", async () => {
    const dir = path.join(tmpDir, "unsafe");
    fs.mkdirSync(dir, { recursive: true });
    const lib = [
      "import Base",
      "",
      "type R is Type:",
      "  R{n: U32, w: U32}",
      "",
      "type D is Data:",
      "  D{n: U32}",
      "",
      "def val(o: R) -> U32:",
      "  R{+n, +w} = o",
      "  n",
      "",
      "def dv(d: D) -> U32:",
      "  D{+n} = d",
      "  n",
      "",
      "def fst(p: R & U32) -> U32:",
      "  (o, k) = p",
      "  val(o)",
      "",
      "def snd(r: Array<U32> & U32) -> U32:",
      "  (a, x) = r",
      "  x",
      "",
      "def first(a: Array<U32>) -> U32:",
      "  snd(Array.get(U32, a, 0))",
      "",
    ];
    const emitOne = async (name: string, body: string[]) => {
      const file = path.join(dir, `${name}.bend`);
      fs.writeFileSync(file, [...lib, ...body, ""].join("\n"));
      const out = path.join(dir, name);
      fs.mkdirSync(out, { recursive: true });
      return emitCl(file, out);
    };
    const refused: [string, string[], string][] = [
      ["record", ["@unsafe", "def twice(+o: R) -> U32:", "  (val(o) + val(o) : U32)"], "uses o (R)"],
      ["array", ["@unsafe", "def twice(+a: Array<U32>) -> U32:", "  (first(a) + first(a) : U32)"], "uses a (Array<U32>)"],
      ["function", ["@unsafe", "def twice(+f: U32 -> U32) -> U32:", "  (f(1) + f(2) : U32)"], "uses f ("],
      ["generic", ["@unsafe", "def twice(-T: Type, +x: T) -> T & T:", "  (x, x)"], "uses x (T)"],
      ["pair", ["@unsafe", "def twice(+p: R & U32) -> U32:", "  (fst(p) + fst(p) : U32)"], "uses p ("],
      ["let", ["@unsafe", "def twice(+n: U32) -> U32:", "  +o = {R{n, 0} : R}", "  (val(o) + val(o) : U32)"], "uses o (R)"],
      // a mention of a matched variable is the variable rebuilt from its fields: a use
      ["matched", ["@unsafe", "def twice(+o: R) -> U32:", "  R{+n, +w} = o", "  (val(o) + n : U32)"], "uses o (R)"],
      // a closure that holds a record is used twice: caught on the closure's variable
      ["closure", ["@unsafe", "def twice(+o: R) -> U32:", "  +g = {(x: U32) => (x + val(o) : U32) : U32 -> U32}", "  (g(1) + g(2) : U32)"], "uses g ("],
    ];
    for (const [name, body, says] of refused) {
      let err = "";
      await emitOne(name, body).catch((e: Error) => (err = e.message));
      expect(err, name).toContain(`@unsafe def twice ${says}`);
      expect(err, name).toContain("more than once: duplicating a non-Data value is not supported");
    }
    const ok = await emitOne("accepted", [
      // mutual recursion: the earlier def is @unsafe for Bend's file order
      "@unsafe",
      "def is_even(n: Nat) -> Bool:",
      "  match n:",
      "    case 0n:",
      "      True{}",
      "    case 1n+p:",
      "      is_odd(p)",
      "",
      "def is_odd(n: Nat) -> Bool:",
      "  match n:",
      "    case 0n:",
      "      False{}",
      "    case 1n+p:",
      "      is_even(p)",
      "",
      "@unsafe",
      "def data_twice(+d: D) -> U32:",
      "  (dv(d) + dv(d) : U32)",
      "",
      "@unsafe",
      "def generic_data(-T: Data, +x: T) -> T & T:",
      "  (x, x)",
      "",
      "@unsafe",
      "def arms(+o: R, b: Bool) -> U32:",
      "  match b:",
      "    case True{}:",
      "      val(o)",
      "    case False{}:",
      "      (val(o) + 1 : U32)",
      "",
      "@unsafe",
      "def pick(+o: R, b: Bool) -> U32:",
      "  Bool.pick(U32, b, val(o), (val(o) + 2 : U32))",
      "",
      // the closure holds o and may run many times: o is used once
      "@unsafe",
      "def closure(+o: R) -> (U32 -> U32) & U32:",
      "  ((x: U32) => (x + val(o) : U32), 0)",
      "",
      "def call(p: (U32 -> U32) & U32, x: U32) -> U32:",
      "  (g, k) = p",
      "  g(x)",
      "",
      "def sum(p: U32 & U32) -> U32:",
      "  (+a, +b) = p",
      "  (a + b : U32)",
      "",
      "def gd(+n: U32) -> U32:",
      "  sum(generic_data(U32, n))",
      "",
      "def run(+n: U32) -> U32:",
      "  e = Bool.pick(U32, is_even(U32.to_nat(n)), 1, 0)",
      "  (e + data_twice(D{n}) + gd(n) + arms(R{n, 0}, True{}) + arms(R{n, 0}, False{}) + pick(R{n, 0}, False{}) + call(closure(R{n, 0}), 100) : U32)",
    ]);
    // 4 is even: 1 + 8 + 8 + 4 + 5 + 6 + 104
    const r = await sbclEval(`(format t "RUN=~a~%" (bend.accepted:run 4))`, [ok.lispPath]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("RUN=136");
  }, 60_000);

  test("CLI flags (--version, --help, --package, --report) and structured error handling", async () => {
    const ver = await runCmd(["bun", CLI, "--version"]);
    expect(ver.code).toBe(0);
    const bendVer = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
    expect(ver.out.trim()).toMatch(new RegExp(`^bend-emit-cl \\d+\\.\\d+\\.\\d+ \\(bend ${bendVer.replaceAll(".", "\\.")}\\)$`));

    const help = await runCmd(["bun", CLI, "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("--report");
    expect(help.out).toContain("sums");
    expect(help.out).toContain("bend-emit-cl backtrace");

    const customOut = path.join(tmpDir, "cli_out");
    const custom = await runCmd(["bun", CLI, path.join(FIXTURES, "lazy.bend"), customOut, "--package", "custom.lazy.pkg", "--report", "sink"]);
    expect(custom.code).toBe(0);
    expect(custom.out).toContain("sink lazy_choice [$lazy_choice]: applied, in place of a call: the body of pick_nat");
    expect(fs.readFileSync(path.join(customOut, "lazy.lisp"), "utf8")).toContain("(defpackage #:custom.lazy.pkg");

    const bt = Bun.spawnSync(["bun", CLI, "backtrace", path.join(customOut, "lazy.map.json")], {
      stdin: new TextEncoder().encode("0: (CUSTOM.LAZY.PKG::$LAZY_CHOICE 1)\n"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bt.exitCode).toBe(0);
    expect(new TextDecoder().decode(bt.stdout)).toContain("[bend: lazy_choice lazy:");

    const badBend = path.join(tmpDir, "bad_atomic.bend");
    fs.writeFileSync(badBend, ["import Base", "def bad() -> Nat:", "  0n + 1n"].join("\n"));
    const badRes = await runCmd(["bun", CLI, badBend, customOut]);
    expect(badRes.code).toBe(1);
    expect(badRes.err).toContain("a type for this operator");
    expect(badRes.err).not.toContain('"$": "Err"');

    const ioOnly = path.join(tmpDir, "io_omission.bend");
    fs.writeFileSync(ioOnly, ["import Base", "def main() -> IO(Unit):", '  IO.print("hi")'].join("\n"));
    const ioRes = await runCmd(["bun", CLI, ioOnly, customOut]);
    expect(ioRes.code, ioRes.err).toBe(0);
    expect(ioRes.out).toContain("(0 exported symbols)");
  });
  test("types: the value phase types what a pattern binds, what a let holds and what a call gives", async () => {
    const dump = path.join(tmpDir, "types.ir");
    const out = path.join(tmpDir, "types-out");
    const r = await runCmd(["bun", CLI, path.join(ROOT, "test/fixtures/basic.bend"), out], { env: { BEND_EMIT_IR_DUMP: dump } });
    expect(r.code).toBe(0);
    const ir = fs.readFileSync(dump, "utf8");
    const values = (def: string): string => new RegExp(`\\(body "${def.replace(".", "\\.")}"\\n.*\\n  \\(:values (.*)\\)\\n`).exec(ir)?.[1] ?? "";
    // a List's element type is its last argument; a Con's fields are the element and the list
    expect(ir).toContain("(_xs_0#");
    expect(values("sum_list.go")).toMatch(/\(Con \(x#\d+ nat\) \(rest#\d+ \(list nat\)\)\)/);
    // the machine phase binds the fields under the same types
    expect(ir).toMatch(/\(let \(_x_0#\d+ nat\) \(field Con 0 /);
    expect(ir).toMatch(/\(let \(_rest_0#\d+ \(list nat\)\) \(field Con 1 /);
  });

  test("maybe: concrete Some allocates zero bytes while nested Maybe and host helpers stay exact", async () => {
    const src = [
      "import Base",
      "",
      "type Node is Data:",
      "  Leaf{}",
      "  Branch{val: Maybe<&2, U32>, next: Node}",
      "",
      "def step_odd(+i: U32, b: U32) -> Maybe<&2, U32>:",
      "  match b:",
      "    case 0: Some{(i + 1 : U32)}",
      "    case _: None{}",
      "",
      "def step(+i: U32) -> Maybe<&2, U32>:",
      "  step_odd(i, U32.and(i, 1))",
      "",
      "def add_maybe(m: Maybe<&2, U32>, acc: U32) -> U32:",
      "  match m:",
      "    case None{}: acc",
      "    case Some{v}: (acc + v : U32)",
      "",
      "def sum_maybe(+n: Nat, +acc: U32) -> U32:",
      "  match n:",
      "    case 0n: acc",
      "    case 1n+p: sum_maybe(p, add_maybe(step(U32.from_nat(p)), acc))",
      "",
      "def depth2(m: Maybe<&2, Maybe<&2, Nat>>) -> Nat:",
      "  match m:",
      "    case None{}: 10n",
      "    case Some{inner}:",
      "      match inner:",
      "        case None{}: 20n",
      "        case Some{x}: (100n + x : Nat)",
      "",
      "def depth3(m: Maybe<&2, Maybe<&2, Maybe<&2, Nat>>>) -> Nat:",
      "  match m:",
      "    case None{}: 1n",
      "    case Some{a}:",
      "      match a:",
      "        case None{}: 2n",
      "        case Some{b}:",
      "          match b:",
      "            case None{}: 3n",
      "            case Some{x}: (10n + x : Nat)",
      "",
      "def poly_nested() -> List<&2, Nat>:",
      "  +a = Maybe.pure(&2, Maybe<&2, Nat>, None{})",
      "  b = Maybe.pure(&2, Maybe<&2, Nat>, Some{7n})",
      "  c = Maybe.default(&2, Maybe<&2, Nat>, a, Some{9n})",
      "  [depth2(None{}), depth2(a), depth2(b), depth2(Some{c}), depth3(None{}), depth3(Some{None{}}), depth3(Some{Some{None{}}}), depth3(Some{Some{Some{5n}}})]",
      "",
      "def build_chain(+n: Nat) -> Node:",
      "  match n:",
      "    case 0n: Leaf{}",
      "    case 1n+p: Branch{Some{U32.from_nat(n)}, build_chain(p)}",
      "",
      "def node_val(nd: Node) -> U32:",
      "  match nd:",
      "    case Leaf{}: 0",
      "    case Branch{m, _}:",
      "      match m:",
      "        case None{}: 0",
      "        case Some{v}: v",
      "",
      "def chain_top(n: Nat) -> U32:",
      "  node_val(build_chain(n))",
      "",
    ].join("\n");
    const dir = path.join(tmpDir, "niche_maybe");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "niche_maybe.bend"), src);
    const res = await emitCl(path.join(dir, "niche_maybe.bend"), dir);
    const lisp = fs.readFileSync(res.lispPath, "utf8");
    const stepBody = defBody(lisp, "$step_odd");
    const sumBody = defBody(lisp, "$add_maybe");
    const chainBody = defBody(lisp, "$build_chain");
    expect(stepBody).not.toContain("make-bend-some");
    expect(sumBody).not.toContain("bend-some-value");
    expect(chainBody).toContain("(frame-loop");
    const script = [
      "(assert (equal (poly-nested) '(10 20 107 20 1 2 3 15)))",
      "(assert (= (chain-top 2000) 2000))",
      "(sum-maybe 10 0)",
      "(let* ((b0 (sb-ext:get-bytes-consed)) (ans (sum-maybe 100000 0)) (b1 (sb-ext:get-bytes-consed)))",
      "  (assert (= ans 2500000000))",
      '  (assert (= (- b1 b0) 0) () "allocated ~d bytes" (- b1 b0)))',
      "(dolist (v (list 0 nil +none+ (make-bend-some +none+)))",
      "  (let ((w (make-bend-some v)))",
      "    (assert (bend-some-p w))",
      "    (assert (typep w 'bend-some))",
      "    (assert (typep w 'maybe))",
      "    (assert (not (none-p w)))",
      "    (assert (eql (bend-some-value w) v))))",
      "(assert (not (typep +none+ 'bend-some)))",
      "(assert (typep +none+ 'maybe))",
      '(write-line "NICHE_MAYBE_OK")',
    ].join("\n");
    const r = await sbclEvalForms([`(load (compile-file ${JSON.stringify(res.lispPath)} :verbose nil :print nil))`, "(in-package :bend.niche_maybe)", `(progn ${script})`]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("NICHE_MAYBE_OK");
  });

  test("enums and sealing: fieldless ADTs lower to fixnum ranges with typed slots, and freeze-type is there under --debug too", async () => {
    const src = [
      "import Base",
      "",
      "type Dir is Data:",
      "  North{}",
      "  East{}",
      "  South{}",
      "  West{}",
      "",
      "type State is Data:",
      "  MkState{+d: Dir, steps: U32}",
      "",
      "def turn(d: Dir) -> Dir:",
      "  match d:",
      "    case North{}: East{}",
      "    case East{}: South{}",
      "    case South{}: West{}",
      "    case West{}: North{}",
      "",
      "def dir_code(d: Dir) -> U32:",
      "  match d:",
      "    case North{}: 10",
      "    case East{}: 20",
      "    case South{}: 30",
      "    case West{}: 40",
      "",
      "def walk(+n: Nat, st: State) -> State:",
      "  match n:",
      "    case 0n: st",
      "    case 1n+p:",
      "      match st:",
      "        case MkState{d, s}: walk(p, MkState{turn(d), (s + dir_code(d) : U32)})",
      "",
      "def maybe_dir(flag: Bool) -> Maybe<&2, Dir>:",
      "  match flag:",
      "    case True{}: Some{North{}}",
      "    case False{}: None{}",
      "",
    ].join("\n");
    const dir = path.join(tmpDir, "enum_seal");
    const dbgDir = path.join(tmpDir, "enum_seal_dbg");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(dbgDir, { recursive: true });
    const core = path.join(dir, "enum_seal.bend");
    fs.writeFileSync(core, src);
    const res = await emitCl(core, dir);
    const dbg = await emitCl(core, dbgDir, undefined, { debug: true });
    const lisp = fs.readFileSync(res.lispPath, "utf8");
    const dbgLisp = fs.readFileSync(dbg.lispPath, "utf8");
    expect(lisp).toContain("(deftype north () '(eql 0))");
    expect(lisp).toContain("(deftype dir () '(integer 0 3))");
    expect(lisp).toContain("(d 0 :type dir :read-only t)");
    expect(lisp).toContain("#+sbcl (declaim (sb-ext:freeze-type mkstate))");
    expect(lisp).toContain("(sb-ext:define-load-time-global +north+ 0)");
    expect(dbgLisp).toContain("#+sbcl (declaim (sb-ext:freeze-type mkstate))");
    expect(defBody(lisp, "$turn")).toContain("(eql ");
    expect(defBody(lisp, "$turn")).not.toContain("north-p");
    const script = [
      "(let ((st (walk 1000 (make-mkstate +north+ 0))))",
      "  (assert (eq (etypecase (mkstate-d st) (north :n) (east :e) (south :s) (west :w)) :n))",
      "  (assert (= (mkstate-steps st) 25000)))",
      "(let ((m1 (maybe-dir t)) (m0 (maybe-dir nil)))",
      "  (assert (bend-some-p m1))",
      "  (assert (north-p (bend-some-value m1)))",
      "  (assert (not (bend-some-p m0))))",
      "(assert (and (typep 0 'dir) (typep 3 'dir) (not (typep 4 'dir))))",
      '(write-line "ENUM_SEAL_OK")',
    ].join("\n");
    const r = await sbclEvalForms([`(load (compile-file ${JSON.stringify(res.lispPath)} :verbose nil :print nil))`, "(in-package :bend.enum_seal)", `(progn ${script})`]);
    expect(r.code, r.err + "\n" + r.out).toBe(0);
    expect(r.out).toContain("ENUM_SEAL_OK");
  });
});

// F32 edge inputs and the bits native bend gives (see the test of F32 operations on edge inputs).
const F32_UN: [number, (number | "nan")[]][] = [
  [0, [2147483648, 0, 0, 1065353216, 4286578688, 4286578688, 4286578688, 0, 1065353216, 0, 0, 1070141403, 0, 0, 1065353216, 0, 0, 0, 0]],
  [2147483648, [0, 0, 2147483648, 1065353216, 4286578688, 4286578688, 4286578688, 2147483648, 1065353216, 2147483648, 2147483648, 1070141403, 2147483648, 2147483648, 1065353216, 2147483648, 2147483648, 2147483648, 2147483648]],
  [1065353216, [3212836864, 1065353216, 1065353216, 1076754516, 0, 0, 0, 1062693540, 1057640768, 1070029091, 1070141403, 0, 1061752795, 1066822910, 1069908907, 1061353430, 1065353216, 1065353216, 1065353216]],
  [3212836864, [1065353216, 1065353216, 2143289344, 1052531378, 2143289344, 2143289344, 2143289344, 3210177188, 1057640768, 3217512739, 3217625051, 1078530011, 3209236443, 3214306558, 1069908907, 3208837078, 3212836864, 3212836864, 3212836864]],
  [1073741824, [3221225472, 1073741824, 1068827891, 1089237798, 1060205080, 1065353216, 1050288283, 1063831479, 3201634611, 3222001585, 2143289344, 2143289344, 1066252045, 1080565371, 1081133008, 1064749699, 1073741824, 1073741824, 1073741824]],
  [3221225472, [1073741824, 1073741824, 2143289344, 1040880981, 2143289344, 2143289344, 2143289344, 3211315127, 3201634611, 1074517937, "nan", 2143289344, 3213735693, 3228049019, 1081133008, 3212233347, 3221225472, 3221225472, 3221225472]],
  [1056964608, [3204448256, 1056964608, 1060439283, 1070795084, 3207688728, 3212836864, 3197771931, 1056274244, 1063299392, 1057741435, 1057360530, 1065749138, 1055744824, 1057318528, 1066423820, 1055693471, 0, 1065353216, 0]],
  [3204448256, [1056964608, 1056964608, 2143289344, 1058751896, 2143289344, 2143289344, 2143289344, 3203757892, 1063299392, 3205225083, 3204844178, 1074137746, 3203228472, 3204802176, 1066423820, 3203177119, 3212836864, 2147483648, 2147483648]],
  [1069547520, [3217031168, 1069547520, 1067238513, 1083140607, 1053792543, 1058390042, 1043616068, 1065311189, 1032904362, 1096916843, 2143289344, 2143289344, 1065064543, 1074284061, 1075219937, 1063761868, 1065353216, 1073741824, 1065353216]],
  [3217031168, [1069547520, 1069547520, 2143289344, 1046772796, 2143289344, 2143289344, 2143289344, 3212794837, 1032904362, 3244400491, "nan", 2143289344, 3212548191, 3221767709, 1075219937, 3211245516, 3221225472, 3212836864, 3212836864]],
  [2139095040, [4286578688, 2139095040, 2139095040, 2139095040, 2139095040, 2139095040, 2139095040, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 1070141403, 2139095040, 2139095040, 1065353216, 2139095040, 2139095040, 2139095040]],
  [4286578688, [2139095040, 2139095040, 2143289344, 0, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, "nan", 2143289344, 3217625051, 4286578688, 2139095040, 3212836864, 4286578688, 4286578688, 4286578688]],
  [2143289344, [4290772992, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, "nan", 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2139095041, [4286578689, 2139095041, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, "nan", 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095039, [4286578687, 2139095039, 1602224127, 2139095040, 1118925336, 1124073472, 1109008539, 3204815283, 1062887318, 3206323914, 2143289344, 2143289344, 1070141403, 2139095040, 2139095040, 1065353216, 2139095039, 2139095039, 2139095039]],
  [4286578687, [2139095039, 2139095039, 2143289344, 0, 2143289344, 2143289344, 2143289344, 1057331635, 1062887318, 1058840266, "nan", 2143289344, 3217625051, 4286578688, 2139095040, 3212836864, 4286578687, 4286578687, 4286578687]],
];
const F32_BIN: [number, number, (number | "nan")[]][] = [
  [0, 0, [0, 0, 0, 2143289344, 2143289344, 1065353216, 0]],
  [0, 2147483648, [0, 0, 2147483648, 2143289344, 2143289344, 1065353216, 1078530011]],
  [0, 1065353216, [1065353216, 3212836864, 0, 0, 0, 0, 0]],
  [0, 3212836864, [3212836864, 1065353216, 2147483648, 2147483648, 0, 2139095040, 1078530011]],
  [0, 3217031168, [3217031168, 1069547520, 2147483648, 2147483648, 0, 2139095040, 1078530011]],
  [0, 2139095040, [2139095040, 4286578688, 2143289344, 0, 0, 0, 0]],
  [0, 4286578688, [4286578688, 2139095040, 2143289344, 2147483648, 0, 2139095040, 1078530011]],
  [0, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [0, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [0, 2139095039, [2139095039, 4286578687, 0, 0, 0, 0, 0]],
  [2147483648, 0, [0, 2147483648, 2147483648, 2143289344, 2143289344, 1065353216, 2147483648]],
  [2147483648, 2147483648, [2147483648, 0, 0, 2143289344, 2143289344, 1065353216, 3226013659]],
  [2147483648, 1065353216, [1065353216, 3212836864, 2147483648, 2147483648, 2147483648, 2147483648, 2147483648]],
  [2147483648, 3212836864, [3212836864, 1065353216, 0, 0, 2147483648, 4286578688, 3226013659]],
  [2147483648, 3217031168, [3217031168, 1069547520, 0, 0, 2147483648, 2139095040, 3226013659]],
  [2147483648, 2139095040, [2139095040, 4286578688, 2143289344, 2147483648, 2147483648, 0, 2147483648]],
  [2147483648, 4286578688, [4286578688, 2139095040, 2143289344, 0, 2147483648, 2139095040, 3226013659]],
  [2147483648, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2147483648, 2139095041, ["nan", 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2147483648, 2139095039, [2139095039, 4286578687, 2147483648, 2147483648, 2147483648, 0, 2147483648]],
  [1065353216, 0, [1065353216, 1065353216, 0, 2139095040, 2143289344, 1065353216, 1070141403]],
  [1065353216, 2147483648, [1065353216, 1065353216, 2147483648, 4286578688, 2143289344, 1065353216, 1070141403]],
  [1065353216, 1065353216, [1073741824, 0, 1065353216, 1065353216, 0, 1065353216, 1061752795]],
  [1065353216, 3212836864, [0, 1073741824, 3212836864, 3212836864, 0, 1065353216, 1075235812]],
  [1065353216, 3217031168, [3204448256, 1075838976, 3217031168, 3207244459, 1065353216, 1065353216, 1076063749]],
  [1065353216, 2139095040, [2139095040, 4286578688, 2139095040, 0, 1065353216, 1065353216, 0]],
  [1065353216, 4286578688, [4286578688, 2139095040, 4286578688, 2147483648, 1065353216, 1065353216, 1078530011]],
  [1065353216, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 1065353216, 2143289344]],
  [1065353216, 2139095041, [2143289345, 2143289345, "nan", 2143289345, 2143289345, 1065353216, 2143289345]],
  [1065353216, 2139095039, [2139095039, 4286578687, 2139095039, 2097152, 1065353216, 1065353216, 2097152]],
  [3212836864, 0, [3212836864, 3212836864, 2147483648, 4286578688, 2143289344, 1065353216, 3217625051]],
  [3212836864, 2147483648, [3212836864, 3212836864, 0, 2139095040, 2143289344, 1065353216, 3217625051]],
  [3212836864, 1065353216, [0, 3221225472, 3212836864, 3212836864, 2147483648, 3212836864, 3209236443]],
  [3212836864, 3212836864, [3221225472, 0, 1065353216, 1065353216, 2147483648, 3212836864, 3222719460]],
  [3212836864, 3217031168, [3223322624, 1056964608, 1069547520, 1059760811, 3212836864, 2143289344, 3223547397]],
  [3212836864, 2139095040, [2139095040, 4286578688, 4286578688, 2147483648, 3212836864, 1065353216, 2147483648]],
  [3212836864, 4286578688, [4286578688, 2139095040, 2139095040, 0, 3212836864, 1065353216, 3226013659]],
  [3212836864, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [3212836864, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [3212836864, 2139095039, [2139095039, 4286578687, 4286578687, 2149580800, 3212836864, 1065353216, 2149580800]],
  [3217031168, 0, [3217031168, 3217031168, 2147483648, 4286578688, 2143289344, 1065353216, 3217625051]],
  [3217031168, 2147483648, [3217031168, 3217031168, 0, 2139095040, 2143289344, 1065353216, 3217625051]],
  [3217031168, 1065353216, [3204448256, 3223322624, 3217031168, 3217031168, 3204448256, 3217031168, 3212548191]],
  [3217031168, 3212836864, [3223322624, 3204448256, 1069547520, 1069547520, 3204448256, 3207244459, 3221891523]],
  [3217031168, 3217031168, [3225419776, 0, 1074790400, 1065353216, 2147483648, 2143289344, 3222719460]],
  [3217031168, 2139095040, [2139095040, 4286578688, 4286578688, 2147483648, 3217031168, 2139095040, 2147483648]],
  [3217031168, 4286578688, [4286578688, 2139095040, 2139095040, 0, 3217031168, 0, 3226013659]],
  [3217031168, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [3217031168, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [3217031168, 2139095039, [2139095039, 4286578687, 4286578688, 2150629376, 3217031168, 2139095040, 2150629376]],
  [2139095040, 0, [2139095040, 2139095040, 2143289344, 2139095040, 2143289344, 1065353216, 1070141403]],
  [2139095040, 2147483648, [2139095040, 2139095040, 2143289344, 4286578688, 2143289344, 1065353216, 1070141403]],
  [2139095040, 1065353216, [2139095040, 2139095040, 2139095040, 2139095040, 2143289344, 2139095040, 1070141403]],
  [2139095040, 3212836864, [2139095040, 2139095040, 4286578688, 4286578688, 2143289344, 0, 1070141403]],
  [2139095040, 3217031168, [2139095040, 2139095040, 4286578688, 4286578688, 2143289344, 0, 1070141403]],
  [2139095040, 2139095040, [2139095040, 2143289344, 2139095040, 2143289344, 2143289344, 2139095040, 1061752795]],
  [2139095040, 4286578688, [2143289344, 2139095040, 4286578688, 2143289344, 2143289344, 0, 1075235812]],
  [2139095040, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2139095040, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095040, 2139095039, [2139095040, 2139095040, 2139095040, 2139095040, 2143289344, 2139095040, 1070141403]],
  [4286578688, 0, [4286578688, 4286578688, 2143289344, 4286578688, 2143289344, 1065353216, 3217625051]],
  [4286578688, 2147483648, [4286578688, 4286578688, 2143289344, 2139095040, 2143289344, 1065353216, 3217625051]],
  [4286578688, 1065353216, [4286578688, 4286578688, 4286578688, 4286578688, 2143289344, 4286578688, 3217625051]],
  [4286578688, 3212836864, [4286578688, 4286578688, 2139095040, 2139095040, 2143289344, 2147483648, 3217625051]],
  [4286578688, 3217031168, [4286578688, 4286578688, 2139095040, 2139095040, 2143289344, 0, 3217625051]],
  [4286578688, 2139095040, [2143289344, 4286578688, 4286578688, 2143289344, 2143289344, 2139095040, 3209236443]],
  [4286578688, 4286578688, [4286578688, 2143289344, 2139095040, 2143289344, 2143289344, 0, 3222719460]],
  [4286578688, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [4286578688, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [4286578688, 2139095039, [4286578688, 4286578688, 4286578688, 4286578688, 2143289344, 2139095040, 3217625051]],
  [2143289344, 0, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 1065353216, 2143289344]],
  [2143289344, 2147483648, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 1065353216, 2143289344]],
  [2143289344, 1065353216, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 3212836864, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 3217031168, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 2139095040, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 4286578688, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2143289344, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289344]],
  [2143289344, 2139095039, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2139095041, 0, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 1065353216, 2143289345]],
  [2139095041, 2147483648, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 1065353216, 2143289345]],
  [2139095041, 1065353216, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 3212836864, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 3217031168, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 2139095040, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 4286578688, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 2143289344, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, "nan", 2143289345]],
  [2139095041, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095041, 2139095039, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095039, 0, [2139095039, 2139095039, 0, 2139095040, 2143289344, 1065353216, 1070141403]],
  [2139095039, 2147483648, [2139095039, 2139095039, 2147483648, 4286578688, 2143289344, 1065353216, 1070141403]],
  [2139095039, 1065353216, [2139095039, 2139095039, 2139095039, 2139095039, 0, 2139095039, 1070141403]],
  [2139095039, 3212836864, [2139095039, 2139095039, 4286578687, 4286578687, 0, 2097152, 1070141403]],
  [2139095039, 3217031168, [2139095039, 2139095039, 4286578688, 4280986282, 0, 0, 1070141403]],
  [2139095039, 2139095040, [2139095040, 4286578688, 2139095040, 0, 2139095039, 2139095040, 0]],
  [2139095039, 4286578688, [4286578688, 2139095040, 4286578688, 2147483648, 2139095039, 0, 1078530011]],
  [2139095039, 2143289344, [2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344, 2143289344]],
  [2139095039, 2139095041, [2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345, 2143289345]],
  [2139095039, 2139095039, [2139095040, 0, 2139095040, 1065353216, 0, 2139095040, 1061752795]],
];
const F32_TO_U32: [number, number][] = [
  [0, 0],
  [2147483648, 0],
  [1065353216, 1],
  [3212836864, 0],
  [1073741824, 2],
  [3221225472, 0],
  [1056964608, 0],
  [3204448256, 0],
  [1069547520, 1],
  [3217031168, 0],
  [2139095040, 0],
  [4286578688, 0],
  [2143289344, 0],
  [2139095041, 0],
  [2139095039, 0],
  [4286578687, 0],
];
