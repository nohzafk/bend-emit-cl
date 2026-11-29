// --debug: the policy it gives the emitted Lisp, a runtime failure traced back to the Bend
// def it happened in (src/backtrace.ts, from the map beside the .lisp), and conformance
// --debug showing that trace for a case the Lisp could not answer.
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emittedFrames, readMap, translate } from "../src/backtrace.ts";
import { emitCl } from "../src/emit-cl.ts";
import { BASE_BEND } from "../vendor/bend/bend2/bend.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, "test/fixtures");
// a conformance run's bend driver (_conform_*.bend) is no fixture: test.sh runs those beside these tests
const NAMES = fs
  .readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".bend") && !f.startsWith("_conform"))
  .map((f) => f.slice(0, -5))
  .sort();
const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");
const POLICY = "(declaim (optimize (speed 3) (safety 1) (debug 0)))";
const POLICY_DEBUG = "(declaim (optimize (speed 1) (safety 3) (debug 2)))";
const HUGE = "(declare (optimize (speed 1) (safety 1) (debug 0) (compilation-speed 2)))";
const HUGE_DEBUG = "(declare (optimize (speed 1) (safety 3) (debug 2) (compilation-speed 2)))";

let tmp = "";
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-debug-"));
});
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function sbcl(forms: string[]): Promise<{ out: string; err: string; code: number }> {
  const p = Bun.spawn([SBCL, "--noinform", "--non-interactive", ...forms.flatMap((f) => ["--eval", f]), "--quit"], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const load = (lisp: string) => `(handler-bind ((warning #'muffle-warning)) (load (compile-file ${JSON.stringify(lisp)} :verbose nil :print nil)))`;
// the call's error and the backtrace where it was signalled, on the output
const traced = (form: string) => `(block nil (handler-bind ((error (lambda (e) (format t "~a~%" e) (sb-debug:print-backtrace :count 30 :stream *standard-output*) (return)))) ${form}))`;

test("--debug changes the policy lines and nothing else, for every fixture", async () => {
  for (const name of NAMES) {
    const core = path.join(FIXTURES, `${name}.bend`);
    const arena = name === "arena";
    const a = await emitCl(core, path.join(tmp, "plain"), undefined, { arena });
    const b = await emitCl(core, path.join(tmp, "debug"), undefined, { arena, debug: true });
    const plain = fs.readFileSync(a.lispPath, "utf8");
    const debug = fs.readFileSync(b.lispPath, "utf8");
    expect(debug, name).toContain(POLICY_DEBUG);
    expect(debug, name).not.toContain(POLICY);
    expect(debug, name).not.toContain(HUGE);
    expect(debug.replaceAll(POLICY_DEBUG, POLICY).replaceAll(HUGE_DEBUG, HUGE), name).toBe(plain);
    expect(fs.readFileSync(b.lispPath.replace(/\.lisp$/, ".map.json"), "utf8"), name).toBe(fs.readFileSync(a.lispPath.replace(/\.lisp$/, ".map.json"), "utf8"));
  }
}, 600_000);

test("a Nat overflow in basic.bend's sum_list.go: --debug keeps its frame and the map names the def; without it the frame is gone", async () => {
  const core = path.join(FIXTURES, "basic.bend");
  const call = traced("(bend.basic:sum-list (list (expt 2 47) (expt 2 47) (expt 2 47)))");
  const run = async (debug: boolean) => {
    const r = await emitCl(core, path.join(tmp, debug ? "basic-debug" : "basic-plain"), undefined, { debug });
    const s = await sbcl([load(r.lispPath), call]);
    expect(s.code, s.err).toBe(0);
    return { text: s.out, map: readMap(r.lispPath.replace(/\.lisp$/, ".map.json")) };
  };
  const debug = await run(true);
  const shown = emittedFrames(debug.text, [debug.map]);
  expect(shown).toContain("bend: a Nat past the largest immediate 2^48-1");
  expect(shown).toMatch(/^\d+: \(BEND\.BASIC::\$SUM_LIST_GO \[bend: sum_list\.go basic\.bend:23\] \(140737488355328 /m);
  // SBCL's frames of its own and of the call's form are left out
  expect(shown).not.toContain("EVAL");
  expect(fs.readFileSync(core, "utf8").split("\n")[22]).toStartWith("def sum_list.go(");

  // speed 3, debug 0: the loop's frame is not in the backtrace (the public entry
  // tail-calls it), so nothing names the def where the error was signalled
  const plain = await run(false);
  expect(plain.text).toContain("bend: a Nat past the largest immediate 2^48-1");
  expect(plain.text).not.toContain("$SUM_LIST_GO");
  expect(emittedFrames(plain.text, [plain.map])).not.toContain("sum_list.go");
}, 300_000);

test("--image --debug: a debug module loads with a debug runtime and stops on a plain runtime", async () => {
  const cli = path.join(ROOT, "src/emit-cl.ts");
  const manifest = path.join(tmp, "image.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      runtime: "bend.rt",
      base: { package: "bend.base", file: "base.lisp" },
      modules: [{ id: "basic", package: "bend.basic", source: path.join(FIXTURES, "basic.bend") }],
    }),
  );
  const emit = async (args: string[]) => {
    const p = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code, out + err).toBe(0);
  };
  const plain = path.join(tmp, "plain");
  const debug = path.join(tmp, "debug");
  await emit(["--image", manifest, plain]);
  await emit(["--image", manifest, debug, "--debug"]);
  const plainText = fs.readFileSync(path.join(plain, "runtime.lisp"), "utf8");
  const debugText = fs.readFileSync(path.join(debug, "runtime.lisp"), "utf8");
  expect(debugText).toContain(POLICY_DEBUG);
  expect(debugText.replace(POLICY_DEBUG, POLICY).replace("(defparameter *debug-runtime* t)\n", "")).toBe(plainText);
  const lisp = path.join(debug, "basic.lisp");
  expect(fs.readFileSync(lisp, "utf8")).toContain(POLICY_DEBUG);
  const call = traced("(bend.basic:sum-list (list (expt 2 47) (expt 2 47) (expt 2 47)))");
  const ok = await sbcl([load(path.join(debug, "runtime.lisp")), load(path.join(debug, "base.lisp")), load(lisp), call]);
  expect(ok.code, ok.err).toBe(0);
  expect(ok.out).toContain("(BEND.BASIC::$SUM_LIST_GO ");
  const bad = await sbcl([load(path.join(plain, "runtime.lisp")), load(path.join(plain, "base.lisp")), load(lisp)]);
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain("bend: bend.basic was emitted with --debug and its runtime bend.rt was not");
}, 300_000);

test("translate: qualified names, exported names, $ names unqualified, variants; other symbols as they were", () => {
  const map = {
    package: "bend.arena",
    functions: {
      $FILL: { def: "fill", file: "arena.bend", line: 12, variant: null },
      "BEND-FILL": { def: "fill", file: "arena.bend", line: 12, variant: "public entry" },
      $GO$MVS: { def: "go", file: "arena.bend", line: 3, variant: "pair result in two values" },
    },
  };
  expect(translate("0: (BEND.ARENA::$FILL #<unavailable argument> 3)", [map])).toBe("0: (BEND.ARENA::$FILL [bend: fill arena.bend:12] #<unavailable argument> 3)");
  expect(translate("(BEND.ARENA:BEND-FILL 64 0)", [map])).toBe("(BEND.ARENA:BEND-FILL [bend: fill arena.bend:12, public entry] 64 0)");
  expect(translate("((LAMBDA () :IN $GO$MVS))", [map])).toBe("((LAMBDA () :IN $GO$MVS [bend: go arena.bend:3, pair result in two values]))");
  // another package's $FILL, a name of no map, a name inside another token
  expect(translate("(OTHER::$FILL) (BEND.ARENA::NAT-CHK 1) X$FILL BEND-FILL", [map])).toBe("(OTHER::$FILL) (BEND.ARENA::NAT-CHK 1) X$FILL BEND-FILL");
});

test("conformance --debug: a case the Lisp cannot answer is shown with its backtrace, translated to the Bend def", async () => {
  // Base's Array.fork uses its array twice: it is emitted as a def that signals when
  // called (README, Scope), and bend runs it
  const dir = fs.mkdtempSync(path.join(tmp, "conform-"));
  const core = path.join(dir, "fork.bend");
  fs.writeFileSync(
    core,
    [
      "import Base",
      "",
      "def value(r: Array<U32> & U32) -> U32:",
      "  match r:",
      "    case (a, v):",
      "      v",
      "",
      "def first(p: Array<U32> & Array<U32>) -> U32:",
      "  match p:",
      "    case (x, y):",
      "      value(Array.get(U32, x, 0))",
      "",
      "def forked(n: U32) -> U32:",
      "  first(Array.fork(U32, Array.new(U32, 2n, n)))",
      "",
    ].join("\n"),
  );
  const run = async (debug: boolean) => {
    const args = ["bun", path.join(ROOT, "test/conformance.ts"), core, "--cases", "3", "--seed", "1", "--no-record", ...(debug ? ["--debug"] : [])];
    const p = Bun.spawn(args, { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 300_000 });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out: out + err, code };
  };
  const forkLine =
    fs
      .readFileSync(BASE_BEND, "utf8")
      .split("\n")
      .findIndex((l) => l.startsWith("def Array.fork(")) + 1;
  expect(forkLine).toBeGreaterThan(0);
  const debug = await run(true);
  expect(debug.code, debug.out).toBe(1);
  expect(debug.out).toMatch(/^DIFF forked: 3\/3 cases$/m);
  expect(debug.out).toContain('lisp:  <lisp: "bend: @unsafe def Array.fork uses a (Array<T>) more than once');
  expect(debug.out).toContain("  lisp backtrace, frames of emitted code:\n    bend: @unsafe def Array.fork");
  expect(debug.out).toContain(`: (CONFORM.CORE::$ARRAY_FORK [bend: Array.fork ${BASE_BEND}:${forkLine}] `);
  expect(debug.out).toContain(": (CONFORM.CORE:FORKED [bend: forked fork.bend:13, public entry] ");
  // the driver's frames are left out
  expect(debug.out).not.toContain("SIMPLE-EVAL");
  const plain = await run(false);
  expect(plain.code, plain.out).toBe(1);
  expect(plain.out).toMatch(/^DIFF forked: 3\/3 cases$/m);
  expect(plain.out).not.toContain("lisp backtrace");
}, 600_000);
