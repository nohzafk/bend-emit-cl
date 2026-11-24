import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Node } from "../src/ir/node.ts";
import { NAT } from "../src/ir/types.ts";
import { bounded, fuelOf } from "../src/pass/bounded.ts";
import type { BoundedDef } from "../src/pass/bounded.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "bounded.bend");
const CLI = path.join(ROOT, "src", "emit-cl.ts");
const MODES = ["on", "off"] as const;
type Mode = typeof MODES[number];
type Arg = number | boolean;
type Row = [args: Arg[], expected: number];

// A Bend driver calls each case with these inputs and returns its results, including both pair components.
// The driver is built with `bend driver.bend -o driver`: Bend's interpreter can run out of stack at depth 256.
const ROWS: Record<string, Row[]> = {
  a: [[[2], 227], [[4294967295], 4294967280]],
  b: [[[3, 0], 3], [[3, 5], 940]],
  c: [[[4, false], 260], [[4, true], 261]],
  d: [[[5, false], 13], [[5, true], 12]],
  e: [[[0], 31], [[6], 223]],
  f: [[[0, 7], 17], [[6, 7], 21]],
  h: [[[11, 2, false], 126], [[3, 0, true], 14]],
  i: [[[false, 8], 2870404916], [[true, 8], 1160168967]],
};
const PAIRS = [[0, 35, 24], [9, 116, 267]] as const;
const MAIN = 2870407105;
const CAP = "bend: a Nat past the largest immediate 2^48-1";
const ALLOC = "more than this Lisp can allocate";

const call = (fn: string, args: readonly Arg[]) =>
  `(bend.bounded:${fn}${args.map((x) => x === true ? " t" : x === false ? " nil" : " " + x).join("")})`;
const signals = (form: string, text: string) =>
  `(assert (search ${JSON.stringify(text)} (handler-case (progn ${form} "no signal") (error (e) (princ-to-string e)))) () "expected ${text} from ~a" ${JSON.stringify(form)})`;

const defunStart = (name: string) => "\n(defun " + name + " ";
function defun(lisp: string, name: string): string {
  const start = lisp.indexOf(defunStart(name));
  if (start < 0) throw new Error("missing defun " + name);
  const end = lisp.indexOf("\n(", start + 1);
  return lisp.slice(start, end < 0 ? lisp.length : end);
}

describe("bounded recursion", () => {
  let tmp = "";
  let sbclArgs: string[];
  const variants = {} as Record<Mode, { fasl: string; lisp: string; report: string }>;

  beforeAll(() => {
    const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
    sbclArgs = [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
    const dir = path.join(ROOT, ".variants");
    fs.mkdirSync(dir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(dir, "bounded-test-"));
    for (const mode of MODES) {
      const out = path.join(tmp, mode);
      const r = Bun.spawnSync(["bun", CLI, FIXTURE, out, "--report", "frames"], {
        env: { ...process.env, BEND_EMIT_BOUNDED: mode === "on" ? "1" : "0", BEND_NO_TELEMETRY: "1" },
      });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      const src = path.join(out, "bounded.lisp");
      const c = Bun.spawnSync([...sbclArgs, "--eval", `(compile-file ${JSON.stringify(src)} :verbose nil :print nil)`], { timeout: 120_000 });
      const text = c.stdout.toString() + c.stderr.toString();
      expect(c.exitCode, text).toBe(0);
      expect(text, text).not.toMatch(/caught (?:STYLE-)?(?:WARNING|ERROR)/);
      variants[mode] = { fasl: path.join(out, "bounded.fasl"), lisp: fs.readFileSync(src, "utf8"), report: r.stdout.toString() };
    }
  }, 300_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const body = (mode: Mode, name: string) => defun(variants[mode].lisp, name);
  const caller = (mode: Mode, letter: string) => body(mode, "$case_" + letter);
  const noTwin = (mode: Mode, name: string) =>
    expect(variants[mode].lisp.includes(defunStart(name + "$st")), `${mode}: ${name}$st`).toBe(false);
  const frameLoop = (mode: Mode, name: string) => expect(body(mode, name)).toContain("(cl:prog (($k nil)");
  const calls = (code: string, name: string) => code.split("(" + name + " ").length - 1;
  function twin(name: string, selfCalls: number): string {
    for (const mode of MODES) frameLoop(mode, name);
    noTwin("off", name);
    const code = body("on", name + "$st");
    expect(code).not.toContain("cl:prog");
    expect(code).not.toContain("$k");
    expect(calls(code, name + "$st")).toBe(selfCalls);
    expect(calls(code, name)).toBe(0);
    return code;
  }

  function run(mode: Mode, asserts: readonly string[]) {
    const r = Bun.spawnSync([...sbclArgs, "--load", variants[mode].fasl, "--eval", `(progn ${asserts.join("\n")})`], { timeout: 60_000 });
    expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
  }

  const values = (mode: Mode, letter: string) => run(mode, ROWS[letter].map(([args, expected]) =>
    `(assert (= ${call("case-" + letter, args)} ${expected}))`));
  const compare = (letter: string) => { for (const mode of MODES) values(mode, letter); };

  test("a: literal fuel calls a tree-building twin with two recursive calls", () => {
    twin("$tree_grow", 2);
    expect(caller("on", "a")).toContain("($tree_grow$st 4 ");
    expect(caller("off", "a")).toContain("($tree_grow 4 ");
    compare("a");
  });

  test("b: computed fuel still calls the original tree builder", () => {
    for (const mode of MODES) {
      frameLoop(mode, "$tree_grow");
      expect(caller(mode, "b")).toContain("($tree_grow _fuel_0 ");
      expect(calls(caller(mode, "b"), "$tree_grow$st")).toBe(0);
    }
    compare("b");
  });

  test("c: 256 calls the twin but 257 calls the frame loop", () => {
    twin("$edge_go", 1);
    expect(caller("on", "c")).toContain("($edge_go$st 256 ");
    expect(caller("off", "c")).toContain("($edge_go 256 ");
    for (const mode of MODES) expect(caller(mode, "c")).toContain("($edge_go 257 ");
    compare("c");
  });

  test("d: a recursive call with a different predecessor disqualifies the def", () => {
    for (const mode of MODES) {
      noTwin(mode, "$stride_go");
      frameLoop(mode, "$stride_go");
      expect(caller(mode, "d")).toContain("($stride_go 3 ");
    }
    compare("d");
  });

  test("e: a tail-only def has a plain loop and no twin", () => {
    for (const mode of MODES) {
      noTwin(mode, "$tail_go");
      const loop = body(mode, "$tail_go");
      expect(loop).toContain("(cl:prog ()");
      expect(loop).toContain("(cl:go :loop)");
      expect(loop).not.toContain("$k");
      expect(caller(mode, "e")).toContain("($tail_go 5 ");
    }
    compare("e");
  });

  test("f: the literal for the second Nat parameter, not the first, selects the twin", () => {
    twin("$second_go", 2);
    expect(caller("on", "f")).toContain("($second_go$st _n_0 4 ");
    expect(caller("off", "f")).toContain("($second_go _n_0 4 ");
    compare("f");
  });

  test("g: the products-pass entry point calls a twin returning both values", () => {
    expect(twin("$pair_go$mv", 1)).toContain("(multiple-value-bind ");
    expect(caller("on", "g$mv")).toContain("($pair_go$mv$st 5 ");
    expect(caller("off", "g$mv")).toContain("($pair_go$mv 5 ");
    for (const mode of MODES) {
      noTwin(mode, "$pair_go");
      expect(caller(mode, "g")).toContain("($pair_go 5 ");
      run(mode, PAIRS.flatMap(([x, lo, hi]) => [
        `(assert (equal (multiple-value-list (bend.bounded::$case_g$mv ${x})) '(${lo} ${hi})))`,
        `(let ((p ${call("case-g", [x])})) (assert (= (bend.bounded::tuple-fst p) ${lo})) (assert (= (bend.bounded::tuple-snd p) ${hi})))`,
      ]));
    }
  });

  test("h: two non-tail calls encounter limits in the order written, with either pass setting", () => {
    twin("$order_go", 4);
    expect(caller("on", "h")).toContain("($order_go$st 1 ");
    expect(caller("off", "h")).toContain("($order_go 1 ");
    const k = 2 ** 24; // k fits, but k*k is one past the largest immediate Nat.
    for (const mode of MODES) {
      values(mode, "h");
      run(mode, [
        signals(call("case-h", [k, 40, false]), CAP),
        signals(call("case-h", [k, 40, true]), ALLOC),
        // Each child also signals when the other is within its limits.
        signals(call("case-h", [k, 2, true]), CAP),
        signals(call("case-h", [3, 40, false]), ALLOC),
      ]);
    }
  });

  test("i: the twin turns a self jump into a call and runs 256 deep on SBCL's default stack", () => {
    const code = twin("$deep_go", 2);
    expect(code).not.toContain("cl:go");
    expect(caller("on", "i")).toContain("($deep_go$st 256 ");
    expect(caller("off", "i")).toContain("($deep_go 256 ");
    compare("i");
  });

  test("main mixes every case and gives Bend's result with the pass on and off", () => {
    for (const mode of MODES) run(mode, [`(assert (= ${call("main", [])} ${MAIN}))`]);
  });

  test("--report frames: only eligible literal calls count toward the bounded specialization", () => {
    const stack = "applied, 1 call that names its depth: a twin that calls itself on the machine stack";
    const lines = (mode: Mode, def: string) => variants[mode].report.split("\n").filter((l) => l.startsWith("frames " + def + " "));
    for (const [name, symbol] of [["tree.grow", "$tree_grow"], ["edge.go", "$edge_go"]]) {
      const report = `frames ${name} [${symbol}]: ${stack}`;
      expect(lines("on", name).filter((l) => l.includes("machine stack"))).toEqual([report]);
      expect(lines("off", name)).toEqual(lines("on", name).filter((l) => l !== report));
    }
    const declined = ["frames stride.go [$stride_go]: applied, calls of itself: 2 on the heap, 0 on the stack"];
    expect(lines("on", "stride.go")).toEqual(declined);
    expect(lines("off", "stride.go")).toEqual(declined);
  });
});

// Use value IR where the distinction at the pass boundary matters: Bend's 257n arrives as a
// conversion, and a scrutinized variable in the Bend fixture can arrive as a reconstruction.
const natLit = (value: number): Node => ({ $: "Lit", value, ty: NAT });
const natCall = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: NAT });
function counter(wrongFuel = false) {
  const u = unitNew();
  const fuel = fresh(u, "fuel", NAT), other = fresh(u, "other", NAT), pred = fresh(u, "pred", NAT);
  const d: BoundedDef = {
    id: "counter", params: [fuel, other], ret: NAT, loop: ["counter"],
    body: { $: "Match", num: "Nat", on: ref(fuel), ty: NAT, arms: [
      { pat: { k: "lit", value: 0 }, body: ref(other) },
      { pat: { k: "lit", value: 1, fields: [pred] },
        body: { $: "Prim", op: "nat_add", ty: NAT, args: [natCall("counter", ref(wrongFuel ? other : pred), ref(other)), natLit(1)] } },
    ] },
  };
  return { u, d };
}

test("bounded IR: 257 as a Nat Lit is rejected even though 256 is accepted", () => {
  const { u, d } = counter();
  const caller = (id: string, fuel: number): BoundedDef =>
    ({ id, params: [], ret: NAT, loop: [], body: natCall(d.id, natLit(fuel), natLit(0)) });
  const { twins, bodies } = bounded(u, [d, caller("within", 256), caller("outside", 257)]);
  expect(twins.map(({ id, calls }) => [id, calls])).toEqual([["counter$st", 1]]);
  expect(bodies.get("within")).toEqual(natCall("counter$st", natLit(256), natLit(0)));
  expect([...bodies.keys()]).toEqual(["within"]);
});

test("bounded IR: another Nat variable is not the predecessor", () => {
  expect(fuelOf(counter(true).d)).toBe(-1);
});
