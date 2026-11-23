import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "sums.bend");
const CLI = path.join(ROOT, "src", "emit-cl.ts");

// Every row is a call of a public function of the fixture and the value Bend gives for it (taken by running the
// fixture through `bend`, not by hand); the emitted Lisp must give the same with the pass on and with it off.
type Arg = number | boolean;
type Row = [fn: string, args: Arg[], expected: number];
const ROWS: Row[] = [
  ["case_a", [1, 0], 0],
  ["case_a", [1, 1], 0],
  ["case_a", [1, 5], 0],
  ["case_a", [1, 13], 0],
  ["case_a", [1, 14], 797161],
  ["case_a", [1, 15], 797161],
  ["case_a", [1, 30], 797161],
  ["case_a", [5, 0], 0],
  ["case_a", [5, 1], 0],
  ["case_a", [5, 5], 0],
  ["case_a", [5, 13], 0],
  ["case_a", [5, 14], 2922925],
  ["case_a", [5, 15], 2922925],
  ["case_a", [5, 30], 2922925],
  ["case_b", [1, 100, 0], 0],
  ["case_b", [1, 100, 1], 9],
  ["case_b", [1, 100, 5], 358],
  ["case_b", [5, 100, 9], 1630],
  ["case_b", [3, 20, 50], 11008],
  ["case_b", [2, 4, 12], 404],
  ["case_b", [7, 1000, 30], 12636],
  ["case_b", [0, 3, 40], 202],
  ["case_b", [1, 50, 60], 33288],
  ["case_c", [0, 0], 0],
  ["case_c", [2, 1], 2],
  ["case_c", [2, 3], 14],
  ["case_c", [2, 30], 884],
  ["case_c", [5, 2], 5],
  ["case_c", [1, 100], 883],
  ["case_c", [9, 1], 9],
  ["case_d", [4, 5, 0], 9454],
  ["case_d", [4, 5, 1], 15378],
  ["case_d", [4, 5, 2], 462],
  ["case_d", [4, 5, 3], 116],
  ["case_d", [4, 5, 4], 17524],
  ["case_d", [4, 5, 5], 35012],
  ["case_d", [4, 5, 6], 1113],
  ["case_d", [4, 5, 7], 276],
  ["case_d", [4, 5, 8], 39544],
  ["case_d", [4, 5, 9], 75852],
  ["case_d", [7, 0, 3], 164],
  ["case_d", [0, 2, 8], 21928],
  ["case_d", [2, 9, 5], 26844],
  ["case_d", [0, 0, 4], 8716],
  ["case_d", [0, 0, 7], 148],
  ["case_e", [3, 0, 0, false], 0],
  ["case_e", [3, 0, 1, false], 0],
  ["case_e", [3, 0, 2, false], 8],
  ["case_e", [3, 0, 2, true], 8],
  ["case_e", [3, 0, 3, true], 8],
  ["case_e", [3, 0, 7, false], 8],
  ["case_e", [60, 0, 1, true], 0],
  ["case_e", [4, 3, 4, true], 16],
  ["case_e", [4, 3, 4, false], 16],
  ["case_e", [10, 2, 9, true], 1024],
  ["case_f1", [1, 0], 0],
  ["case_f1", [1, 1], 1],
  ["case_f1", [1, 6], 6],
  ["case_f1", [0, 3], 3],
  ["case_f2", [3, 0], 3],
  ["case_f2", [3, 4], 7],
  ["case_f2", [9, 1], 10],
  ["case_f3", [5, 0], 0],
  ["case_f3", [5, 1], 0],
  ["case_f3", [5, 2], 0],
  ["case_f3", [5, 5], 0],
  ["case_f3", [0, 3], 9],
  ["case_f4", [1, 3, 10], 17],
  ["case_f4", [5, 0, 2], 7],
];
// main mixes the results of every case, by `bend`
const MAIN = 1863688;
// A million rounds of case b: the loop is a loop, not a recursion that exhausts the default control stack.
const MILLION: Row = ["case_b", [1, 4000000000, 1000000], 1786157696];

function defun(lisp: string, name: string): string {
  const start = lisp.indexOf("\n(defun " + name + " ");
  if (start < 0) throw new Error("missing defun " + name);
  const end = lisp.indexOf("\n(", start + 1);
  return lisp.slice(start, end < 0 ? lisp.length : end);
}
const has = (lisp: string, name: string): boolean => lisp.includes("\n(defun " + name + " ");

function sbclArgs() {
  const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
  expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
  return [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
}

const lispArg = (a: Arg) => (a === true ? "t" : a === false ? "nil" : String(a));
const call = (fn: string, args: Arg[]) => `(bend.sums:${fn.replace(/_/g, "-")} ${args.map(lispArg).join(" ")})`;
const caseOf = (letter: string) => ROWS.filter(([fn]) => fn.startsWith("case_" + letter));

// The text of a limit: the Nat cap, and an Array too large to allocate.
const CAP = "bend: a Nat past the largest immediate 2^48-1";
const ALLOC = "more than this Lisp can allocate";
const signals = (form: string, text: string) =>
  `(assert (search ${JSON.stringify(text)} (handler-case (progn ${form} "no signal") (error (e) (princ-to-string e)))) () "expected ${text} from ~a" ${JSON.stringify(form)})`;

describe("sums fixture", () => {
  let tmp = "";
  const variants = {} as Record<"on" | "off", { faslPath: string; lisp: string }>;

  // the pass is on or off by the variable, whatever the default is
  function emit(name: "on" | "off", extra: string[] = []) {
    const before = process.env.BEND_EMIT_SUMS;
    process.env.BEND_EMIT_SUMS = name === "on" ? "1" : "0";
    try {
      const out = path.join(tmp, name);
      const r = Bun.spawnSync(["bun", CLI, FIXTURE, out, ...extra], { env: { ...process.env, BEND_NO_TELEMETRY: "1" } });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      return { out, stdout: r.stdout.toString() };
    } finally {
      if (before === undefined) delete process.env.BEND_EMIT_SUMS;
      else process.env.BEND_EMIT_SUMS = before;
    }
  }

  beforeAll(() => {
    const dir = path.join(ROOT, ".variants");
    fs.mkdirSync(dir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(dir, "sums-test-"));
    for (const name of ["on", "off"] as const) {
      const { out } = emit(name);
      const lispPath = path.join(out, "sums.lisp");
      // compiled once for every test of the variant; a warning of the compiler is a failure
      const c = Bun.spawnSync([...sbclArgs(), "--eval", `(compile-file ${JSON.stringify(lispPath)} :verbose nil :print nil)`], { timeout: 120_000 });
      const text = c.stdout.toString() + c.stderr.toString();
      expect(c.exitCode, text).toBe(0);
      expect(text, text).not.toMatch(/caught (WARNING|ERROR)/);
      variants[name] = { faslPath: lispPath.replace(/\.lisp$/, ".fasl"), lisp: fs.readFileSync(lispPath, "utf8") };
    }
  }, 300_000);
  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function runLisp(name: "on" | "off", asserts: readonly string[]) {
    const r = Bun.spawnSync([...sbclArgs(), "--load", variants[name].faslPath, "--eval", `(progn ${asserts.join("\n")})`], { timeout: 60_000 });
    expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
  }
  const valueAsserts = (rows: Row[]) => rows.map(([fn, args, v]) => `(assert (= ${call(fn, args)} ${v}) () "${fn} ${args.map(lispArg).join(" ")}")`);

  // ---- values: Bend's, with the pass on and off ----
  for (const [letter, what] of [
    ["a", "a constructor written at the jump"],
    ["b", "the next state from a helper, three constructors, one through Bool.pick"],
    ["c", "the state is one component of a pair"],
    ["d", "fields of mixed kinds in different orders"],
    ["e", "a constructor whose two fields are calls"],
    ["f", "loops the pass declines"],
  ] as const) {
    for (const name of ["on", "off"] as const) {
      test(`case ${letter} (${what}): the values are Bend's, pass ${name}`, () => {
        runLisp(name, valueAsserts(caseOf(letter)));
      }, 60_000);
    }
  }

  test("main mixes every case's result and is the same with the pass on and off", () => {
    for (const name of ["on", "off"] as const) runLisp(name, [`(assert (= (bend.sums:main) ${MAIN}))`]);
  }, 60_000);

  // ---- shape ----
  test("a: the twin takes the tag and the fields and makes no state record; the def calls it", () => {
    const { lisp } = variants.on;
    const twin = defun(lisp, "$a_go$tp1");
    expect(twin).toContain("(cl:go :loop)");
    expect(twin).not.toMatch(/\(make-(sarun|saend)\b/);
    expect(defun(lisp, "$a_go")).toContain("($a_go$tp1 ");
  });

  test("b: the helper has a twin that ends in values; neither it nor the loop twin makes a state record", () => {
    const { lisp } = variants.on;
    const helper = defun(lisp, "$b_next$tr0");
    // the tags of the three constructors, in the order of the type
    for (const tag of [0, 1, 2]) expect(helper).toContain(`(values ${tag} `);
    expect(helper).not.toMatch(/\(make-sb\w+/);
    const loop = defun(lisp, "$b_go$tp2");
    expect(loop).toContain("(cl:go :loop)");
    expect(loop).not.toMatch(/\(make-sb\w+/);
    expect(loop).toContain("($b_next$tr0 ");
    expect(defun(lisp, "$b_go")).toContain("($b_go$tp2 ");
    // the helper itself still makes the record, for a caller that needs it
    expect(defun(lisp, "$b_next")).toMatch(/\(make-sbskip /);
  });

  test("c: the twins of the loop over a pair carry both the product suffix and the sum suffix", () => {
    const { lisp } = variants.on;
    const loop = lisp.match(/\(defun (\$c_go\$s\d+\$tp\d+) /)?.[1];
    expect(loop, "a twin of c.go named by both suffixes").toBeDefined();
    const helper = lisp.match(/\(defun (\$c_next\$mv\$tr\d+) /)?.[1];
    expect(helper, "a twin of c.next that returns the pair's parts").toBeDefined();
    expect(defun(lisp, loop!)).not.toMatch(/\(make-(scgo|scturn|scstop|tuple)\b/);
    expect(defun(lisp, helper!)).toContain("(values ");
    expect(defun(lisp, helper!)).not.toMatch(/\(make-(scgo|scturn|scstop)\b/);
  });

  test("d: every constructor of mixed fields is passed as slots; no state record in the loop twin or the helper twin", () => {
    const { lisp } = variants.on;
    expect(defun(lisp, "$d_go$tp1")).not.toMatch(/\(make-sd[a-d]\b/);
    expect(defun(lisp, "$d_up$tr0")).not.toMatch(/\(make-sd[a-d]\b/);
    expect(defun(lisp, "$d_up$tr0")).toContain("(values ");
    expect(has(lisp, "$d_digest$tp0")).toBe(true);
    expect(defun(lisp, "$d_go")).toContain("($d_go$tp1 ");
  });

  test("e: the twin makes no state record", () => {
    const twin = defun(variants.on.lisp, "$e_go$tp1");
    expect(twin).toContain("(cl:go :loop)");
    expect(twin).not.toMatch(/\(make-se(go|back|end)\b/);
  });

  test("with the pass off there is no sum twin", () => {
    expect(variants.off.lisp).not.toMatch(/\(defun \S+\$t[pr]\d/);
  });

  // ---- evaluation order ----
  for (const name of ["on", "off"] as const) {
    test(`e: of two fields that both meet a limit the first written is the one reported, pass ${name}`, () => {
      runLisp(name, [
        // SeGo writes the Nat first, SeBack the Array first; the slots of the two are the same
        signals(call("case_e", [60, 40, 2, false]), CAP),
        signals(call("case_e", [60, 40, 2, true]), ALLOC),
        // each alone meets its limit, so the order above is the order of writing
        signals(call("case_e", [60, 0, 2, false]), CAP),
        signals(call("case_e", [60, 0, 2, true]), CAP),
        signals(call("case_e", [3, 40, 2, false]), ALLOC),
        signals(call("case_e", [3, 40, 2, true]), ALLOC),
      ]);
    }, 60_000);
  }

  // ---- declined ----
  test("f: the loops that need the record, walk a tree, or have a type too wide get no twin", () => {
    const { lisp } = variants.on;
    for (const fn of ["$f1_go", "$f2_down", "$f3_go", "$f4_go"]) expect(has(lisp, fn), fn).toBe(true);
    expect(lisp).not.toMatch(/\(defun \$f\d_\w+\$t[pr]\d/);
  });

  test("--report sums: what is applied and what is declined", () => {
    const { stdout } = emit("on", ["--report", "sums"]);
    const lines = stdout.split("\n").filter((l) => l.startsWith("sums "));
    const of = (def: string) => lines.filter((l) => l.startsWith(`sums ${def} `));
    for (const def of ["a.go", "b.go", "c.go", "d.go", "e.go"]) {
      expect(of(def), def).toHaveLength(1);
      expect(of(def)[0], def).toContain("applied");
    }
    for (const def of ["f1.go", "f2.down", "f4.go"]) {
      expect(of(def), def).toHaveLength(1);
      expect(of(def)[0], def).toContain("declined");
    }
    // a type too wide is declined by its width
    expect(of("f3.go").some((l) => l.includes("declined") && l.includes("more than"))).toBe(true);
  });

  test("g: a million rounds of case b return on the default control stack, pass on", () => {
    runLisp("on", valueAsserts([MILLION]));
  }, 60_000);
});
